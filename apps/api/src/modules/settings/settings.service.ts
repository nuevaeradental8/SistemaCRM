import { Injectable, OnModuleInit } from '@nestjs/common';
import { InjectConnection, InjectModel } from '@nestjs/mongoose';
import { ADVANCEABLE_COUNTERS, SETTINGS_SECTIONS, type SettingsSection } from '@ned/shared';
import { randomUUID } from 'node:crypto';
import type { Connection, Model } from 'mongoose';
import { advanceCounter, peekNext, remitoCounterKey } from '../../common/counters';
import { randomToken, safeEqual, sha256 } from '../../common/crypto';
import { AppError, notFound } from '../../common/errors';
import { withTransaction } from '../../common/transaction';
import { Zod } from '../../common/validation';
import type { ZodType } from 'zod';
import { AuditService, type Actor } from '../audit/audit.service';
import { DEFAULT_CATALOG_LISTS, DEFAULT_SETTINGS, DEFAULT_TO_CONFIRM, type Device, type SettingsData } from './settings.model';
import { op } from '../../common/db';

export type CounterKey = (typeof ADVANCEABLE_COUNTERS)[number];

@Injectable()
export class SettingsService implements OnModuleInit {
  // ponytail: caché en memoria de un solo proceso; se invalida en cada escritura y desde el change stream.
  private cache: SettingsData | null = null;

  constructor(
    @InjectModel('Settings') private readonly model: Model<SettingsData>,
    @InjectConnection() private readonly conn: Connection,
    private readonly audit: AuditService,
  ) {}

  async onModuleInit() {
    await ensureSettings(this.model);
  }

  invalidate() {
    this.cache = null;
  }

  async get(): Promise<SettingsData> {
    if (!this.cache) {
      const s = await this.model.findById('main').lean<SettingsData>().orFail();
      // Claves nuevas de una sección que ya existía (p. ej. `arca` en la Etapa 6): toman su valor por defecto.
      for (const [k, def] of Object.entries(DEFAULT_SETTINGS)) {
        const cur = (s as Record<string, unknown>)[k];
        if (cur && typeof cur === 'object' && !Array.isArray(cur)) (s as Record<string, unknown>)[k] = { ...def, ...cur };
      }
      this.cache = s;
    }
    return this.cache;
  }

  /** Vista para el admin: sin hashes ni secretos. */
  async adminView() {
    const s = await this.get();
    return {
      ...stripSecrets(s),
      devices: s.devices.map(({ id, name, registeredAt, registeredBy }) => ({ id, name, registeredAt, registeredBy })),
      counters: await this.counters(),
    };
  }

  /** Lo mínimo que necesita cualquier usuario logueado (nombre del negocio, tiempos de bloqueo). */
  async publicView() {
    const s = await this.get();
    return {
      version: s.version,
      business: { name: s.business.name },
      security: s.security,
      logoFileId: s.logoFileId,
      // Etapa 4: lo que necesita el editor de pedidos y presupuestos y la carga de tandas (sin datos sensibles).
      orderPaymentMethods: s.sales.paymentMethods.filter((m) => m.active && (m.channels as string[]).includes('pedido')).map(({ key, label }) => ({ key, label })),
      limits: s.limits,
      allowBelowCost: s.sales.allowBelowCost,
      quotes: { defaultValidityDays: s.quotes.defaultValidityDays },
      delivery: s.delivery,
      // Etapa 5: mostrador.
      posPaymentMethods: s.sales.paymentMethods.filter((m) => m.active && (m.channels as string[]).includes('mostrador')).map(({ key, label }) => ({ key, label })),
      barcodeScanner: s.inventory.barcodeScanner,
      cfIdentificationThresholdCents: s.arca.cfIdentificationThresholdCents,
      // Etapa 6: recargos del Círculo para la vista previa de la factura.
      circuloSurcharges: s.circulo.surcharges,
    };
  }

  async patch(section: SettingsSection, value: unknown, actor: Actor) {
    const parsed = new Zod(SETTINGS_SECTIONS[section] as ZodType<unknown>).transform(value);
    const result = await withTransaction(this.conn, async (session) => {
      const before = await this.model.findById('main').session(session).lean<SettingsData>().orFail();
      const after = await this.model
        .findByIdAndUpdate(
          'main',
          {
            $set: { [section]: parsed, updatedBy: actor.userId ?? null },
            $inc: { version: 1 },
            $pull: { toConfirm: { $regex: `^${section}\\.` } },
          },
          { returnDocument: 'after', session },
        )
        .lean<SettingsData>()
        .orFail();
      await this.audit.record(
        actor,
        { action: 'settings.update', entity: 'settings', entityId: section, before: before[section], after: parsed },
        session,
      );
      return after;
    });
    this.invalidate();
    return result[section];
  }

  async setLogo(fileId: string | null, actor: Actor) {
    await withTransaction(this.conn, async (session) => {
      const before = await this.model.findById('main').session(session).lean<SettingsData>().orFail();
      await this.model.updateOne({ _id: 'main' }, { $set: { logoFileId: fileId }, $inc: { version: 1 } }, { session });
      await this.audit.record(
        actor,
        { action: 'settings.update', entity: 'settings', entityId: 'logo', before: before.logoFileId, after: fileId },
        session,
      );
    });
    this.invalidate();
  }

  history(section: string) {
    return this.audit.find({ entity: 'settings', entityId: section, limit: 50 });
  }

  // --- Numeración (7.11): solo avanza ---

  private async counterKey(key: CounterKey) {
    return key === 'remito' ? remitoCounterKey((await this.get()).remito.pointOfSale) : key;
  }

  async counters(): Promise<Record<CounterKey, number>> {
    const entries = await Promise.all(
      ADVANCEABLE_COUNTERS.map(async (k) => [k, await peekNext(this.conn, await this.counterKey(k))] as const),
    );
    return Object.fromEntries(entries) as Record<CounterKey, number>;
  }

  async advance(key: CounterKey, next: number, actor: Actor) {
    const counterKey = await this.counterKey(key);
    await withTransaction(this.conn, async (session) => {
      const before = await advanceCounter(this.conn, counterKey, next, session);
      await this.audit.record(
        actor,
        { action: 'counter.advance', entity: 'counter', entityId: counterKey, before, after: next },
        session,
      );
      // Sube la versión para que las otras computadoras refresquen la pantalla.
      await this.model.updateOne({ _id: 'main' }, { $inc: { version: 1 } }, { session });
    });
    this.invalidate();
    return { key, next };
  }

  // --- Puestos compartidos (16.4) ---

  /** Registra esta computadora como puesto. Devuelve el token para la cookie del dispositivo (se ve una sola vez). */
  async registerDevice(name: string, actor: Actor) {
    const device: Device = {
      id: randomUUID(),
      name,
      tokenHash: '',
      registeredAt: new Date(),
      registeredBy: actor.userId ?? '',
    };
    const secret = randomToken();
    device.tokenHash = sha256(secret);
    await withTransaction(this.conn, async (session) => {
      await this.model.updateOne({ _id: 'main' }, { $push: { devices: device }, $inc: { version: 1 } }, { session });
      await this.audit.record(actor, { action: 'device.register', entity: 'device', entityId: device.id, after: { name } }, session);
    });
    this.invalidate();
    return { id: device.id, name, cookieValue: `${device.id}.${secret}` };
  }

  async renameDevice(id: string, name: string, actor: Actor) {
    await this.updateDevice(id, actor, 'device.rename', { $set: { 'devices.$[d].name': name } }, { name });
  }

  async removeDevice(id: string, actor: Actor) {
    await this.updateDevice(id, actor, 'device.remove', { $pull: { devices: { id } } }, null);
  }

  private async updateDevice(id: string, actor: Actor, action: string, update: object, after: unknown) {
    await withTransaction(this.conn, async (session) => {
      const s = await this.model.findById('main').session(session).lean<SettingsData>().orFail();
      const d = s.devices.find((x) => x.id === id);
      if (!d) throw notFound('No existe ese puesto');
      await this.model.updateOne(
        { _id: 'main' },
        { ...update, $inc: { version: 1 } },
        { session, arrayFilters: action === 'device.rename' ? [{ 'd.id': id }] : undefined },
      );
      await this.audit.record(actor, { action, entity: 'device', entityId: id, before: { name: d.name }, after }, session);
    });
    this.invalidate();
  }

  /** Valida la cookie de puesto: `<id>.<secreto>`. */
  async verifyDevice(cookieValue: unknown): Promise<Device | null> {
    if (typeof cookieValue !== 'string') return null;
    const [id, secret] = cookieValue.split('.');
    if (!id || !secret) return null;
    const d = (await this.get()).devices.find((x) => x.id === id);
    return d && safeEqual(d.tokenHash, sha256(secret)) ? d : null;
  }
}

/** Crea el documento de configuración con los valores por defecto si no existe. Idempotente. */
export async function ensureSettings(model: Model<SettingsData>) {
  await model.updateOne(
    { _id: 'main' },
    {
      $setOnInsert: {
        ...DEFAULT_SETTINGS,
        catalogLists: DEFAULT_CATALOG_LISTS,
        toConfirm: DEFAULT_TO_CONFIRM,
        version: 0,
        devices: [],
        logoFileId: null,
      },
    },
    { upsert: true },
  );
  // Los campos "a confirmar" que suma una etapa en una sección que ya existía (p. ej. `arca` en la Etapa 6).
  for (const key of DEFAULT_TO_CONFIRM) {
    const [sec, field] = key.split('.') as [keyof typeof DEFAULT_SETTINGS, string];
    await model.updateOne(
      { _id: 'main', [sec]: op({ $exists: true }), [key]: op({ $exists: false }) },
      { $set: { [key]: (DEFAULT_SETTINGS[sec] as Record<string, unknown>)[field] }, $addToSet: { toConfirm: key } },
    );
  }
  // Las secciones que suma cada etapa se agregan con su valor por defecto en bases ya existentes.
  for (const [key, value] of Object.entries({ ...DEFAULT_SETTINGS, catalogLists: DEFAULT_CATALOG_LISTS })) {
    const pending = DEFAULT_TO_CONFIRM.filter((k) => k.startsWith(`${key}.`));
    await model.updateOne(
      { _id: 'main', [key]: op({ $exists: false }) },
      { $set: { [key]: value }, ...(pending.length && { $addToSet: { toConfirm: { $each: pending } } }) },
    );
  }
}

/** Saca cualquier campo cifrado o hasheado antes de mandarlo al frontend (10.6.2). */
export function stripSecrets<T>(value: T): T {
  if (Array.isArray(value)) return value.map(stripSecrets) as T;
  if (value && typeof value === 'object' && !(value instanceof Date)) {
    return Object.fromEntries(
      Object.entries(value)
        .filter(([k]) => !/(Enc|Hash)$/.test(k))
        .map(([k, v]) => [k, stripSecrets(v)]),
    ) as T;
  }
  return value;
}

export const isSection = (s: string): s is SettingsSection => Object.hasOwn(SETTINGS_SECTIONS, s);
export const assertSection = (s: string): SettingsSection => {
  if (!isSection(s)) throw new AppError('NOT_FOUND', 404, 'No existe esa sección de configuración');
  return s;
};
