import { Body, Controller, Get, Injectable, Param, Patch, Post, Query, Req, Res, type OnModuleInit } from '@nestjs/common';
import { InjectConnection, InjectModel } from '@nestjs/mongoose';
import {
  orderVersionSchema,
  quoteConvertSchema,
  quoteCreateSchema,
  quoteFilterSchema,
  quoteRefreshSchema,
  quoteSendSchema,
  quoteUpdateSchema,
  repriceLines,
  type LineInput,
  staleQuote,
  totalsOf,
} from '@ned/shared';
import type { Request, Response } from 'express';
import { isValidObjectId, Types, type ClientSession, type Connection, type Model } from 'mongoose';
import type { z } from 'zod';
import { Auth, RequirePermission, type AuthContext } from '../../common/auth-context';
import { nextNumber } from '../../common/counters';
import { op } from '../../common/db';
import { AppError, notFound } from '../../common/errors';
import { withTransaction } from '../../common/transaction';
import { Zod } from '../../common/validation';
import { AuditService } from '../audit/audit.service';
import type { CustomerDoc } from '../customers/models';
import type { ProductDoc } from '../inventory/models';
import { SettingsService } from '../settings/settings.service';
import { WebhooksService } from '../whatsapp/webhooks.service';
import { WhatsappService } from '../whatsapp/whatsapp.service';
import { addDays, buildLines, endOfDayAR, lineView, todayAR, type Who } from './lines';
import type { LineItemDoc, QuoteDoc } from './models';
import { OrdersService, whoOf } from './orders';
import { issuerSnapshot, partySnapshot, sendPdf } from '../billing/remitos';
import type { IssuerSnapshot } from '../billing/models';
import { dateAR, quoteDocData, renderDoc } from '../billing/pdf';
import { FilesService } from '../files/files.service';
import { MailService } from '../mail/mail.service';
import { JobsService } from '../jobs/jobs.service';

type CreateInput = z.infer<typeof quoteCreateSchema>;
type UpdateInput = z.infer<typeof quoteUpdateSchema>;

const conflict = () => new AppError('VERSION_CONFLICT', 409, 'Otra persona modificó este presupuesto. Recargá y volvé a intentar.');
const badState = (msg: string) => new AppError('INVALID_STATE_TRANSITION', 409, msg);
const num = (n: number) => `PR-${String(n).padStart(4, '0')}`;

/** Presupuestos (7.2): quedan guardados, se editan hasta convertirse, vencen, se actualizan a precios de hoy y se convierten en pedido. */
@Injectable()
export class QuotesService implements OnModuleInit {
  constructor(
    @InjectModel('Quote') private readonly quotes: Model<QuoteDoc>,
    @InjectModel('Customer') private readonly customers: Model<CustomerDoc>,
    @InjectConnection() private readonly conn: Connection,
    private readonly settings: SettingsService,
    private readonly audit: AuditService,
    private readonly orders: OrdersService,
    private readonly files: FilesService,
    private readonly mail: MailService,
    private readonly jobs: JobsService,
    private readonly wa: WhatsappService,
    private readonly webhooks: WebhooksService,
  ) {}

  onModuleInit() {
    // 7.2: además de al leer, un trabajo diario vence los presupuestos (decisión 85).
    this.jobs.define('quotes.expire', () => this.expire(), { every: '5 0 * * *' });
  }

  /**
   * 7.2: borrador o enviado con la validez cumplida → vencido. Se evalúa al leer y antes de cada acción.
   */
  private async expire(session?: ClientSession) {
    await this.quotes.updateMany(
      { status: op({ $in: ['borrador', 'enviado'] }), validUntil: op({ $lt: new Date() }) },
      { $set: { status: 'vencido' }, $inc: { version: 1 }, $push: { events: { at: new Date(), userId: null, type: 'expired' } } },
      { session },
    );
  }

  private async validUntil(days?: number) {
    return endOfDayAR(addDays(todayAR(), days ?? (await this.settings.get()).quotes.defaultValidityDays));
  }

  private async prices(items: LineItemDoc[]) {
    const ps = await (this.conn.model('Product') as Model<ProductDoc>).find({ _id: op({ $in: items.map((i) => i.productId) }) }, { priceCents: 1 }).lean<ProductDoc[]>();
    return new Map(ps.map((p) => [String(p._id), p.priceCents]));
  }

  async list(f: z.infer<typeof quoteFilterSchema>) {
    await this.expire();
    const q: Record<string, unknown> = {};
    if (f.customerId) q.customerId = new Types.ObjectId(f.customerId);
    if (f.status === 'abiertos') q.status = op({ $in: ['borrador', 'enviado'] });
    else if (f.status) q.status = f.status;
    const rows = await this.quotes.find(q).sort({ createdAt: -1 }).limit(f.limit ?? 300).lean<QuoteDoc[]>();
    const all = await this.quotes.find({}, { status: 1, totals: 1 }).lean<QuoteDoc[]>();
    const open = all.filter((x) => x.status === 'borrador' || x.status === 'enviado');
    const accepted = all.filter((x) => x.status === 'aceptado');
    const decided = all.filter((x) => !['borrador', 'enviado'].includes(x.status));
    return {
      items: await this.views(rows),
      summary: {
        open: open.length,
        acceptedWithoutOrder: accepted.length,
        openTotalCents: [...open, ...accepted].reduce((a, x) => a + x.totals.totalCents, 0),
        conversionPct: decided.length ? Math.round((all.filter((x) => x.status === 'convertido').length / decided.length) * 100) : 0,
        expired: all.filter((x) => x.status === 'vencido').length,
      },
    };
  }

  async get(id: string) {
    await this.expire();
    const [v] = await this.views([await this.find(id)]);
    return v!;
  }

  private async find(id: string, session?: ClientSession) {
    const q = isValidObjectId(id) ? await this.quotes.findById(id).session(session ?? null).lean<QuoteDoc>() : null;
    if (!q) throw notFound('No existe ese presupuesto');
    return q;
  }

  private async views(rows: QuoteDoc[]) {
    const cs = await this.customers.find({ _id: op({ $in: rows.map((r) => r.customerId) }) }, { name: 1, code: 1, cuit: 1, ivaCondition: 1, circulo: 1, system: 1 }).lean<CustomerDoc[]>();
    const c = new Map(cs.map((x) => [String(x._id), x]));
    const prices = await this.prices(rows.flatMap((r) => r.items));
    const orderIds = rows.map((r) => r.orderId).filter(Boolean);
    const orders = orderIds.length ? await this.conn.model('Order').find({ _id: op({ $in: orderIds }) }, { number: 1 }).lean<{ _id: Types.ObjectId; number: string }[]>() : [];
    const onum = new Map(orders.map((o) => [String(o._id), o.number]));
    return rows.map((q) => {
      const cu = c.get(String(q.customerId));
      // Pedido por WhatsApp desde un número sin cliente: se muestra el contacto (decisión 194).
      const prospect = q.contact && cu?.system ? q.contact : null;
      return {
        id: String(q._id),
        number: q.number,
        customerId: prospect ? null : String(q.customerId),
        customer: prospect
          ? { name: prospect.name || `+${prospect.phone}`, code: 'WhatsApp', cuit: '', ivaCondition: 'Sin cliente registrado', circulo: { member: false, license: '' } }
          : cu
            ? { name: cu.name, code: cu.code, cuit: cu.cuit, ivaCondition: cu.ivaCondition, circulo: cu.circulo }
            : null,
        contact: q.contact ? { name: q.contact.name, phone: q.contact.phone, conversationId: q.contact.conversationId ? String(q.contact.conversationId) : null } : null,
        status: q.status,
        issuedAt: q.issuedAt,
        validUntil: q.validUntil,
        items: q.items.map(lineView),
        discountPct: q.discountPct,
        totals: q.totals,
        priceListDate: q.priceListDate,
        stale: q.status === 'convertido' ? null : staleQuote(q.items, q.discountPct, prices),
        orderId: q.orderId ? String(q.orderId) : null,
        orderNumber: q.orderId ? (onum.get(String(q.orderId)) ?? null) : null,
        sends: q.sends,
        notes: q.notes,
        events: q.events,
        version: q.version,
      };
    });
  }

  private async customerFor(id: string, session: ClientSession) {
    const c = isValidObjectId(id) ? await this.customers.findById(id).session(session).lean<CustomerDoc>() : null;
    if (!c) throw notFound('No existe ese cliente');
    if (c.system) throw new AppError('VALIDATION_ERROR', 400, 'Los presupuestos son para clientes registrados, no para consumidor final.');
    if (!c.active) throw new AppError('VALIDATION_ERROR', 400, `${c.name} está inactivo.`);
    return c;
  }

  /** Escribe con control de versión y estado, y agrega el evento. */
  private async save(session: ClientSession, q: QuoteDoc, set: Record<string, unknown>, who: Who, type: string, data?: unknown) {
    const r = await this.quotes.updateOne(
      { _id: q._id, version: q.version, status: q.status },
      { $set: { ...set, updatedBy: new Types.ObjectId(who.userId) }, $inc: { version: 1 }, $push: { events: { at: new Date(), userId: new Types.ObjectId(who.userId), type, data } } },
      { session },
    );
    if (r.modifiedCount !== 1) throw conflict();
  }

  /** Lee para una acción: vence lo que corresponda, controla la versión y los estados permitidos. */
  private async forAction(session: ClientSession, id: string, version: number, allowed: QuoteDoc['status'][], msg: string) {
    await this.expire(session);
    const q = await this.find(id, session);
    if (!allowed.includes(q.status)) throw badState(msg);
    if (q.version !== version) throw conflict();
    return q;
  }

  async create(input: CreateInput, who: Who) {
    const id = await withTransaction(this.conn, async (session) => {
      const c = await this.customerFor(input.customerId, session);
      const discountPct = input.discountPct ?? 0;
      const { items, totals } = await buildLines(this.conn, session, input.items, { discountPct, settings: await this.settings.get(), who });
      return this.insert(session, { customerId: c._id, items, totals, discountPct, notes: input.notes ?? '', validityDays: input.validityDays }, who, 'created', c.name);
    });
    return this.get(id);
  }

  private async insert(
    session: ClientSession,
    d: { customerId: Types.ObjectId; items: LineItemDoc[]; totals: QuoteDoc['totals']; discountPct: number; notes: string; validityDays?: number; contact?: QuoteDoc['contact'] },
    who: Who,
    type: string,
    customerName: string,
    data?: unknown,
  ) {
    const number = num(await nextNumber(this.conn, 'quote', session));
    const now = new Date();
    const [q] = await this.quotes.create(
      [
        {
          number,
          customerId: d.customerId,
          status: 'borrador',
          issuedAt: now,
          validUntil: await this.validUntil(d.validityDays),
          items: d.items,
          discountPct: d.discountPct,
          totals: d.totals,
          priceListDate: now,
          notes: d.notes,
          contact: d.contact ?? null,
          issuer: issuerSnapshot(await this.settings.get(), 'presupuesto'),
          events: [{ at: now, userId: new Types.ObjectId(who.userId), type, data }],
          createdBy: who.userId,
          updatedBy: who.userId,
        },
      ],
      { session },
    );
    await this.audit.record(who, { action: `quote.${type}`, entity: 'quote', entityId: String(q!._id), after: { number, customer: customerName, totalCents: d.totals.totalCents, ...(data as object) } }, session);
    return String(q!._id);
  }

  /** Se edita mientras no esté convertido. Los renglones que ya estaban conservan su precio. */
  async update(id: string, input: UpdateInput, who: Who) {
    await withTransaction(this.conn, async (session) => {
      const q = await this.forAction(session, id, input.version, ['borrador', 'enviado', 'aceptado', 'rechazado', 'vencido'], 'Un presupuesto convertido en pedido ya no se edita.');
      const discountPct = input.discountPct ?? 0;
      const { items, totals } = await buildLines(this.conn, session, input.items, { previous: q.items, previousDiscountPct: q.discountPct, discountPct, settings: await this.settings.get(), who });
      const set: Record<string, unknown> = { items, totals, discountPct, notes: input.notes ?? q.notes };
      // La validez se cambia mientras está abierto; un vencido se renueva con "Actualizar precios y renovar".
      if (input.validityDays && (q.status === 'borrador' || q.status === 'enviado')) set.validUntil = await this.validUntil(input.validityDays);
      await this.save(session, q, set, who, 'edited', { totalCents: totals.totalCents });
      await this.audit.record(who, { action: 'quote.update', entity: 'quote', entityId: id, before: { totalCents: q.totals.totalCents }, after: { totalCents: totals.totalCents } }, session);
    });
    return this.get(id);
  }

  /**
   * Envía y pasa a "enviado". Email: con el PDF adjunto. WhatsApp: el PDF por la cola de envíos (10.4).
   */
  async send(id: string, input: z.infer<typeof quoteSendSchema>, who: Who) {
    let to = '';
    if (input.channel === 'email') {
      const q = await this.find(id);
      const c = await this.customers.findById(q.customerId, { email: 1 }).lean<CustomerDoc>();
      to = input.to ?? c?.email ?? '';
      if (!to) throw new AppError('VALIDATION_ERROR', 400, 'El cliente no tiene email. Cargá uno para enviarlo.');
    }
    await withTransaction(this.conn, async (session) => {
      const q = await this.forAction(session, id, input.version, ['borrador', 'enviado', 'aceptado'], 'Solo se envían presupuestos abiertos o aceptados.');
      let providerId: string | null = null;
      if (input.channel === 'whatsapp') {
        const c = await this.customers.findById(q.customerId, { name: 1 }).lean<CustomerDoc>();
        const name = c?.name ?? '';
        const r = await this.wa.sendDocument(q.customerId, { text: `Hola ${name}: te enviamos el presupuesto ${q.number}, válido hasta el ${dateAR(q.validUntil)}.`, template: 'quoteSent', params: [name, q.number, dateAR(q.validUntil)] }, await this.pdf(id, q), { collection: 'quotes', id: q._id }, who.userId);
        providerId = r.messageId;
      }
      const status = input.channel === 'email' ? 'enviado' : 'en_cola';
      await this.quotes.updateOne(
        { _id: q._id, version: q.version },
        { $push: { sends: { channel: input.channel, at: new Date(), userId: new Types.ObjectId(who.userId), status, providerId } } },
        { session },
      );
      await this.save(session, q, { status: q.status === 'borrador' ? 'enviado' : q.status }, who, 'sent', { channel: input.channel });
      await this.audit.record(who, { action: 'quote.send', entity: 'quote', entityId: id, details: { number: q.number, channel: input.channel } }, session);
      // El email sale dentro de la transacción: si falla, no queda registrado como enviado.
      if (input.channel === 'email') {
        const pdf = await this.pdf(id, q);
        const issuer = (q.issuer as IssuerSnapshot | null) ?? issuerSnapshot(await this.settings.get(), 'presupuesto');
        await this.mail.send({
          to,
          subject: `Presupuesto ${q.number} · ${issuer.business.name}`,
          text: `Hola:\n\nTe enviamos el presupuesto ${q.number}, válido hasta el ${dateAR(q.validUntil)}.\n\n${issuer.business.name}`,
          attachments: [{ filename: pdf.filename, content: pdf.data, contentType: 'application/pdf' }],
        });
      }
    });
    const sent = await this.quotes.findById(id, { number: 1, customerId: 1, totals: 1 }).lean<QuoteDoc>();
    if (sent) await this.webhooks.emit('quote.sent', { id, number: sent.number, customerId: String(sent.customerId), channel: input.channel, totalCents: sent.totals.totalCents });
    return this.get(id);
  }

  /**
   * Presupuesto pedido por WhatsApp (herramienta crear_presupuesto): para el cliente de la conversación o, si el número
   * no tiene cliente, a consumidor final con el contacto. Se manda en PDF por la misma conversación y queda "enviado".
   * Con `dryRun` (chat de prueba) solo calcula.
   */
  async createFromWhatsapp(input: { customerId: string | null; contact: { name: string; phone: string; conversationId: Types.ObjectId | null }; lines: LineInput[]; notes: string }, who: Who, dryRun = false) {
    const s = await this.settings.get();
    if (dryRun) {
      const { totals } = await buildLines(this.conn, null, input.lines, { discountPct: 0, settings: s, who });
      return { dryRun: true as const, totals, validUntil: await this.validUntil() };
    }
    const id = await withTransaction(this.conn, async (session) => {
      const c = input.customerId ? await this.customerFor(input.customerId, session) : await this.customers.findOne({ system: true }).session(session).lean<CustomerDoc>();
      if (!c) throw notFound('No existe el cliente');
      const { items, totals } = await buildLines(this.conn, session, input.lines, { discountPct: 0, settings: s, who });
      return this.insert(session, { customerId: c._id, items, totals, discountPct: 0, notes: input.notes, contact: c.system ? input.contact : null }, who, 'created', c.system ? input.contact.name : c.name, { source: 'whatsapp' });
    });
    const q = await this.find(id);
    let queued: { messageId: string } | null = null;
    if (input.contact.conversationId) {
      const name = input.customerId ? ((await this.customers.findById(input.customerId, { name: 1 }).lean<CustomerDoc>())?.name ?? '') : input.contact.name;
      const r = await this.wa.notifyConversation(input.contact.conversationId, { text: `Te mandamos el presupuesto ${q.number}, válido hasta el ${dateAR(q.validUntil)}.`, template: 'quoteSent', params: [name, q.number, dateAR(q.validUntil)] }, { pdf: await this.pdf(id, q), ref: { collection: 'quotes', id: q._id }, author: 'bot' });
      if (r.queued) queued = { messageId: r.messageId };
    }
    if (queued) {
      await withTransaction(this.conn, async (session) => {
        const cur = await this.find(id, session);
        await this.quotes.updateOne({ _id: cur._id }, { $push: { sends: { channel: 'whatsapp', at: new Date(), userId: new Types.ObjectId(who.userId), status: 'en_cola', providerId: queued!.messageId } } }, { session });
        await this.save(session, cur, { status: 'enviado' }, who, 'sent', { channel: 'whatsapp' });
      });
      await this.webhooks.emit('quote.sent', { id, number: q.number, customerId: input.customerId, channel: 'whatsapp', totalCents: q.totals.totalCents });
    }
    return { dryRun: false as const, quote: await this.get(id), sent: !!queued };
  }

  /** PDF con el emisor congelado al crearlo (los anteriores a la Etapa 5 usan la configuración actual). */
  async pdf(id: string, loaded?: QuoteDoc) {
    const q = loaded ?? (await this.find(id));
    const c = await this.customers.findById(q.customerId).lean<CustomerDoc>();
    if (!c) throw notFound('No existe el cliente del presupuesto');
    const issuer = (q.issuer as IssuerSnapshot | null) ?? issuerSnapshot(await this.settings.get(), 'presupuesto');
    const f = issuer.logoFileId ? await this.files.readById(issuer.logoFileId) : null;
    const logo = f && (f.kind === 'png' || f.kind === 'jpeg') ? f.data : null;
    const party = partySnapshot(c);
    if (q.contact && c.system) Object.assign(party, { name: q.contact.name || `+${q.contact.phone}`, phone: `+${q.contact.phone}`, ivaCondition: '', cuit: '' });
    return { filename: `Presupuesto-${q.number}.pdf`, data: await renderDoc(quoteDocData(q, party, issuer), logo) };
  }

  async setStatus(id: string, version: number, to: 'aceptado' | 'rechazado', who: Who) {
    await withTransaction(this.conn, async (session) => {
      const allowed: QuoteDoc['status'][] = to === 'aceptado' ? ['borrador', 'enviado'] : ['borrador', 'enviado', 'aceptado', 'vencido'];
      const q = await this.forAction(session, id, version, allowed, to === 'aceptado' ? 'Solo se aceptan presupuestos abiertos. Si venció, actualizá los precios primero.' : 'Ese presupuesto ya no se puede rechazar.');
      await this.save(session, q, { status: to }, who, to === 'aceptado' ? 'accepted' : 'rejected');
      await this.audit.record(who, { action: `quote.${to === 'aceptado' ? 'accept' : 'reject'}`, entity: 'quote', entityId: id, details: { number: q.number } }, session);
    });
    return this.get(id);
  }

  /** "Actualizar precios y renovar" (7.2): precios de hoy, validez nueva, vuelve a borrador y deja registro. */
  async refresh(id: string, input: z.infer<typeof quoteRefreshSchema>, who: Who) {
    await withTransaction(this.conn, async (session) => {
      const q = await this.forAction(session, id, input.version, ['borrador', 'enviado', 'aceptado', 'rechazado', 'vencido'], 'Un presupuesto convertido ya no se actualiza.');
      const items = repriceLines(q.items, await this.prices(q.items));
      const totals = totalsOf(items, q.discountPct);
      const now = new Date();
      await this.save(session, q, { items, totals, status: 'borrador', issuedAt: now, priceListDate: now, validUntil: await this.validUntil(input.validityDays) }, who, 'prices_refreshed', {
        beforeCents: q.totals.totalCents,
        afterCents: totals.totalCents,
        from: q.status,
      });
      await this.audit.record(who, { action: 'quote.refresh_prices', entity: 'quote', entityId: id, before: { totalCents: q.totals.totalCents, status: q.status }, after: { totalCents: totals.totalCents, status: 'borrador' } }, session);
    });
    return this.get(id);
  }

  /** Copia nueva en borrador con los precios de hoy. */
  async duplicate(id: string, who: Who) {
    const newId = await withTransaction(this.conn, async (session) => {
      const q = await this.find(id, session);
      const items = repriceLines(q.items, await this.prices(q.items));
      if (q.contact && (await this.customers.exists({ _id: q.customerId, system: true }).session(session))) {
        return this.insert(session, { customerId: q.customerId, items, totals: totalsOf(items, q.discountPct), discountPct: q.discountPct, notes: q.notes, contact: q.contact }, who, 'duplicated', q.contact.name, { from: q.number });
      }
      const c = await this.customerFor(String(q.customerId), session);
      return this.insert(session, { customerId: c._id, items, totals: totalsOf(items, q.discountPct), discountPct: q.discountPct, notes: q.notes }, who, 'duplicated', c.name, { from: q.number });
    });
    return this.get(newId);
  }

  /**
   * Convertir en pedido (7.2): el editor parte de los renglones del presupuesto (con sus precios) y se pueden
   * quitar productos o cambiar valores. El pedido y el "convertido" se guardan en la misma transacción.
   */
  async convert(id: string, input: z.infer<typeof quoteConvertSchema>, who: Who) {
    const orderId = await withTransaction(this.conn, async (session) => {
      const q = await this.forAction(session, id, input.quoteVersion, ['borrador', 'enviado', 'aceptado'], 'Solo se convierten presupuestos abiertos o aceptados. Si venció, actualizá los precios primero.');
      const { quoteVersion: _, customerId: chosen, ...order } = input;
      // Presupuesto pedido por WhatsApp sin cliente: el pedido va al cliente que se elige al convertirlo.
      const prospect = !!q.contact && !!(await this.customers.exists({ _id: q.customerId, system: true }).session(session));
      if (prospect && !chosen) throw new AppError('VALIDATION_ERROR', 400, 'Este presupuesto se pidió por WhatsApp sin cliente: elegí a qué cliente va el pedido.');
      const customerId = prospect ? chosen! : String(q.customerId);
      const o = await this.orders.createInTx(session, { ...order, customerId }, who, { previous: q.items, previousDiscountPct: q.discountPct, quoteId: q._id });
      await this.save(session, q, { status: 'convertido', orderId: o._id, ...(prospect && { customerId: new Types.ObjectId(customerId) }) }, who, 'converted', { orderId: o._id, number: o.number });
      return String(o._id);
    });
    return this.orders.get(orderId);
  }
}

@Controller('quotes')
export class QuotesController {
  constructor(private readonly service: QuotesService) {}

  @Get()
  @RequirePermission('quotes.manage')
  list(@Query(new Zod(quoteFilterSchema)) q: z.infer<typeof quoteFilterSchema>) {
    return this.service.list(q);
  }

  @Get(':id')
  @RequirePermission('quotes.manage')
  get(@Param('id') id: string) {
    return this.service.get(id);
  }

  @Post()
  @RequirePermission('quotes.manage')
  create(@Body(new Zod(quoteCreateSchema)) body: CreateInput, @Auth() a: AuthContext, @Req() req: Request) {
    return this.service.create(body, whoOf(a, req));
  }

  @Patch(':id')
  @RequirePermission('quotes.manage')
  update(@Param('id') id: string, @Body(new Zod(quoteUpdateSchema)) body: UpdateInput, @Auth() a: AuthContext, @Req() req: Request) {
    return this.service.update(id, body, whoOf(a, req));
  }

  @Get(':id/pdf')
  @RequirePermission('quotes.manage')
  async pdf(@Param('id') id: string, @Res() res: Response) {
    sendPdf(res, await this.service.pdf(id));
  }

  @Post(':id/send')
  @RequirePermission('quotes.manage')
  send(@Param('id') id: string, @Body(new Zod(quoteSendSchema)) body: z.infer<typeof quoteSendSchema>, @Auth() a: AuthContext, @Req() req: Request) {
    return this.service.send(id, body, whoOf(a, req));
  }

  @Post(':id/accept')
  @RequirePermission('quotes.manage')
  accept(@Param('id') id: string, @Body(new Zod(orderVersionSchema)) body: z.infer<typeof orderVersionSchema>, @Auth() a: AuthContext, @Req() req: Request) {
    return this.service.setStatus(id, body.version, 'aceptado', whoOf(a, req));
  }

  @Post(':id/reject')
  @RequirePermission('quotes.manage')
  reject(@Param('id') id: string, @Body(new Zod(orderVersionSchema)) body: z.infer<typeof orderVersionSchema>, @Auth() a: AuthContext, @Req() req: Request) {
    return this.service.setStatus(id, body.version, 'rechazado', whoOf(a, req));
  }

  @Post(':id/refresh-prices')
  @RequirePermission('quotes.manage')
  refresh(@Param('id') id: string, @Body(new Zod(quoteRefreshSchema)) body: z.infer<typeof quoteRefreshSchema>, @Auth() a: AuthContext, @Req() req: Request) {
    return this.service.refresh(id, body, whoOf(a, req));
  }

  @Post(':id/duplicate')
  @RequirePermission('quotes.manage')
  duplicate(@Param('id') id: string, @Auth() a: AuthContext, @Req() req: Request) {
    return this.service.duplicate(id, whoOf(a, req));
  }

  @Post(':id/convert')
  @RequirePermission('quotes.manage', 'orders.create')
  convert(@Param('id') id: string, @Body(new Zod(quoteConvertSchema)) body: z.infer<typeof quoteConvertSchema>, @Auth() a: AuthContext, @Req() req: Request) {
    return this.service.convert(id, body, whoOf(a, req));
  }
}
