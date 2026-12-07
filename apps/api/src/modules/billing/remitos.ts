import { Body, Controller, Get, Injectable, Param, Post, Query, Req, Res } from '@nestjs/common';
import { InjectConnection, InjectModel } from '@nestjs/mongoose';
import { docPreviewSchema, docSendSchema, formatRemitoNumber, orderPaymentLabel, remitoDecisionSchema, remitoFilterSchema, remitoVoidSchema, POS_METHODS } from '@ned/shared';
import type { Request, Response } from 'express';
import { isValidObjectId, Types, type ClientSession, type Connection, type Model } from 'mongoose';
import type { z } from 'zod';
import { Auth, RequirePermission, RequireRecentAuth, type AuthContext } from '../../common/auth-context';
import { nextNumber, remitoCounterKey } from '../../common/counters';
import { op } from '../../common/db';
import { AppError, notFound } from '../../common/errors';
import { withTransaction } from '../../common/transaction';
import { Zod } from '../../common/validation';
import { AuditService } from '../audit/audit.service';
import { postLedger } from '../customers/ledger';
import type { CustomerDoc } from '../customers/models';
import { FilesService } from '../files/files.service';
import { applyStock } from '../inventory/stock';
import { MailService } from '../mail/mail.service';
import { whoOf, type Who } from '../orders/lines';
import type { LineItemDoc, OrderDoc } from '../orders/models';
import { SettingsService } from '../settings/settings.service';
import { WhatsappService } from '../whatsapp/whatsapp.service';
import type { SettingsData } from '../settings/settings.model';
import type { IssuerSnapshot, PartySnapshot, RemitoDoc } from './models';
import { dateAR, quoteDocData, remitoDocData, renderDoc } from './pdf';

const conflict = () => new AppError('VERSION_CONFLICT', 409, 'Otra persona modificó este remito. Recargá y volvé a intentar.');
const badState = (msg: string) => new AppError('INVALID_STATE_TRANSITION', 409, msg);

/** Emisor congelado al emitir: datos del negocio, banco, pie y copias vigentes (7.11, no retroactivo). */
export function issuerSnapshot(s: SettingsData, kind: 'remito' | 'presupuesto' | 'factura'): IssuerSnapshot {
  return {
    business: { ...s.business },
    bank: { ...s.bank },
    footer: kind === 'remito' ? s.documents.remitoFooter : kind === 'factura' ? s.documents.invoiceFooter : s.documents.quoteFooter,
    copies: kind === 'remito' ? [...s.documents.remitoCopies] : [],
    showCcBox: s.documents.showCcBox,
    remitoMode: kind === 'remito' ? { mode: s.remito.mode as 'interno' | 'cai', cai: s.remito.cai, caiExpiry: s.remito.caiExpiry } : null,
    logoFileId: s.logoFileId,
  };
}

export function partySnapshot(c: CustomerDoc, buyer?: { name: string; document: string }): PartySnapshot {
  if (c.system) return { name: buyer?.name || c.name, code: c.code, cuit: buyer?.document ?? '', ivaCondition: c.ivaCondition, address: '', phone: '', circulo: '' };
  return { name: c.name, code: c.code, cuit: c.cuit ?? '', ivaCondition: c.ivaCondition, address: c.deliveryAddress ?? '', phone: c.phone ?? '', circulo: c.circulo?.member ? c.circulo.license : '' };
}

/** Condición de venta para el comprobante. */
function paymentInfo(o: Pick<OrderDoc, 'payment'>, s: SettingsData) {
  const p = o.payment;
  if (p.method === 'contado') {
    const label = s.sales.paymentMethods.find((m) => m.key === p.posMethod)?.label ?? POS_METHODS.find(([k]) => k === p.posMethod)?.[1] ?? 'Contado';
    return { method: 'contado', label: `Contado · ${label}`, termDays: null, installments: null };
  }
  if (p.method === 'cuenta_corriente') {
    const days = s.credit.defaultTermDays;
    return { method: p.method, label: `Cuenta corriente · ${days} días`, termDays: days, installments: null };
  }
  if (p.method === 'circulo') return { method: p.method, label: `Círculo Odontológico · ${p.installments ?? 1} cuota(s)`, termDays: null, installments: p.installments ?? 1 };
  return { method: p.method, label: orderPaymentLabel(p.method), termDays: null, installments: null };
}

export interface IssueRemitoArgs {
  order: Pick<OrderDoc, '_id' | 'number' | 'customerId' | 'items' | 'totals' | 'discountPct' | 'payment' | 'buyerName' | 'buyerDocument'>;
  customer: CustomerDoc;
  settings: SettingsData;
  delivery: string;
  who: Who;
  /** `check`: venta en cuenta corriente que tiene que respetar el tope (mostrador sin autorización). */
  limit: 'check' | 'skip';
}

/**
 * [CRÍTICO] 6.6 Emitir remito, dentro de la transacción que recibe. La usan "pasar a tanda" y el mostrador.
 * - número correlativo por punto de venta (`remito:0003`);
 * - renglones y totales copiados del pedido;
 * - asiento `venta` en la cuenta corriente (la deuda nace con el remito, decisión 101); consumidor final no tiene libro;
 * - en cuenta corriente, `accountSnapshot` con el saldo anterior, la compra y el saldo nuevo.
 */
export async function issueRemito(conn: Connection, session: ClientSession, a: IssueRemitoArgs) {
  const { order: o, customer: c, settings: s } = a;
  const pointOfSale = s.remito.pointOfSale;
  const number = await nextNumber(conn, remitoCounterKey(pointOfSale), session);
  const formatted = formatRemitoNumber(pointOfSale, number);
  const _id = new Types.ObjectId();
  let ledgerEntryId: Types.ObjectId | null = null;
  let accountSnapshot: RemitoDoc['accountSnapshot'] = null;
  if (!c.system) {
    const posted = await postLedger(conn, session, {
      customerId: c._id,
      type: 'venta',
      debitCents: o.totals.totalCents,
      refType: 'remito',
      refId: _id,
      refNumber: `R ${formatted}`,
      description: `Remito R ${formatted} · Pedido ${o.number}`,
      userId: a.who.userId,
      limit: a.limit,
    });
    ledgerEntryId = posted.entry._id;
    if (o.payment.method === 'cuenta_corriente') {
      accountSnapshot = { previousBalanceCents: posted.balanceAfterCents - o.totals.totalCents, purchaseCents: o.totals.totalCents, newBalanceCents: posted.balanceAfterCents };
    }
  }
  await (conn.model('Remito') as Model<RemitoDoc>).create(
    [
      {
        _id,
        pointOfSale,
        number,
        formatted,
        customerId: c._id,
        orderIds: [o._id],
        orderNumber: o.number,
        issuedAt: new Date(),
        items: o.items,
        discountPct: o.discountPct,
        totals: o.totals,
        accountSnapshot,
        payment: paymentInfo(o, s),
        delivery: a.delivery,
        issuer: issuerSnapshot(s, 'remito'),
        customer: partySnapshot(c, { name: o.buyerName, document: o.buyerDocument }),
        ledgerEntryId,
        userId: new Types.ObjectId(a.who.userId),
      },
    ],
    { session },
  );
  return { remitoId: _id, formatted, ledgerEntryId };
}

const stateOf = (r: Pick<RemitoDoc, 'voided' | 'invoiceId' | 'invoiceDecision'>) => (r.voided ? 'anulado' : r.invoiceId ? 'facturado' : r.invoiceDecision === 'solo_remito' ? 'solo_remito' : 'pendiente');

@Injectable()
export class RemitosService {
  constructor(
    @InjectModel('Remito') private readonly remitos: Model<RemitoDoc>,
    @InjectModel('Order') private readonly orders: Model<OrderDoc>,
    @InjectModel('Customer') private readonly customers: Model<CustomerDoc>,
    @InjectConnection() private readonly conn: Connection,
    private readonly settings: SettingsService,
    private readonly audit: AuditService,
    private readonly files: FilesService,
    private readonly mail: MailService,
    private readonly wa: WhatsappService,
  ) {}

  private async find(id: string, session?: ClientSession) {
    const r = isValidObjectId(id) ? await this.remitos.findById(id).session(session ?? null).lean<RemitoDoc>() : null;
    if (!r) throw notFound('No existe ese remito');
    return r;
  }

  async list(f: z.infer<typeof remitoFilterSchema>) {
    const q: Record<string, unknown> = {};
    if (f.customerId) q.customerId = new Types.ObjectId(f.customerId);
    if (f.state === 'anulado') q.voided = op({ $ne: null });
    else if (f.state) {
      q.voided = null;
      if (f.state === 'facturado') q.invoiceId = op({ $ne: null });
      else Object.assign(q, { invoiceId: null, invoiceDecision: f.state });
    }
    if (f.q) {
      const t = f.q.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      q.$or = op([{ formatted: op({ $regex: t }) }, { orderNumber: op({ $regex: t, $options: 'i' }) }, { 'customer.name': op({ $regex: t, $options: 'i' }) }]);
    }
    const rows = await this.remitos.find(q, { items: 0, issuer: 0 }).sort({ issuedAt: -1 }).limit(f.limit ?? 200).lean<RemitoDoc[]>();
    return rows.map((r) => ({
      id: String(r._id),
      formatted: r.formatted,
      issuedAt: r.issuedAt,
      customerId: String(r.customerId),
      customerName: r.customer.name,
      orderId: String(r.orderIds[0]),
      orderNumber: r.orderNumber,
      totalCents: r.totals.totalCents,
      paymentLabel: r.payment.label,
      state: stateOf(r),
    }));
  }

  async get(id: string) {
    const r = await this.find(id);
    const userIds = [r.userId, ...r.sends.map((x) => x.userId), r.voided?.userId].filter(Boolean);
    const users = await this.conn.model('User').find({ _id: op({ $in: userIds }) }, { name: 1 }).lean<{ _id: Types.ObjectId; name: string }[]>();
    const name = (u: Types.ObjectId | null | undefined) => (u ? (users.find((x) => x._id.equals(u))?.name ?? null) : null);
    const order = await this.orders.findById(r.orderIds[0], { source: 1, status: 1 }).lean<Pick<OrderDoc, 'source' | 'status'>>();
    const customer = await this.customers.findById(r.customerId, { email: 1, system: 1 }).lean<Pick<CustomerDoc, 'email' | 'system'>>();
    return {
      id: String(r._id),
      formatted: r.formatted,
      pointOfSale: r.pointOfSale,
      issuedAt: r.issuedAt,
      customerId: String(r.customerId),
      customer: r.customer,
      customerEmail: customer?.email ?? '',
      customerIsSystem: !!customer?.system,
      orderId: String(r.orderIds[0]),
      orderNumber: r.orderNumber,
      orderSource: order?.source ?? null,
      items: r.items.map((l) => ({ ...l, productId: String(l.productId), variantId: String(l.variantId) })),
      discountPct: r.discountPct,
      totals: r.totals,
      accountSnapshot: r.issuer.showCcBox ? r.accountSnapshot : null,
      payment: r.payment,
      delivery: r.delivery,
      issuer: { business: r.issuer.business, footer: r.issuer.footer, copies: r.issuer.copies, remitoMode: r.issuer.remitoMode },
      state: stateOf(r),
      invoiceDecision: r.invoiceDecision,
      invoiceId: r.invoiceId ? String(r.invoiceId) : null,
      sends: r.sends.map((x) => ({ channel: x.channel, to: x.to, at: x.at, status: x.status, userName: name(x.userId) })),
      voided: r.voided ? { at: r.voided.at, reason: r.voided.reason, userName: name(r.voided.userId) } : null,
      userName: name(r.userId),
      version: r.version,
    };
  }

  private async logo(fileId: string | null) {
    const f = fileId ? await this.files.readById(fileId) : null;
    return f && (f.kind === 'png' || f.kind === 'jpeg') ? f.data : null;
  }

  async pdf(id: string) {
    const r = await this.find(id);
    return { filename: `Remito-R-${r.formatted}.pdf`, data: await renderDoc(remitoDocData(r), await this.logo(r.issuer.logoFileId)) };
  }

  /** Email con el PDF adjunto, o WhatsApp por la cola de envíos (10.4): queda "en cola" hasta que Meta lo acepta. */
  async send(id: string, input: z.infer<typeof docSendSchema>, who: Who) {
    const r = await this.find(id);
    if (r.voided) throw badState('El remito está anulado.');
    let to = '';
    if (input.channel === 'email') {
      const c = await this.customers.findById(r.customerId, { email: 1 }).lean<Pick<CustomerDoc, 'email'>>();
      to = input.to ?? c?.email ?? '';
      if (!to) throw new AppError('VALIDATION_ERROR', 400, 'El cliente no tiene email. Cargá uno para enviarlo.');
      const { filename, data } = await this.pdf(id);
      await this.mail.send({
        to,
        subject: `Remito R ${r.formatted} · ${r.issuer.business.name}`,
        text: `Hola ${r.customer.name}:\n\nTe enviamos el remito R ${r.formatted} del pedido ${r.orderNumber} (${dateAR(r.issuedAt)}).\n\n${r.issuer.business.name}`,
        attachments: [{ filename, content: data, contentType: 'application/pdf' }],
      });
    }
    let providerId: string | null = null;
    if (input.channel === 'whatsapp') {
      const q = await this.wa.sendDocument(r.customerId, { text: `Hola ${r.customer.name}: te enviamos el remito R ${r.formatted} del pedido ${r.orderNumber}.`, template: 'documentSent', params: [r.customer.name, `remito R ${r.formatted}`] }, await this.pdf(id), { collection: 'remitos', id: r._id }, who.userId);
      to = q.to;
      providerId = q.messageId;
    }
    const send = { channel: input.channel, to, at: new Date(), userId: new Types.ObjectId(who.userId), status: input.channel === 'email' ? 'enviado' : 'en_cola', providerId };
    await this.remitos.updateOne({ _id: r._id }, { $push: { sends: send } });
    await this.audit.record(who, { action: 'remito.send', entity: 'remito', entityId: id, details: { number: r.formatted, channel: input.channel } });
    return this.get(id);
  }

  /** 7.9: dejar como remito (no se factura) o volver a "sin decidir". */
  async decide(id: string, input: z.infer<typeof remitoDecisionSchema>, who: Who) {
    await withTransaction(this.conn, async (session) => {
      const r = await this.find(id, session);
      if (r.voided) throw badState('El remito está anulado.');
      if (r.invoiceId) throw new AppError('ALREADY_INVOICED', 409, 'El remito ya está facturado.');
      const u = await this.remitos.updateOne({ _id: r._id, version: input.version }, { $set: { invoiceDecision: input.decision }, $inc: { version: 1 } }, { session });
      if (u.modifiedCount !== 1) throw conflict();
      await this.orders.updateMany({ _id: op({ $in: r.orderIds }) }, { $set: { invoiceDecision: input.decision }, $inc: { version: 1 } }, { session });
      await this.audit.record(who, { action: 'remito.decision', entity: 'remito', entityId: id, details: { number: r.formatted, decision: input.decision } }, session);
    });
    return this.get(id);
  }

  /**
   * Anular (admin, 6.2): repone el stock, contraasiento de la venta en la cuenta corriente y el pedido vuelve a
   * "nuevo" sin tanda (una venta de mostrador queda anulada). Los cobros no se tocan: se anulan aparte.
   * Un remito facturado no se anula: va con nota de crédito (Etapa 6).
   */
  async void(id: string, input: z.infer<typeof remitoVoidSchema>, who: Who) {
    await withTransaction(this.conn, async (session) => {
      const r = await this.find(id, session);
      if (r.voided) throw badState('El remito ya está anulado.');
      if (r.invoiceId) throw new AppError('ALREADY_INVOICED', 409, 'El remito está facturado: se corrige con una nota de crédito.');
      const u = await this.remitos.updateOne(
        { _id: r._id, version: input.version, voided: null },
        { $set: { voided: { at: new Date(), userId: new Types.ObjectId(who.userId), reason: input.reason } }, $inc: { version: 1 } },
        { session },
      );
      if (u.modifiedCount !== 1) throw conflict();
      for (const l of r.items as LineItemDoc[]) {
        await applyStock(this.conn, session, { productId: l.productId, variantId: l.variantId, qty: l.qty, reason: 'remito_voided', refType: 'remito', refId: String(r._id), note: `R ${r.formatted}`, userId: who.userId });
      }
      if (r.ledgerEntryId) {
        await postLedger(this.conn, session, {
          customerId: r.customerId,
          type: 'ajuste',
          creditCents: r.totals.totalCents,
          refType: 'remito',
          refId: r._id,
          refNumber: `R ${r.formatted}`,
          description: `Anulación del remito R ${r.formatted}: ${input.reason}`,
          reversalOf: r.ledgerEntryId,
          userId: who.userId,
        });
      }
      for (const oid of r.orderIds) {
        const o = await this.orders.findById(oid).session(session).lean<OrderDoc>();
        if (!o) continue;
        const set: Record<string, unknown> =
          o.source === 'pos'
            ? { status: 'anulado', stockCommitted: false, cancelled: { at: new Date(), userId: new Types.ObjectId(who.userId), reason: `Remito anulado: ${input.reason}` } }
            : {
                status: 'nuevo',
                stockCommitted: false,
                remitoId: null,
                creditOverride: null,
                invoiceDecision: 'pendiente',
                delivery: { runId: null, departedAt: null, deliveredAt: null, receivedBy: '', windowFrom: null, windowTo: null, onTime: null, compliance: null, lateMinutes: 0, paymentId: null },
              };
        await this.orders.updateOne(
          { _id: o._id },
          { $set: { ...set, updatedBy: new Types.ObjectId(who.userId) }, $inc: { version: 1 }, $push: { events: { at: new Date(), userId: new Types.ObjectId(who.userId), type: 'remito_voided', data: { remito: r.formatted, reason: input.reason } } } },
          { session },
        );
      }
      await this.audit.record(who, { action: 'remito.void', entity: 'remito', entityId: id, details: { number: r.formatted, order: r.orderNumber, totalCents: r.totals.totalCents, reason: input.reason } }, session);
    });
    return this.get(id);
  }

  /** Configuración → Negocio y comprobantes → "Vista previa" (7.11.1) con la configuración actual y datos de prueba. */
  async preview(kind: 'remito' | 'presupuesto') {
    const s = await this.settings.get();
    const item = (sku: string, name: string, variantName: string, qty: number, unit: number, discountPct = 0) =>
      ({ sku, name, variantName, qty, unitPriceCents: unit, discountPct, vatRate: 2100, lineNetCents: Math.round(qty * unit * (1 - discountPct / 100)) }) as LineItemDoc;
    const items = [item('GUA-NIT-100', 'Guantes de nitrilo sin polvo', 'M', 3, 980_000), item('ANE-CAR-4%', 'Carticaína 4% c/ epinefrina', '1:100.000', 2, 5_200_000, 5)];
    const net = items.reduce((a, i) => a + i.lineNetCents, 0);
    const totals = { grossCents: net, discountCents: 0, netCents: net, vatCents: Math.round(net * 0.21), totalCents: net + Math.round(net * 0.21) };
    const customer: PartySnapshot = { name: 'Cliente de prueba', code: 'C0000', cuit: '20123456786', ivaCondition: 'Responsable Inscripto', address: 'Av. Colón 1234, Mar del Plata', phone: '+54 9 223 555-0000', circulo: '' };
    const now = new Date();
    const data =
      kind === 'remito'
        ? remitoDocData({
            formatted: formatRemitoNumber(s.remito.pointOfSale, 0),
            issuedAt: now,
            issuer: issuerSnapshot(s, 'remito'),
            customer,
            orderNumber: 'P-0000',
            payment: { method: 'cuenta_corriente', label: `Cuenta corriente · ${s.credit.defaultTermDays} días`, termDays: s.credit.defaultTermDays, installments: null },
            delivery: 'Tanda de prueba',
            items,
            totals,
            discountPct: 0,
            accountSnapshot: { previousBalanceCents: 15_000_000, purchaseCents: totals.totalCents, newBalanceCents: 15_000_000 + totals.totalCents },
            voided: null,
          })
        : quoteDocData({ number: 'PR-0000', issuedAt: now, validUntil: new Date(now.getTime() + s.quotes.defaultValidityDays * 86_400_000), items, totals, discountPct: 0, notes: '' }, customer, issuerSnapshot(s, 'presupuesto'));
    data.legend = `Vista previa · ${data.legend ?? 'sin validez'}`;
    return { filename: `Vista-previa-${kind}.pdf`, data: await renderDoc(data, await this.logo(s.logoFileId)) };
  }
}

export function sendPdf(res: Response, f: { filename: string; data: Buffer }) {
  res.setHeader('Content-Type', 'application/pdf');
  res.setHeader('Content-Disposition', `inline; filename="${f.filename.replace(/[^\w.-]/g, '_')}"`);
  res.setHeader('Cache-Control', 'no-store');
  res.send(f.data);
}

@Controller('remitos')
export class RemitosController {
  constructor(private readonly service: RemitosService) {}

  // Lectura y PDF: también depósito, que despacha y arma la constancia de entrega.
  @Get()
  @RequirePermission('orders.dispatch')
  list(@Query(new Zod(remitoFilterSchema)) q: z.infer<typeof remitoFilterSchema>) {
    return this.service.list(q);
  }

  @Get(':id')
  @RequirePermission('orders.dispatch')
  get(@Param('id') id: string) {
    return this.service.get(id);
  }

  @Get(':id/pdf')
  @RequirePermission('orders.dispatch')
  async pdf(@Param('id') id: string, @Res() res: Response) {
    sendPdf(res, await this.service.pdf(id));
  }

  @Post(':id/send')
  @RequirePermission('invoices.issue')
  send(@Param('id') id: string, @Body(new Zod(docSendSchema)) body: z.infer<typeof docSendSchema>, @Auth() a: AuthContext, @Req() req: Request) {
    return this.service.send(id, body, whoOf(a, req));
  }

  @Post(':id/decision')
  @RequirePermission('invoices.issue')
  decide(@Param('id') id: string, @Body(new Zod(remitoDecisionSchema)) body: z.infer<typeof remitoDecisionSchema>, @Auth() a: AuthContext, @Req() req: Request) {
    return this.service.decide(id, body, whoOf(a, req));
  }

  @Post(':id/void')
  @RequirePermission('documents.void')
  @RequireRecentAuth()
  void(@Param('id') id: string, @Body(new Zod(remitoVoidSchema)) body: z.infer<typeof remitoVoidSchema>, @Auth() a: AuthContext, @Req() req: Request) {
    return this.service.void(id, body, whoOf(a, req));
  }
}

@Controller('settings/documents')
export class DocumentsPreviewController {
  constructor(private readonly service: RemitosService) {}

  @Post('preview')
  @RequirePermission('settings.manage')
  async preview(@Body(new Zod(docPreviewSchema)) body: z.infer<typeof docPreviewSchema>, @Res() res: Response) {
    sendPdf(res, await this.service.preview(body.kind));
  }
}
