import { Body, Controller, Delete, Get, Injectable, Logger, Param, Patch, Post, Req, type OnApplicationBootstrap, type OnModuleDestroy, type OnModuleInit } from '@nestjs/common';
import { InjectConnection, InjectModel } from '@nestjs/mongoose';
import { webhookSchema, type WebhookEvent } from '@ned/shared';
import type { Request } from 'express';
import { isValidObjectId, Types, type Connection, type Model } from 'mongoose';
import { createHmac, randomUUID } from 'node:crypto';
import { lookup } from 'node:dns/promises';
import { isIP } from 'node:net';
import type { z } from 'zod';
import { Auth, clientIp, RequirePermission, RequireRecentAuth, type AuthContext } from '../../common/auth-context';
import { config } from '../../common/config';
import { decryptField, encryptField, randomToken, type EncryptedField } from '../../common/crypto';
import { AppError, notFound } from '../../common/errors';
import { Zod } from '../../common/validation';
import { AuditService } from '../audit/audit.service';
import { JobsService } from '../jobs/jobs.service';
import type { OutboundWebhookDoc, WebhookDeliveryDoc } from './models';

type Who = { userId: string; ip?: string };
/** Reintentos con espera creciente: el último cae a las ~24 h del primer intento (10.6.5). */
const BACKOFF_MS = [60_000, 5 * 60_000, 15 * 60_000, 60 * 60_000, 3 * 3_600_000, 6 * 3_600_000, 13 * 3_600_000];

/** 16.6: un webhook nunca apunta a la red interna (loopback, privadas, link-local, metadatos de la nube). */
function privateAddress(ip: string) {
  if (isIP(ip) === 6) {
    const x = ip.toLowerCase();
    if (x.startsWith('::ffff:')) return privateAddress(x.slice(7));
    return x === '::1' || x === '::' || x.startsWith('fc') || x.startsWith('fd') || x.startsWith('fe80');
  }
  const [a, b] = ip.split('.').map(Number) as [number, number];
  return a === 10 || a === 127 || a === 0 || (a === 169 && b === 254) || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) || (a === 100 && b >= 64 && b <= 127) || a >= 224;
}

export async function assertPublicUrl(url: string) {
  const allowPrivate = config().WEBHOOKS_ALLOW_PRIVATE === 'true';
  let u: URL;
  try {
    u = new URL(url);
  } catch {
    throw new AppError('VALIDATION_ERROR', 400, 'URL inválida');
  }
  if (u.protocol !== 'https:' && !(allowPrivate && u.protocol === 'http:')) throw new AppError('VALIDATION_ERROR', 400, 'La URL tiene que ser https');
  if (allowPrivate) return;
  const host = u.hostname.replace(/^\[|\]$/g, '');
  const addrs = isIP(host) ? [host] : (await lookup(host, { all: true }).catch(() => [])).map((a) => a.address);
  if (!addrs.length) throw new AppError('VALIDATION_ERROR', 400, 'No se encontró ese dominio');
  if (addrs.some(privateAddress)) throw new AppError('VALIDATION_ERROR', 400, 'La URL apunta a una dirección interna: no está permitido');
}

/** 10.6.5: avisos firmados a otros sistemas. Se emiten después del commit de la operación que los origina. */
@Injectable()
export class WebhooksService implements OnModuleInit, OnApplicationBootstrap, OnModuleDestroy {
  private readonly log = new Logger('Webhooks');
  private stream: { close: () => Promise<unknown> } | null = null;

  constructor(
    @InjectConnection() private readonly conn: Connection,
    @InjectModel('OutboundWebhook') private readonly hooks: Model<OutboundWebhookDoc>,
    @InjectModel('WebhookDelivery') private readonly deliveries: Model<WebhookDeliveryDoc>,
    private readonly jobs: JobsService,
    private readonly audit: AuditService,
  ) {}

  onModuleInit() {
    this.jobs.define('webhook.deliver', async (d) => this.deliver(String(d.deliveryId)), { concurrency: 5 });
  }

  /**
   * `stock.below_min`: se detecta sobre los movimientos de stock ya confirmados (change stream), así no hace falta
   * tocar cada lugar que mueve stock. Solo cuando una salida cruza el mínimo.
   */
  onApplicationBootstrap() {
    const start = () => {
      const st = this.conn.model('StockMovement').watch([{ $match: { operationType: 'insert', 'fullDocument.qty': { $lt: 0 } } }]);
      this.stream = st;
      st.on('change', (c: { fullDocument?: { productId: Types.ObjectId; variantId: Types.ObjectId; qty: number; balanceAfter: number } }) => {
        void this.checkBelowMin(c.fullDocument);
      });
      st.on('error', () => {
        if (this.stream !== st) return;
        st.close().catch(() => undefined);
        setTimeout(start, 5_000);
      });
    };
    start();
  }

  async onModuleDestroy() {
    const st = this.stream;
    this.stream = null;
    await st?.close().catch(() => undefined);
  }

  private async checkBelowMin(m: { productId: Types.ObjectId; variantId: Types.ObjectId; qty: number; balanceAfter: number } | undefined) {
    if (!m || !(await this.hooks.exists({ active: true, events: 'stock.below_min' }))) return;
    const p = await this.conn.model('Product').findById(m.productId, { sku: 1, name: 1, variants: 1 }).lean<{ sku: string; name: string; variants: { _id: Types.ObjectId; name: string; minStock: number }[] }>();
    const v = p?.variants.find((x) => String(x._id) === String(m.variantId));
    if (!p || !v || !(m.balanceAfter < v.minStock && m.balanceAfter - m.qty >= v.minStock)) return;
    await this.emit('stock.below_min', { productId: String(m.productId), variantId: String(m.variantId), sku: p.sku, name: p.name, variant: v.name, stock: m.balanceAfter, minStock: v.minStock });
  }

  /** Nunca tira error: un webhook caído no puede romper la operación que lo originó. */
  async emit(event: WebhookEvent, data: Record<string, unknown>) {
    try {
      const hooks = await this.hooks.find({ active: true, events: event }).lean();
      for (const h of hooks) {
        const deliveryId = randomUUID();
        await this.deliveries.create({ webhookId: h._id, event, deliveryId, payload: { id: deliveryId, event, createdAt: new Date().toISOString(), data }, at: new Date() });
        await this.jobs.now('webhook.deliver', { deliveryId });
      }
    } catch (e) {
      this.log.error(`No se pudo encolar ${event}: ${(e as Error).message}`);
    }
  }

  private async deliver(deliveryId: string) {
    const d = await this.deliveries.findOne({ deliveryId }).lean();
    if (!d || d.status === 'ok') return;
    const h = await this.hooks.findById(d.webhookId).lean();
    if (!h) return;
    const body = JSON.stringify(d.payload);
    const signature = `sha256=${createHmac('sha256', decryptField(h.secretEnc as EncryptedField)).update(body).digest('hex')}`;
    const attempt = d.attempt + 1;
    let code: number | null = null;
    let error = '';
    try {
      await assertPublicUrl(h.url);
      const res = await fetch(h.url, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'user-agent': 'NuevaEraDental-Webhooks/1', 'x-ned-signature': signature, 'x-ned-event': d.event, 'x-ned-delivery-id': d.deliveryId },
        body,
        redirect: 'manual',
        signal: AbortSignal.timeout(10_000),
      });
      code = res.status;
      if (!res.ok) error = `Respondió ${res.status}`;
    } catch (e) {
      error = (e as Error).message.slice(0, 200);
    }
    if (!error) {
      await this.deliveries.updateOne({ _id: d._id }, { $set: { attempt, status: 'ok', responseCode: code, error: '', nextRetryAt: null } });
      return;
    }
    const wait = BACKOFF_MS[attempt - 1];
    const next = wait && h.active ? new Date(Date.now() + wait) : null;
    await this.deliveries.updateOne({ _id: d._id }, { $set: { attempt, status: next ? 'pendiente' : 'error', responseCode: code, error, nextRetryAt: next } });
    if (next) await this.jobs.later('webhook.deliver', { deliveryId }, wait!);
  }

  private view(h: OutboundWebhookDoc) {
    return { id: String(h._id), url: h.url, events: h.events, active: h.active, description: h.description, createdAt: h.createdAt };
  }

  async list() {
    return (await this.hooks.find().sort({ createdAt: 1 }).lean()).map((h) => this.view(h));
  }

  /** El secreto se muestra una sola vez, al crearlo o regenerarlo. */
  async create(input: z.infer<typeof webhookSchema>, who: Who) {
    await assertPublicUrl(input.url);
    const secret = `whsec_${randomToken(24)}`;
    const h = await this.hooks.create({ ...input, description: input.description ?? '', secretEnc: encryptField(secret), createdBy: new Types.ObjectId(who.userId) });
    await this.audit.record(who, { action: 'webhook.create', entity: 'webhook', entityId: String(h._id), after: { url: input.url, events: input.events } });
    return { ...this.view(h.toObject()), secret };
  }

  private async find(id: string) {
    const h = isValidObjectId(id) ? await this.hooks.findById(id).lean() : null;
    if (!h) throw notFound('No existe ese webhook');
    return h;
  }

  async update(id: string, input: z.infer<typeof webhookSchema>, who: Who) {
    const h = await this.find(id);
    await assertPublicUrl(input.url);
    await this.hooks.updateOne({ _id: h._id }, { $set: { ...input, description: input.description ?? '' } });
    await this.audit.record(who, { action: 'webhook.update', entity: 'webhook', entityId: id, before: { url: h.url, events: h.events, active: h.active }, after: { url: input.url, events: input.events, active: input.active } });
    return this.view((await this.find(id)) as OutboundWebhookDoc);
  }

  async rotateSecret(id: string, who: Who) {
    await this.find(id);
    const secret = `whsec_${randomToken(24)}`;
    await this.hooks.updateOne({ _id: id }, { $set: { secretEnc: encryptField(secret) } });
    await this.audit.record(who, { action: 'webhook.rotate_secret', entity: 'webhook', entityId: id });
    return { secret };
  }

  async remove(id: string, who: Who) {
    const h = await this.find(id);
    await this.hooks.deleteOne({ _id: h._id });
    await this.audit.record(who, { action: 'webhook.delete', entity: 'webhook', entityId: id, before: { url: h.url } });
    return { ok: true };
  }

  async listDeliveries(id: string) {
    await this.find(id);
    const rows = await this.deliveries.find({ webhookId: new Types.ObjectId(id) }).sort({ at: -1 }).limit(100).lean();
    return rows.map((d) => ({ id: String(d._id), deliveryId: d.deliveryId, event: d.event, attempt: d.attempt, status: d.status, responseCode: d.responseCode, error: d.error || null, nextRetryAt: d.nextRetryAt, at: d.at }));
  }

  /** "Reenviar": otro intento ya, con el mismo Delivery-Id (el receptor descarta duplicados). */
  async resend(deliveryId: string, who: Who) {
    const d = isValidObjectId(deliveryId) ? await this.deliveries.findById(deliveryId).lean() : null;
    if (!d) throw notFound('No existe ese envío');
    await this.deliveries.updateOne({ _id: d._id }, { $set: { status: 'pendiente', attempt: 0, nextRetryAt: null } });
    await this.jobs.now('webhook.deliver', { deliveryId: d.deliveryId });
    await this.audit.record(who, { action: 'webhook.resend', entity: 'webhook', entityId: String(d.webhookId), details: { deliveryId: d.deliveryId } });
    return { ok: true };
  }
}

@Controller('settings/webhooks')
export class WebhooksController {
  constructor(private readonly webhooks: WebhooksService) {}

  @Get()
  @RequirePermission('settings.agent')
  list() {
    return this.webhooks.list();
  }

  @Post()
  @RequirePermission('settings.agent')
  @RequireRecentAuth()
  create(@Body(new Zod(webhookSchema)) body: z.infer<typeof webhookSchema>, @Auth() a: AuthContext, @Req() req: Request) {
    return this.webhooks.create(body, { userId: a.userId, ip: clientIp(req) });
  }

  @Patch(':id')
  @RequirePermission('settings.agent')
  @RequireRecentAuth()
  update(@Param('id') id: string, @Body(new Zod(webhookSchema)) body: z.infer<typeof webhookSchema>, @Auth() a: AuthContext, @Req() req: Request) {
    return this.webhooks.update(id, body, { userId: a.userId, ip: clientIp(req) });
  }

  @Post(':id/rotate-secret')
  @RequirePermission('settings.agent')
  @RequireRecentAuth()
  rotate(@Param('id') id: string, @Auth() a: AuthContext, @Req() req: Request) {
    return this.webhooks.rotateSecret(id, { userId: a.userId, ip: clientIp(req) });
  }

  @Delete(':id')
  @RequirePermission('settings.agent')
  @RequireRecentAuth()
  remove(@Param('id') id: string, @Auth() a: AuthContext, @Req() req: Request) {
    return this.webhooks.remove(id, { userId: a.userId, ip: clientIp(req) });
  }

  @Get(':id/deliveries')
  @RequirePermission('settings.agent')
  deliveries(@Param('id') id: string) {
    return this.webhooks.listDeliveries(id);
  }

  @Post('deliveries/:id/resend')
  @RequirePermission('settings.agent')
  resend(@Param('id') id: string, @Auth() a: AuthContext, @Req() req: Request) {
    return this.webhooks.resend(id, { userId: a.userId, ip: clientIp(req) });
  }
}
