import { Body, Controller, Delete, Get, Injectable, OnModuleInit, Param, Patch, Post, Query, Req } from '@nestjs/common';
import { InjectConnection, InjectModel } from '@nestjs/mongoose';
import {
  creditLimitSchema,
  customerCreateSchema,
  customerFilterSchema,
  customerUpdateSchema,
  normalizeSearch,
  overdueFromLedger,
  type Permission,
} from '@ned/shared';
import type { Request } from 'express';
import { isValidObjectId, Types, type ClientSession, type Connection, type Model } from 'mongoose';
import { z } from 'zod';
import { Auth, clientIp, RequirePermission, type AuthContext } from '../../common/auth-context';
import { nextNumber } from '../../common/counters';
import { op } from '../../common/db';
import { AppError, forbidden, notFound } from '../../common/errors';
import { withTransaction } from '../../common/transaction';
import { Zod } from '../../common/validation';
import { AuditService, type Actor } from '../audit/audit.service';
import { SettingsService } from '../settings/settings.service';
import type { CustomerDoc, LedgerEntryDoc } from './models';

type CreateInput = z.infer<typeof customerCreateSchema>;
type UpdateInput = z.infer<typeof customerUpdateSchema>;
type Filter = z.infer<typeof customerFilterSchema>;
export type CustomerActor = Actor & { permissions: readonly Permission[] };

const escapeRegex = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
export const customerSearchText = (c: Pick<CustomerDoc, 'name' | 'code' | 'cuit'> & { phone?: string }) =>
  normalizeSearch([c.name, c.code, c.cuit, c.phone?.replace(/\D/g, '') ?? ''].join(' '));

/** 5.7: cliente de sistema "Consumidor final". Lo crea bootstrap en todos los entornos. */
export async function ensureConsumidorFinal(conn: Connection) {
  await conn.model('Customer').updateOne(
    { code: 'CF' },
    {
      $setOnInsert: {
        code: 'CF',
        name: 'Consumidor final',
        searchText: 'consumidor final',
        ivaCondition: 'Consumidor Final',
        creditLimitCents: 0,
        balanceCents: 0,
        preferredPayment: 'transferencia',
        system: true,
        active: true,
      },
    },
    { upsert: true },
  );
}

@Injectable()
export class CustomersService implements OnModuleInit {
  constructor(
    @InjectModel('Customer') private readonly model: Model<CustomerDoc>,
    @InjectModel('LedgerEntry') private readonly ledger: Model<LedgerEntryDoc>,
    @InjectConnection() private readonly conn: Connection,
    private readonly settings: SettingsService,
    private readonly audit: AuditService,
  ) {}

  async onModuleInit() {
    await ensureConsumidorFinal(this.conn);
  }

  /** Vencidos de varios clientes con saldo. ponytail: calcula en memoria; alcanza para cientos de clientes con deuda. */
  private async overdueOf(customers: Pick<CustomerDoc, '_id' | 'balanceCents'>[]) {
    const ids = customers.filter((c) => c.balanceCents > 0).map((c) => c._id);
    const out = new Map<string, { overdueCents: number; oldestOverdueAt: Date | null }>();
    if (!ids.length) return out;
    const { credit } = await this.settings.get();
    const rows = await this.ledger
      .find({ customerId: op({ $in: ids }) }, { customerId: 1, at: 1, debitCents: 1, creditCents: 1, reversalOf: 1 })
      .lean<LedgerEntryDoc[]>();
    const by = new Map<string, LedgerEntryDoc[]>();
    for (const r of rows) by.set(String(r.customerId), [...(by.get(String(r.customerId)) ?? []), r]);
    const now = new Date();
    for (const [id, list] of by) {
      out.set(
        id,
        overdueFromLedger(
          list.map((l) => ({ id: String(l._id), at: l.at, debitCents: l.debitCents, creditCents: l.creditCents, reversalOf: l.reversalOf ? String(l.reversalOf) : null })),
          now,
          credit.defaultTermDays,
          credit.overdueGraceDays,
        ),
      );
    }
    return out;
  }

  async list(f: Filter) {
    const q: Record<string, unknown> = { system: false };
    if (f.includeInactive !== 'true') q.active = true;
    const raw = f.q?.trim() ?? '';
    // CUIT o teléfono con guiones o espacios: se busca por los dígitos.
    if (raw) q.searchText = op({ $regex: escapeRegex(/^[\d\s+()-]+$/.test(raw) ? raw.replace(/\D/g, '') : normalizeSearch(raw)) });
    if (f.circulo) q['circulo.member'] = f.circulo === 'true';
    if (f.state === 'con_saldo' || f.state === 'vencidos') q.balanceCents = op({ $gt: 0 });
    if (f.state === 'sobre_tope') q.$expr = op({ $and: [{ $gt: ['$balanceCents', '$creditLimitCents'] }, { $gt: ['$balanceCents', 0] }] });
    const all = await this.model.find(q).sort({ name: 1 }).lean<CustomerDoc[]>();
    const overdue = await this.overdueOf(all);
    let rows = all.map((c) => ({ ...this.view(c), credit: this.credit(c, overdue.get(String(c._id))) }));
    if (f.state === 'vencidos') rows = rows.filter((r) => r.credit.overdueCents > 0);
    const limit = f.limit ?? 200;
    return { items: rows.slice(0, limit), total: rows.length };
  }

  async summary() {
    const all = await this.model.find({ system: false, active: true }, { balanceCents: 1, creditLimitCents: 1, circulo: 1 }).lean<CustomerDoc[]>();
    const overdue = await this.overdueOf(all);
    return {
      customers: all.length,
      circulo: all.filter((c) => c.circulo?.member).length,
      receivableCents: all.reduce((acc, c) => acc + Math.max(0, c.balanceCents), 0),
      overdue: [...overdue.values()].filter((o) => o.overdueCents > 0).length,
      overdueCents: [...overdue.values()].reduce((acc, o) => acc + o.overdueCents, 0),
      overLimit: all.filter((c) => c.balanceCents > 0 && c.balanceCents > c.creditLimitCents).length,
    };
  }

  private async find(id: string, session?: ClientSession) {
    const c = isValidObjectId(id) ? await this.model.findById(id).session(session ?? null) : null;
    if (!c || c.system) throw notFound('No existe ese cliente');
    return c;
  }

  async get(id: string) {
    const c = (await this.find(id)).toObject();
    const overdue = await this.overdueOf([c]);
    const { credit } = await this.settings.get();
    return { ...this.view(c), credit: this.credit(c, overdue.get(id)), termDays: credit.defaultTermDays };
  }

  async ledgerOf(id: string, page = 1, limit = 50) {
    await this.find(id);
    const cid = new Types.ObjectId(id);
    const [items, total] = await Promise.all([
      this.ledger.find({ customerId: cid }).sort({ at: -1, _id: -1 }).skip((page - 1) * limit).limit(limit).lean<LedgerEntryDoc[]>(),
      this.ledger.countDocuments({ customerId: cid }),
    ]);
    const ids = [...new Set(items.map((r) => r.userId).filter(Boolean).map(String))];
    const users = ids.length ? await this.conn.model('User').find({ _id: op({ $in: ids }) }, { name: 1 }).lean<{ _id: Types.ObjectId; name: string }[]>() : [];
    const names = new Map(users.map((u) => [String(u._id), u.name]));
    return {
      items: items.map((r) => ({
        id: String(r._id),
        at: r.at,
        docDate: r.docDate,
        type: r.type,
        debitCents: r.debitCents,
        creditCents: r.creditCents,
        balanceAfterCents: r.balanceAfterCents,
        refType: r.refType,
        refId: r.refId ? String(r.refId) : null,
        refNumber: r.refNumber,
        description: r.description,
        reversalOf: r.reversalOf ? String(r.reversalOf) : null,
        userName: r.userId ? (names.get(String(r.userId)) ?? null) : null,
      })),
      total,
      page,
      limit,
    };
  }

  private async duplicateWarning(cuit: string | undefined, exceptId?: Types.ObjectId) {
    if (!cuit) return [];
    const other = await this.model.findOne({ cuit, system: false, ...(exceptId && { _id: op({ $ne: exceptId }) }) }, { name: 1 }).lean<CustomerDoc>();
    return other ? [`Ya hay otro cliente con ese CUIT: ${other.name}`] : [];
  }

  async create(input: CreateInput, actor: CustomerActor) {
    const { credit } = await this.settings.get();
    const limit = input.creditLimitCents ?? credit.defaultLimitCents;
    if (limit !== credit.defaultLimitCents && !actor.permissions.includes('credit.override')) {
      throw forbidden('Solo quien autoriza topes puede cargar un tope distinto del tope por defecto');
    }
    const doc = await withTransaction(this.conn, async (session) => {
      const code = `C${String(await nextNumber(this.conn, 'customer', session)).padStart(4, '0')}`;
      const data = this.data(input);
      const [c] = await this.model
        .create([{ ...data, code, creditLimitCents: limit, searchText: customerSearchText({ ...data, code }), createdBy: actor.userId, updatedBy: actor.userId }], { session })
        .catch(dupPhone);
      await this.audit.record(actor, { action: 'customer.create', entity: 'customer', entityId: String(c!._id), after: { ...data, code, creditLimitCents: limit } }, session);
      return c!;
    });
    return { ...(await this.get(String(doc._id))), warnings: await this.duplicateWarning(doc.cuit, doc._id) };
  }

  async update(id: string, input: UpdateInput, actor: Actor) {
    const doc = await withTransaction(this.conn, async (session) => {
      const c = await this.find(id, session);
      if (c.version !== input.version) {
        throw new AppError('VERSION_CONFLICT', 409, 'Otra persona modificó este cliente. Recargá y volvé a intentar.', { current: this.view(c.toObject()) });
      }
      const before = this.view(c.toObject());
      const data = this.data(input);
      c.set({ ...data, active: input.active, searchText: customerSearchText({ ...data, code: c.code }), updatedBy: actor.userId ?? null });
      if (!data.phone) c.set('phone', undefined);
      await c.save({ session }).catch(dupPhone);
      await this.audit.record(actor, { action: 'customer.update', entity: 'customer', entityId: id, before, after: { ...data, active: input.active } }, session);
      return c;
    });
    return { ...(await this.get(String(doc._id))), warnings: await this.duplicateWarning(doc.cuit, doc._id) };
  }

  /** Tope de venta en cuenta corriente (permiso credit.override). Bajarlo por debajo del saldo está permitido: queda "supera el tope". */
  async setCreditLimit(id: string, cents: number, actor: Actor) {
    await withTransaction(this.conn, async (session) => {
      const c = await this.find(id, session);
      const before = c.creditLimitCents;
      await this.model.updateOne({ _id: c._id }, { $set: { creditLimitCents: cents, updatedBy: actor.userId ?? null } }, { session });
      await this.audit.record(actor, { action: 'customer.credit_limit', entity: 'customer', entityId: id, before: { creditLimitCents: before }, after: { creditLimitCents: cents } }, session);
    });
    return this.get(id);
  }

  /** Solo se borra un cliente sin movimientos; si tiene, se desactiva. */
  async remove(id: string, actor: Actor) {
    await withTransaction(this.conn, async (session) => {
      const c = await this.find(id, session);
      if (await this.ledger.exists({ customerId: c._id }).session(session)) {
        throw new AppError('IN_USE', 409, 'El cliente tiene movimientos en la cuenta corriente: desactivalo en lugar de borrarlo.');
      }
      await this.model.deleteOne({ _id: c._id }, { session });
      await this.audit.record(actor, { action: 'customer.delete', entity: 'customer', entityId: id, before: this.view(c.toObject()) }, session);
    });
  }

  private data(i: CreateInput | UpdateInput) {
    return {
      name: i.name,
      cuit: i.cuit ?? '',
      ivaCondition: i.ivaCondition,
      phone: i.phone || undefined,
      email: i.email ?? '',
      deliveryAddress: i.deliveryAddress ?? '',
      notes: i.notes ?? '',
      circulo: { member: i.circulo?.member ?? false, license: i.circulo?.member ? (i.circulo.license ?? '') : '' },
      preferredPayment: i.preferredPayment,
    };
  }

  view(c: CustomerDoc) {
    return {
      id: String(c._id),
      code: c.code,
      name: c.name,
      cuit: c.cuit,
      ivaCondition: c.ivaCondition,
      phone: c.phone ?? '',
      email: c.email,
      deliveryAddress: c.deliveryAddress,
      notes: c.notes,
      circulo: { member: !!c.circulo?.member, license: c.circulo?.license ?? '' },
      preferredPayment: c.preferredPayment,
      creditLimitCents: c.creditLimitCents,
      balanceCents: c.balanceCents,
      active: c.active,
      version: c.version,
    };
  }

  private credit(c: CustomerDoc, o?: { overdueCents: number; oldestOverdueAt: Date | null }) {
    return {
      balanceCents: c.balanceCents,
      limitCents: c.creditLimitCents,
      availableCents: Math.max(0, c.creditLimitCents - c.balanceCents),
      overLimit: c.balanceCents > 0 && c.balanceCents > c.creditLimitCents,
      overdueCents: o?.overdueCents ?? 0,
      oldestOverdueAt: o?.oldestOverdueAt ?? null,
    };
  }
}

function dupPhone(e: unknown): never {
  if ((e as { code?: number }).code === 11000 && /phone/.test(String((e as Error).message))) {
    throw new AppError('DUPLICATE', 409, 'Ya hay un cliente con ese WhatsApp');
  }
  throw e;
}

const actorOf = (a: AuthContext, req: Request) => ({ userId: a.userId, ip: clientIp(req), permissions: a.permissions });
const ledgerQuery = z.object({ page: z.coerce.number().int().min(1).max(10_000).optional() }).strict();

@Controller('customers')
export class CustomersController {
  constructor(private readonly service: CustomersService) {}

  @Get()
  @RequirePermission('customers.view')
  list(@Query(new Zod(customerFilterSchema)) q: Filter) {
    return this.service.list(q);
  }

  @Get('summary')
  @RequirePermission('customers.view')
  summary() {
    return this.service.summary();
  }

  @Get(':id')
  @RequirePermission('customers.view')
  get(@Param('id') id: string) {
    return this.service.get(id);
  }

  @Get(':id/ledger')
  @RequirePermission('customers.view')
  ledger(@Param('id') id: string, @Query(new Zod(ledgerQuery)) q: z.infer<typeof ledgerQuery>) {
    return this.service.ledgerOf(id, q.page);
  }

  @Post()
  @RequirePermission('customers.edit')
  create(@Body(new Zod(customerCreateSchema)) body: CreateInput, @Auth() a: AuthContext, @Req() req: Request) {
    return this.service.create(body, actorOf(a, req));
  }

  @Patch(':id')
  @RequirePermission('customers.edit')
  update(@Param('id') id: string, @Body(new Zod(customerUpdateSchema)) body: UpdateInput, @Auth() a: AuthContext, @Req() req: Request) {
    return this.service.update(id, body, actorOf(a, req));
  }

  @Patch(':id/credit-limit')
  @RequirePermission('credit.override')
  creditLimit(@Param('id') id: string, @Body(new Zod(creditLimitSchema)) body: z.infer<typeof creditLimitSchema>, @Auth() a: AuthContext, @Req() req: Request) {
    return this.service.setCreditLimit(id, body.creditLimitCents, actorOf(a, req));
  }

  @Delete(':id')
  @RequirePermission('customers.edit')
  async remove(@Param('id') id: string, @Auth() a: AuthContext, @Req() req: Request) {
    await this.service.remove(id, actorOf(a, req));
    return { ok: true };
  }
}
