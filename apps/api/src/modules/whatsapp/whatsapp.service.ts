import { Body, Controller, Get, HttpCode, Injectable, Logger, Param, Post, Put, Query, Req, Res, type OnModuleInit } from '@nestjs/common';
import { InjectConnection, InjectModel } from '@nestjs/mongoose';
import {
  conversationFilterSchema,
  humanMessageSchema,
  inServiceWindow,
  keepUntilSchema,
  normalizeSearch,
  TEMPLATE_KINDS,
  testMessageSchema,
  whatsappSecretsSchema,
  type TemplateKind,
} from '@ned/shared';
import { createHmac, timingSafeEqual } from 'node:crypto';
import type { RawBodyRequest } from '@nestjs/common';
import type { Request, Response } from 'express';
import { isValidObjectId, Types, type Connection, type Model } from 'mongoose';
import type { z } from 'zod';
import { Auth, clientIp, Public, RequirePermission, RequireRecentAuth, type AuthContext } from '../../common/auth-context';
import { config } from '../../common/config';
import { decryptField, encryptField, randomToken, safeEqual, type EncryptedField } from '../../common/crypto';
import { op } from '../../common/db';
import { AppError, notFound, unauthorized } from '../../common/errors';
import { limits } from '../../common/rate-limit';
import { Zod } from '../../common/validation';
import { AuditService } from '../audit/audit.service';
import type { CustomerDoc } from '../customers/models';
import { FilesService } from '../files/files.service';
import { JobsService } from '../jobs/jobs.service';
import { SettingsService } from '../settings/settings.service';
import { MetaClient, MetaError, type OutgoingMessage } from './meta';
import type { ConversationDoc, MediaDoc, MessageDoc, WhatsappStateDoc } from './models';

type Who = { userId: string; ip?: string };
type Secret = { valueEnc: EncryptedField; last4: string; setAt: Date; setBy: string | null };
type WaSecrets = { accessToken?: Secret; appSecret?: Secret; verifyToken?: string };

const digits = (s: string) => s.replace(/\D/g, '');
/** Argentina: Meta manda los celulares como 549…; en la ficha pueden estar sin el 9. */
const normPhone = (s: string) => {
  const d = digits(s);
  return d.startsWith('54') && !d.startsWith('549') && d.length === 12 ? `549${d.slice(2)}` : d;
};
const RETRY_MS = [30_000, 2 * 60_000, 10 * 60_000, 30 * 60_000, 60 * 60_000];
const MAX_MEDIA = 10 * 1024 * 1024;
const preview = (m: Pick<MessageDoc, 'body' | 'media'>) => (m.body || (m.media ? `[${m.media.kind === 'image' ? 'foto' : m.media.kind}]` : '')).slice(0, 120);

/** Textos de los avisos (dentro de la ventana de 24 h) y parámetros de la plantilla equivalente (fuera de ella). */
export interface Notice {
  text: string;
  template: TemplateKind;
  params: string[];
}

/**
 * 10.2, 10.4, 10.5 y 16.7: webhook de Meta con verificación de firma, conversaciones, mensajes y cola de envíos.
 * El agente (agent.service) procesa los mensajes entrantes con el trabajo `whatsapp.agent`.
 */
@Injectable()
export class WhatsappService implements OnModuleInit {
  private readonly log = new Logger('WhatsApp');

  constructor(
    @InjectModel('WhatsappConversation') private readonly convs: Model<ConversationDoc>,
    @InjectModel('WhatsappMessage') private readonly msgs: Model<MessageDoc>,
    @InjectModel('WhatsappState') private readonly state: Model<WhatsappStateDoc>,
    @InjectModel('Customer') private readonly customers: Model<CustomerDoc>,
    @InjectConnection() private readonly conn: Connection,
    private readonly settings: SettingsService,
    private readonly files: FilesService,
    private readonly jobs: JobsService,
    private readonly audit: AuditService,
  ) {}

  onModuleInit() {
    this.jobs.define('whatsapp.send', async (d) => this.processSend(String(d.messageId)), { concurrency: 5 });
    this.jobs.define('whatsapp.media', async (d) => this.fetchMedia(String(d.messageId)), { concurrency: 3 });
  }

  // ---------- secretos (10.6.2) ----------

  private async secrets(): Promise<WaSecrets> {
    return ((await this.settings.get()) as unknown as { whatsappSecrets?: WaSecrets }).whatsappSecrets ?? {};
  }

  /** Los del .env son solo el valor inicial: si hay uno guardado en la base, manda ese. */
  private async appSecret() {
    const s = await this.secrets();
    return s.appSecret ? decryptField(s.appSecret.valueEnc) : (config().WHATSAPP_APP_SECRET ?? null);
  }

  async verifyToken() {
    const s = await this.secrets();
    if (s.verifyToken) return s.verifyToken;
    if (config().WHATSAPP_VERIFY_TOKEN) return config().WHATSAPP_VERIFY_TOKEN!;
    // Lo genera el sistema la primera vez (10.6.4).
    const token = randomToken(24);
    await this.conn.collection('settings').updateOne({ _id: 'main' as never, 'whatsappSecrets.verifyToken': op({ $exists: false }) }, { $set: { 'whatsappSecrets.verifyToken': token } });
    this.settings.invalidate();
    return (await this.secrets()).verifyToken ?? token;
  }

  /** Cliente de Meta, o null si WhatsApp todavía no está configurado. */
  async client(): Promise<MetaClient | null> {
    const s = await this.secrets();
    const token = s.accessToken ? decryptField(s.accessToken.valueEnc) : (config().WHATSAPP_TOKEN ?? null);
    const phoneId = (await this.settings.get()).whatsapp.phoneNumberId || config().WHATSAPP_PHONE_NUMBER_ID || '';
    return token && phoneId ? new MetaClient(token, phoneId) : null;
  }

  async setSecrets(input: z.infer<typeof whatsappSecretsSchema>, who: Who) {
    const set: Record<string, unknown> = {};
    const mk = (v: string): Secret => ({ valueEnc: encryptField(v), last4: v.slice(-4), setAt: new Date(), setBy: who.userId });
    if (input.accessToken) set['whatsappSecrets.accessToken'] = mk(input.accessToken);
    if (input.appSecret) set['whatsappSecrets.appSecret'] = mk(input.appSecret);
    await this.conn.collection('settings').updateOne({ _id: 'main' as never }, { $set: set, $inc: { version: 1 } });
    this.settings.invalidate();
    await this.audit.record(who, { action: 'settings.whatsapp_secrets', entity: 'settings', entityId: 'whatsapp', details: { accessToken: !!input.accessToken, appSecret: !!input.appSecret } });
    return this.status();
  }

  async status() {
    const [s, sec, st] = await Promise.all([this.settings.get(), this.secrets(), this.state.findById('main').lean()]);
    const names = new Map<string, string>();
    for (const x of [sec.accessToken, sec.appSecret]) {
      if (x?.setBy && !names.has(x.setBy)) names.set(x.setBy, (await this.conn.model('User').findById(x.setBy, { name: 1 }).lean<{ name: string }>())?.name ?? '');
    }
    const view = (x: Secret | undefined, env: string | undefined) => (x ? { set: true, fromEnv: false, last4: x.last4, setAt: x.setAt, setBy: x.setBy ? (names.get(x.setBy) ?? null) : null } : { set: !!env, fromEnv: !!env, last4: null, setAt: null, setBy: null });
    // Estado de las plantillas en Meta (si hay cuenta configurada).
    let templates: { name: string; language: string; status: string }[] | null = null;
    const c = await this.client();
    if (c && s.whatsapp.wabaId) templates = await c.templates(s.whatsapp.wabaId).catch(() => null);
    return {
      configured: !!c,
      webhookUrl: `${config().APP_URL.replace(/\/$/, '')}/api/v1/whatsapp/webhook`,
      verifyToken: await this.verifyToken(),
      accessToken: view(sec.accessToken, config().WHATSAPP_TOKEN),
      appSecret: view(sec.appSecret, config().WHATSAPP_APP_SECRET),
      webhookVerified: !!st?.verifiedAt,
      verifiedAt: st?.verifiedAt ?? null,
      lastWebhookAt: st?.lastWebhookAt ?? null,
      signatureErrors: (st?.signatureErrors ?? []).slice(-10).reverse(),
      templates: TEMPLATE_KINDS.map(([k, label]) => {
        const t = (s.whatsapp.templates as Record<string, { name: string; language: string } | null>)[k] ?? null;
        const remote = t && templates ? templates.find((x) => x.name === t.name && x.language === t.language) : undefined;
        return { kind: k, label, template: t, approval: !t ? null : templates === null ? 'desconocido' : (remote?.status.toLowerCase() ?? 'no_existe') };
      }),
    };
  }

  // ---------- webhook (10.2, 16.7) ----------

  async verifyWebhook(mode: string, token: string, challenge: string) {
    if (mode !== 'subscribe' || !token || !safeEqual(token, await this.verifyToken())) throw new AppError('FORBIDDEN', 403, 'Verify token incorrecto');
    await this.state.updateOne({ _id: 'main' }, { $set: { verifiedAt: new Date() } }, { upsert: true });
    return challenge;
  }

  /** Firma HMAC-SHA256 del cuerpo crudo con el App Secret, comparada en tiempo constante. Si no coincide, 401 y nada más. */
  async receive(raw: Buffer | undefined, signature: string | undefined, ip: string) {
    limits.webhook.hit('meta', 'Demasiados mensajes');
    const secret = await this.appSecret();
    const expected = secret && raw ? `sha256=${createHmac('sha256', secret).update(raw).digest('hex')}` : null;
    const ok = !!expected && !!signature && signature.length === expected.length && timingSafeEqual(Buffer.from(signature), Buffer.from(expected));
    if (!ok) {
      this.log.warn(`Webhook con firma inválida desde ${ip}`);
      await this.state.updateOne({ _id: 'main' }, { $push: { signatureErrors: { $each: [{ at: new Date(), ip }], $slice: -20 } } }, { upsert: true });
      throw unauthorized('Firma inválida');
    }
    let body: WebhookBody;
    try {
      body = JSON.parse(raw!.toString('utf8')) as WebhookBody;
    } catch {
      throw new AppError('VALIDATION_ERROR', 400, 'Cuerpo inválido');
    }
    await this.state.updateOne({ _id: 'main' }, { $set: { lastWebhookAt: new Date() } }, { upsert: true });
    for (const entry of body.entry ?? []) {
      for (const change of entry.changes ?? []) {
        const v = change.value ?? {};
        const names = new Map((v.contacts ?? []).map((c) => [c.wa_id, c.profile?.name ?? '']));
        for (const m of v.messages ?? []) await this.inbound(m, names.get(m.from) ?? '').catch((e: Error) => this.log.error(`Mensaje ${m.id}: ${e.message}`));
        for (const st of v.statuses ?? []) await this.statusUpdate(st);
      }
    }
  }

  private async findCustomer(waId: string) {
    const d = normPhone(waId);
    // Los últimos 8 dígitos, con cualquier separador en el medio (el teléfono puede estar guardado con espacios o guiones).
    const tail = d.slice(-8).split('').join('\\D*');
    const candidates = await this.customers.find({ phone: op({ $regex: `${tail}$` }), active: true, system: op({ $ne: true }) }, { phone: 1 }).lean<CustomerDoc[]>();
    return candidates.find((c) => normPhone(c.phone ?? '') === d) ?? null;
  }

  private async conversationFor(phone: string, profileName = '') {
    const existing = await this.convs.findOne({ phone, anonymizedAt: null });
    if (existing) return existing;
    const c = await this.findCustomer(phone);
    try {
      return await this.convs.create({ phone, profileName, customerId: c?._id ?? null, lastMessageAt: new Date() });
    } catch (e) {
      if ((e as { code?: number }).code === 11000) return (await this.convs.findOne({ phone, anonymizedAt: null }))!;
      throw e;
    }
  }

  private async inbound(m: WaMessage, profileName: string) {
    // Meta puede reenviar el mismo evento: si ya está, no se procesa de nuevo.
    if (await this.msgs.exists({ providerMessageId: m.id })) return;
    const conv = await this.conversationFor(m.from, profileName);
    const at = m.timestamp ? new Date(Number(m.timestamp) * 1000) : new Date();
    let body = '';
    let media: MediaDoc | null = null;
    if (m.type === 'text') body = m.text?.body ?? '';
    else if (m.type === 'button') body = m.button?.text ?? '';
    else if (m.type === 'interactive') body = m.interactive?.button_reply?.title ?? m.interactive?.list_reply?.title ?? '';
    else if (m.type === 'image' || m.type === 'document' || m.type === 'audio' || m.type === 'video' || m.type === 'sticker') {
      const x = m[m.type]!;
      body = x.caption ?? '';
      media = { kind: m.type, fileId: null, mime: x.mime_type ?? '', filename: x.filename ?? '', providerMediaId: x.id ?? null };
    } else body = `[${m.type}]`;
    let msg: MessageDoc;
    try {
      msg = (await this.msgs.create({ conversationId: conv._id, direction: 'in', author: 'cliente', kind: m.type, body: body.slice(0, 4_000), media, providerMessageId: m.id, at, handled: false, status: 'recibido' })).toObject();
    } catch (e) {
      if ((e as { code?: number }).code === 11000) return; // repetido en paralelo
      throw e;
    }
    await this.convs.updateOne(
      { _id: conv._id },
      { $set: { lastMessageAt: at, lastCustomerMessageAt: at, lastPreview: preview(msg), ...(profileName && { profileName }), ...(conv.status === 'cerrada' && { status: 'bot' }) }, $inc: { unread: 1 } },
    );
    // Solo fotos y PDF se guardan (los audios y videos quedan anotados: el agente no los procesa).
    if (media && (media.kind === 'image' || (media.kind === 'document' && /pdf/.test(media.mime)))) await this.jobs.now('whatsapp.media', { messageId: String(msg._id) });
    await this.jobs.now('whatsapp.agent', { conversationId: String(conv._id) });
  }

  private async fetchMedia(messageId: string) {
    const m = await this.msgs.findById(messageId).lean();
    const c = await this.client();
    if (!m?.media?.providerMediaId || m.media.fileId || !c) return;
    try {
      const { data } = await c.download(m.media.providerMediaId, MAX_MEDIA);
      const fileId = await this.files.save(data, { purpose: 'whatsapp', allowed: ['png', 'jpeg', 'webp', 'pdf'], maxBytes: MAX_MEDIA });
      await this.msgs.updateOne({ _id: m._id }, { $set: { 'media.fileId': fileId } });
    } catch (e) {
      this.log.warn(`No se pudo descargar el archivo del mensaje ${messageId}: ${(e as Error).message}`);
    }
  }

  private async statusUpdate(st: { id: string; status: string; errors?: { title?: string; message?: string }[] }) {
    const map: Record<string, MessageDoc['status']> = { sent: 'enviado', delivered: 'entregado', read: 'leido', failed: 'error' };
    const status = map[st.status];
    if (!status) return;
    const m = await this.msgs.findOneAndUpdate(
      { providerMessageId: st.id, direction: 'out' },
      { $set: { status, ...(status === 'error' && { error: st.errors?.[0]?.message ?? st.errors?.[0]?.title ?? 'Meta no pudo entregarlo' }) } },
      { returnDocument: 'after' },
    );
    if (m?.ref) await this.refStatus(m);
  }

  // ---------- envíos (10.4) ----------

  /** Encola un mensaje saliente. Se manda por el trabajo `whatsapp.send`, con reintentos. */
  async queue(conversationId: Types.ObjectId, input: { author: 'bot' | 'humano' | 'sistema'; body: string; kind?: string; userId?: string | null; templateName?: string | null; media?: MediaDoc | null; ref?: MessageDoc['ref']; agentRun?: MessageDoc['agentRun']; params?: string[] }) {
    const at = new Date();
    const m = await this.msgs.create({
      conversationId,
      direction: 'out',
      author: input.author,
      kind: input.kind ?? (input.templateName ? 'template' : input.media ? 'document' : 'text'),
      body: input.body,
      media: input.media ?? null,
      at,
      userId: input.userId ? new Types.ObjectId(input.userId) : null,
      status: 'en_cola',
      templateName: input.templateName ?? null,
      ref: input.ref ?? null,
      agentRun: input.agentRun ?? null,
      ...(input.params && { params: input.params }),
    });
    await this.convs.updateOne({ _id: conversationId }, { $set: { lastMessageAt: at, lastPreview: preview(m) } });
    await this.jobs.now('whatsapp.send', { messageId: String(m._id) });
    return m;
  }

  async system(conversationId: Types.ObjectId, kind: string, body: string, userId?: string | null) {
    await this.msgs.create({ conversationId, direction: 'system', author: 'sistema', kind, body, at: new Date(), userId: userId ? new Types.ObjectId(userId) : null });
  }

  private async processSend(messageId: string) {
    const m = await this.msgs.findById(messageId).lean();
    if (!m || m.status !== 'en_cola') return;
    // Orden dentro de la conversación: si hay uno anterior que todavía no se intentó mandar, espera. (Uno anterior
    // que ya falló y espera su reintento no frena a los demás.)
    if (await this.msgs.exists({ conversationId: m.conversationId, direction: 'out', status: 'en_cola', attempts: 0, at: op({ $lt: m.at }), _id: op({ $ne: m._id }) })) {
      await this.jobs.later('whatsapp.send', { messageId }, 500);
      return;
    }
    const conv = await this.convs.findById(m.conversationId).lean();
    const fail = async (error: string, retry: boolean) => {
      const attempts = m.attempts + 1;
      if (retry && attempts <= RETRY_MS.length) {
        await this.msgs.updateOne({ _id: m._id }, { $set: { attempts, error } });
        await this.jobs.later('whatsapp.send', { messageId }, RETRY_MS[attempts - 1]!);
      } else {
        await this.msgs.updateOne({ _id: m._id }, { $set: { attempts, error, status: 'error' } });
        if (m.ref) await this.refStatus({ ...m, status: 'error' });
      }
    };
    if (!conv || conv.anonymizedAt) return fail('La conversación ya no existe', false);
    const c = await this.client();
    if (!c) return fail('WhatsApp no está configurado (Configuración → Agente e integraciones).', false);
    try {
      let out: OutgoingMessage;
      let mediaId: string | null = m.media?.providerMediaId ?? null;
      if (m.media?.fileId && !mediaId) {
        const f = await this.files.readById(m.media.fileId);
        if (!f) return fail('El archivo ya no existe', false);
        mediaId = await c.upload(f.data, m.media.mime, m.media.filename);
        await this.msgs.updateOne({ _id: m._id }, { $set: { 'media.providerMediaId': mediaId } });
      }
      if (m.templateName) {
        const [name, language] = m.templateName.split(':') as [string, string];
        out = { type: 'template', name, language, bodyParams: m.params ?? [], ...(mediaId && m.media && { document: { mediaId, filename: m.media.filename } }) };
      } else if (mediaId && m.media) out = { type: 'document', mediaId, filename: m.media.filename, caption: m.body };
      else out = { type: 'text', text: m.body };
      const providerMessageId = await c.send(conv.phone, out);
      await this.msgs.updateOne({ _id: m._id }, { $set: { status: 'enviado', providerMessageId: providerMessageId || null, attempts: m.attempts + 1, error: '' } });
      if (m.ref) await this.refStatus({ ...m, status: 'enviado' });
    } catch (e) {
      const err = e instanceof MetaError ? e : new MetaError((e as Error).message, null, null);
      this.log.warn(`Envío ${messageId}: ${err.message}`);
      await fail(err.code === 131047 ? 'Pasaron más de 24 h desde el último mensaje del cliente: hace falta una plantilla aprobada.' : err.message, err.retryable);
    }
  }

  /** Actualiza el registro de envíos del remito, factura o presupuesto (5.x `sends`). */
  private async refStatus(m: Pick<MessageDoc, '_id' | 'ref' | 'status'>) {
    const status = m.status === 'error' ? 'error' : m.status === 'en_cola' ? 'en_cola' : 'enviado';
    await this.conn.collection(m.ref!.collection).updateOne({ _id: m.ref!.id, 'sends.providerId': String(m._id) }, { $set: { 'sends.$.status': status } });
  }

  /**
   * Aviso a un cliente: dentro de la ventana de 24 h va como texto; fuera, con la plantilla aprobada (si no hay,
   * no se manda y se devuelve el motivo). Opcionalmente con un PDF adjunto.
   */
  async notifyCustomer(customerId: Types.ObjectId | string, notice: Notice, extra: { pdf?: { filename: string; data: Buffer }; ref?: MessageDoc['ref']; userId?: string | null } = {}) {
    if (!(await this.client())) return { queued: false as const, reason: 'WhatsApp no está configurado.' };
    const c = await this.customers.findById(customerId, { phone: 1, name: 1 }).lean<CustomerDoc>();
    if (!c?.phone) return { queued: false as const, reason: 'El cliente no tiene teléfono cargado.' };
    const conv = await this.conversationFor(normPhone(c.phone));
    if (!conv.customerId) await this.convs.updateOne({ _id: conv._id }, { $set: { customerId: c._id } });
    return this.notifyConversation(conv._id, notice, extra);
  }

  /** Aviso (con PDF opcional) en una conversación: texto dentro de la ventana de 24 h; fuera, la plantilla aprobada. */
  async notifyConversation(conversationId: Types.ObjectId, notice: Notice, extra: { pdf?: { filename: string; data: Buffer }; ref?: MessageDoc['ref']; userId?: string | null; author?: 'sistema' | 'bot' } = {}) {
    const conv = await this.convs.findById(conversationId).lean();
    if (!conv || conv.anonymizedAt) return { queued: false as const, reason: 'La conversación ya no existe.' };
    let media: MediaDoc | null = null;
    if (extra.pdf) media = { kind: 'document', fileId: await this.files.save(extra.pdf.data, { purpose: 'whatsapp', allowed: ['pdf'], maxBytes: MAX_MEDIA }), mime: 'application/pdf', filename: extra.pdf.filename, providerMediaId: null };
    const author = extra.author ?? 'sistema';
    if (inServiceWindow(conv.lastCustomerMessageAt)) {
      const m = await this.queue(conv._id, { author, body: notice.text, kind: notice.template, media, ref: extra.ref, userId: extra.userId });
      return { queued: true as const, messageId: String(m._id), to: conv.phone };
    }
    const t = ((await this.settings.get()).whatsapp.templates as Record<string, { name: string; language: string } | null>)[notice.template];
    if (!t) return { queued: false as const, reason: `Pasaron más de 24 h desde el último mensaje del cliente y no hay plantilla para "${TEMPLATE_KINDS.find(([k]) => k === notice.template)![1]}".` };
    const m = await this.queue(conv._id, { author, body: notice.text, kind: notice.template, templateName: `${t.name}:${t.language}`, params: notice.params, media, ref: extra.ref, userId: extra.userId });
    return { queued: true as const, messageId: String(m._id), to: conv.phone };
  }

  /** Envío de un documento desde Remitos, Facturas o Presupuestos; tira error si no se puede. */
  async sendDocument(customerId: Types.ObjectId, notice: Notice, pdf: { filename: string; data: Buffer }, ref: { collection: string; id: Types.ObjectId }, userId: string) {
    const r = await this.notifyCustomer(customerId, notice, { pdf, ref, userId });
    if (!r.queued) throw new AppError('VALIDATION_ERROR', 400, r.reason);
    return r;
  }

  async testMessage(to: string, who: Who) {
    const c = await this.client();
    if (!c) throw new AppError('VALIDATION_ERROR', 400, 'Cargá el Phone Number ID y el token de acceso primero.');
    const phone = normPhone(to);
    if (phone.length < 10) throw new AppError('VALIDATION_ERROR', 400, 'Número inválido. Escribilo con código de país (ej. 54 9 223 …).');
    try {
      const id = await c.send(phone, { type: 'text', text: 'Mensaje de prueba del sistema de Nueva Era Dental.' });
      await this.audit.record(who, { action: 'whatsapp.test_message', entity: 'settings', entityId: 'whatsapp', details: { to: `…${phone.slice(-4)}` } });
      return { ok: true, id };
    } catch (e) {
      return { ok: false, message: e instanceof MetaError && e.code === 131047 ? 'Ese número no te escribió en las últimas 24 h: Meta solo deja mandarle una plantilla.' : (e as Error).message };
    }
  }

  // ---------- conversaciones en el CRM (10.5) ----------

  async list(f: z.infer<typeof conversationFilterSchema>) {
    const q: Record<string, unknown> = { anonymizedAt: null };
    if (f.status === 'sin_leer') q.unread = op({ $gt: 0 });
    else if (f.status) q.status = f.status;
    if (f.customerId) q.customerId = new Types.ObjectId(f.customerId);
    if (f.q) {
      const term = normalizeSearch(f.q);
      const cids = await this.customers.find({ searchText: op({ $regex: term.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') }) }, { _id: 1 }).limit(50).lean();
      q.$or = [{ customerId: op({ $in: cids.map((c) => c._id) }) }, { phone: op({ $regex: digits(f.q) || '^$' }) }, { profileName: op({ $regex: f.q.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), $options: 'i' }) }];
    }
    const rows = await this.convs.find(q).sort({ lastMessageAt: -1 }).limit(200).lean();
    return this.views(rows);
  }

  private async views(rows: ConversationDoc[]) {
    const cids = rows.map((r) => r.customerId).filter(Boolean);
    const uids = rows.map((r) => r.assignedUserId).filter(Boolean);
    const [cs, us, orders] = await Promise.all([
      this.customers.find({ _id: op({ $in: cids }) }, { name: 1, code: 1 }).lean<CustomerDoc[]>(),
      this.conn.model('User').find({ _id: op({ $in: uids }) }, { name: 1 }).lean<{ _id: Types.ObjectId; name: string }[]>(),
      this.conn.model('Order').find({ whatsappConversationId: op({ $in: rows.map((r) => r._id) }) }, { number: 1, status: 1, whatsappConversationId: 1, createdAt: 1 }).sort({ createdAt: -1 }).lean<{ _id: Types.ObjectId; number: string; status: string; whatsappConversationId: Types.ObjectId }[]>(),
    ]);
    const c = new Map(cs.map((x) => [String(x._id), x]));
    const u = new Map(us.map((x) => [String(x._id), x.name]));
    return rows.map((r) => {
      const cu = r.customerId ? c.get(String(r.customerId)) : undefined;
      const o = orders.find((x) => String(x.whatsappConversationId) === String(r._id));
      return {
        id: String(r._id),
        phone: r.phone,
        profileName: r.profileName,
        customer: cu ? { id: String(cu._id), name: cu.name, code: cu.code } : null,
        status: r.status,
        assignedTo: r.assignedUserId ? (u.get(String(r.assignedUserId)) ?? null) : null,
        lastMessageAt: r.lastMessageAt,
        lastPreview: r.lastPreview,
        unread: r.unread,
        inWindow: inServiceWindow(r.lastCustomerMessageAt),
        keepUntil: r.keepUntil,
        lastOrder: o ? { id: String(o._id), number: o.number, status: o.status } : null,
      };
    });
  }

  async get(id: string) {
    const c = isValidObjectId(id) ? await this.convs.findById(id).lean() : null;
    if (!c || c.anonymizedAt) throw notFound('No existe esa conversación');
    return (await this.views([c]))[0]!;
  }

  async messages(id: string) {
    await this.get(id);
    const rows = await this.msgs.find({ conversationId: new Types.ObjectId(id) }).sort({ at: -1 }).limit(300).lean();
    const uids = [...new Set(rows.map((r) => r.userId).filter(Boolean).map(String))];
    const users = new Map((await this.conn.model('User').find({ _id: op({ $in: uids }) }, { name: 1 }).lean<{ _id: Types.ObjectId; name: string }[]>()).map((x) => [String(x._id), x.name]));
    return rows.reverse().map((m) => ({
      id: String(m._id),
      direction: m.direction,
      author: m.author,
      kind: m.kind,
      body: m.body,
      at: m.at,
      status: m.status,
      error: m.error || null,
      userName: m.userId ? (users.get(String(m.userId)) ?? null) : null,
      media: m.media ? { kind: m.media.kind, filename: m.media.filename, url: m.media.fileId ? this.files.signedUrl(m.media.fileId) : null, purged: !!m.mediaPurgedAt } : null,
      templateName: m.templateName ? m.templateName.split(':')[0] : null,
      agentRun: m.agentRun ? { model: m.agentRun.model, provider: m.agentRun.provider, tools: m.agentRun.toolCalls.map((t) => t.name), inputTokens: m.agentRun.inputTokens, outputTokens: m.agentRun.outputTokens } : null,
    }));
  }

  async markRead(id: string) {
    await this.get(id);
    await this.convs.updateOne({ _id: id }, { $set: { unread: 0 } });
    return { ok: true };
  }

  /** "Tomar conversación": desde acá contesta una persona; el bot no responde (10.2 paso 3). */
  async takeover(id: string, who: Who, auto = false) {
    const c = await this.get(id);
    if (c.status === 'humano' && auto) return c;
    await this.convs.updateOne({ _id: id }, { $set: { status: 'humano', assignedUserId: new Types.ObjectId(who.userId) } });
    await this.system(new Types.ObjectId(id), 'takeover', 'Una persona tomó la conversación', who.userId);
    await this.audit.record(who, { action: 'whatsapp.takeover', entity: 'conversation', entityId: id });
    return this.get(id);
  }

  async release(id: string, who: Who) {
    await this.get(id);
    await this.convs.updateOne({ _id: id }, { $set: { status: 'bot', assignedUserId: null } });
    // Lo que llegó mientras atendía una persona no lo contesta el bot.
    await this.msgs.updateMany({ conversationId: new Types.ObjectId(id), direction: 'in', handled: false }, { $set: { handled: true } });
    await this.system(new Types.ObjectId(id), 'release', 'La conversación volvió al bot', who.userId);
    await this.audit.record(who, { action: 'whatsapp.release', entity: 'conversation', entityId: id });
    return this.get(id);
  }

  /** Una persona escribe desde el CRM. Fuera de la ventana de 24 h, solo plantillas aprobadas (10.4). */
  async humanSend(id: string, input: z.infer<typeof humanMessageSchema>, who: Who) {
    const conv = await this.convs.findById(id).lean();
    if (!conv || conv.anonymizedAt) throw notFound('No existe esa conversación');
    await this.takeover(id, who, true);
    if (input.text) {
      if (!inServiceWindow(conv.lastCustomerMessageAt)) throw new AppError('VALIDATION_ERROR', 409, 'Pasaron más de 24 h desde el último mensaje del cliente: Meta solo deja mandar plantillas aprobadas. Elegí una plantilla.');
      await this.queue(conv._id, { author: 'humano', body: input.text, userId: who.userId });
    } else {
      const t = ((await this.settings.get()).whatsapp.templates as Record<string, { name: string; language: string } | null>)[input.template!];
      if (!t) throw new AppError('VALIDATION_ERROR', 400, 'Esa plantilla no está configurada (Configuración → Agente e integraciones → WhatsApp).');
      const c = conv.customerId ? await this.customers.findById(conv.customerId, { name: 1 }).lean<CustomerDoc>() : null;
      await this.queue(conv._id, { author: 'humano', body: `Plantilla: ${TEMPLATE_KINDS.find(([k]) => k === input.template)![1]}`, templateName: `${t.name}:${t.language}`, params: [c?.name ?? conv.profileName ?? ''], userId: who.userId });
    }
    await this.convs.updateOne({ _id: conv._id }, { $set: { unread: 0 } });
    return this.messages(id);
  }

  async keepUntil(id: string, until: string | null, who: Who) {
    await this.get(id);
    await this.convs.updateOne({ _id: id }, { $set: { keepUntil: until } });
    await this.audit.record(who, { action: 'whatsapp.keep_until', entity: 'conversation', entityId: id, details: { until } });
    return this.get(id);
  }
}

// --- tipos del cuerpo que manda Meta (solo lo que se usa) ---
interface WaMediaPart {
  id?: string;
  mime_type?: string;
  caption?: string;
  filename?: string;
}
interface WaMessage {
  from: string;
  id: string;
  timestamp?: string;
  type: string;
  text?: { body: string };
  button?: { text: string };
  interactive?: { button_reply?: { title: string }; list_reply?: { title: string } };
  image?: WaMediaPart;
  document?: WaMediaPart;
  audio?: WaMediaPart;
  video?: WaMediaPart;
  sticker?: WaMediaPart;
}
interface WebhookBody {
  entry?: { changes?: { value?: { contacts?: { wa_id: string; profile?: { name?: string } }[]; messages?: WaMessage[]; statuses?: { id: string; status: string; errors?: { title?: string; message?: string }[] }[] } }[] }[];
}

@Controller('whatsapp')
export class WhatsappWebhookController {
  constructor(private readonly wa: WhatsappService) {}

  /** Verificación inicial de Meta (hub.challenge). */
  @Public()
  @Get('webhook')
  async verify(@Query('hub.mode') mode: string, @Query('hub.verify_token') token: string, @Query('hub.challenge') challenge: string, @Res() res: Response) {
    const c = await this.wa.verifyWebhook(String(mode ?? ''), String(token ?? ''), String(challenge ?? ''));
    res.type('text/plain').send(c);
  }

  /** Mensajes de Meta. Pública pero firmada: sin firma válida → 401 y no se procesa nada (16.7). */
  @Public()
  @Post('webhook')
  @HttpCode(200)
  async receive(@Req() req: RawBodyRequest<Request>) {
    await this.wa.receive(req.rawBody, req.header('x-hub-signature-256'), clientIp(req));
    return { ok: true };
  }
}

@Controller('conversations')
export class ConversationsController {
  constructor(private readonly wa: WhatsappService) {}

  @Get()
  @RequirePermission('whatsapp.reply')
  list(@Query(new Zod(conversationFilterSchema)) f: z.infer<typeof conversationFilterSchema>) {
    return this.wa.list(f);
  }

  @Get(':id')
  @RequirePermission('whatsapp.reply')
  get(@Param('id') id: string) {
    return this.wa.get(id);
  }

  @Get(':id/messages')
  @RequirePermission('whatsapp.reply')
  messages(@Param('id') id: string) {
    return this.wa.messages(id);
  }

  @Post(':id/messages')
  @RequirePermission('whatsapp.reply')
  send(@Param('id') id: string, @Body(new Zod(humanMessageSchema)) body: z.infer<typeof humanMessageSchema>, @Auth() a: AuthContext, @Req() req: Request) {
    return this.wa.humanSend(id, body, { userId: a.userId, ip: clientIp(req) });
  }

  @Post(':id/read')
  @RequirePermission('whatsapp.reply')
  read(@Param('id') id: string) {
    return this.wa.markRead(id);
  }

  @Post(':id/takeover')
  @RequirePermission('whatsapp.takeover')
  takeover(@Param('id') id: string, @Auth() a: AuthContext, @Req() req: Request) {
    return this.wa.takeover(id, { userId: a.userId, ip: clientIp(req) });
  }

  @Post(':id/release')
  @RequirePermission('whatsapp.takeover')
  release(@Param('id') id: string, @Auth() a: AuthContext, @Req() req: Request) {
    return this.wa.release(id, { userId: a.userId, ip: clientIp(req) });
  }

  /** "Conservar hasta…" (10.6.7), por ejemplo ante un reclamo. */
  @Post(':id/keep-until')
  @RequirePermission('settings.agent')
  keepUntil(@Param('id') id: string, @Body(new Zod(keepUntilSchema)) body: z.infer<typeof keepUntilSchema>, @Auth() a: AuthContext, @Req() req: Request) {
    return this.wa.keepUntil(id, body.until, { userId: a.userId, ip: clientIp(req) });
  }
}

@Controller('settings/whatsapp')
export class WhatsappSettingsController {
  constructor(private readonly wa: WhatsappService) {}

  @Get('status')
  @RequirePermission('settings.agent')
  status() {
    return this.wa.status();
  }

  @Put('secrets')
  @RequirePermission('settings.agent')
  @RequireRecentAuth()
  secrets(@Body(new Zod(whatsappSecretsSchema)) body: z.infer<typeof whatsappSecretsSchema>, @Auth() a: AuthContext, @Req() req: Request) {
    return this.wa.setSecrets(body, { userId: a.userId, ip: clientIp(req) });
  }

  @Post('test-message')
  @RequirePermission('settings.agent')
  test(@Body(new Zod(testMessageSchema)) body: z.infer<typeof testMessageSchema>, @Auth() a: AuthContext, @Req() req: Request) {
    return this.wa.testMessage(body.to, { userId: a.userId, ip: clientIp(req) });
  }
}
