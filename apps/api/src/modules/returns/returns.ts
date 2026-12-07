import { Body, Controller, Get, Headers, Injectable, Param, Post, Query, Req, Res } from '@nestjs/common';
import { InjectConnection, InjectModel } from '@nestjs/mongoose';
import { applyDiscount, invoiceTotals, lineNet, returnCreateSchema, returnReasonLabel, returnSettlementLabel, returnVoidSchema, type InvoiceLine, type ReturnSettlement } from '@ned/shared';
import type { Request, Response } from 'express';
import { isValidObjectId, Schema, Types, type ClientSession, type Connection, type Model } from 'mongoose';
import type { z } from 'zod';
import { Auth, RequirePermission, RequireRecentAuth, type AuthContext } from '../../common/auth-context';
import { nextNumber } from '../../common/counters';
import { op } from '../../common/db';
import { AppError, notFound } from '../../common/errors';
import { withTransaction } from '../../common/transaction';
import { Zod } from '../../common/validation';
import { AuditService } from '../audit/audit.service';
import type { RemitoDoc } from '../billing/models';
import { dateAR, renderDoc, type DocData } from '../billing/pdf';
import { idempotent, postLedger } from '../customers/ledger';
import type { CustomerDoc } from '../customers/models';
import { FilesService } from '../files/files.service';
import { applyStock } from '../inventory/stock';
import type { InvoiceDoc } from '../invoicing/models';
import { InvoicesService } from '../invoicing/invoices';
import { whoOf, type Who } from '../orders/lines';
import type { LineItemDoc, OrderDoc } from '../orders/models';
import { OrdersService } from '../orders/orders';

// 6.13 y 5.19.c: devoluciones de clientes. Todo en una transacción; la nota de crédito se encola después del commit.

export interface ReturnItemDoc {
  productId: Types.ObjectId;
  variantId: Types.ObjectId;
  sku: string;
  name: string;
  variantName: string;
  qty: number;
  unitPriceCents: number;
  discountPct: number;
  vatRate: number;
  /** Neto del renglón con el descuento del renglón y el general del remito. */
  netCents: number;
  restock: boolean;
}
export interface ReturnDoc {
  _id: Types.ObjectId;
  number: string;
  customerId: Types.ObjectId;
  orderId: Types.ObjectId | null;
  remitoId: Types.ObjectId;
  remitoNumber: string;
  invoiceId: Types.ObjectId | null;
  items: ReturnItemDoc[];
  reason: string;
  notes: string;
  settlement: ReturnSettlement;
  totals: { netCents: number; vatCents: number; totalCents: number };
  creditNoteId: Types.ObjectId | null;
  creditNoteStatus: string | null;
  ledgerEntryId: Types.ObjectId | null;
  paymentId: Types.ObjectId | null;
  exchangeOrderId: Types.ObjectId | null;
  status: 'confirmada' | 'anulada';
  voided: { at: Date; userId: Types.ObjectId; reason: string } | null;
  userId: Types.ObjectId;
  at: Date;
}

export const returnSchema = new Schema<ReturnDoc>(
  {
    number: { type: String, required: true, unique: true },
    customerId: { type: Schema.Types.ObjectId, required: true },
    orderId: { type: Schema.Types.ObjectId, default: null },
    remitoId: { type: Schema.Types.ObjectId, required: true },
    remitoNumber: { type: String, required: true },
    invoiceId: { type: Schema.Types.ObjectId, default: null },
    items: { type: Schema.Types.Mixed, required: true },
    reason: { type: String, required: true },
    notes: { type: String, default: '' },
    settlement: { type: String, required: true },
    totals: { type: Schema.Types.Mixed, required: true },
    creditNoteId: { type: Schema.Types.ObjectId, default: null },
    creditNoteStatus: { type: String, default: null },
    ledgerEntryId: { type: Schema.Types.ObjectId, default: null },
    paymentId: { type: Schema.Types.ObjectId, default: null },
    exchangeOrderId: { type: Schema.Types.ObjectId, default: null },
    status: { type: String, enum: ['confirmada', 'anulada'], default: 'confirmada' },
    voided: { type: Schema.Types.Mixed, default: null },
    userId: { type: Schema.Types.ObjectId, required: true },
    at: { type: Date, required: true },
  },
  { versionKey: false, collection: 'returns' },
);
returnSchema.index({ remitoId: 1, status: 1 });
returnSchema.index({ customerId: 1, at: -1 });
export const RETURN_MODELS = { Return: returnSchema } as const;

type Input = z.infer<typeof returnCreateSchema>;
const badState = (m: string) => new AppError('INVALID_STATE_TRANSITION', 409, m);

@Injectable()
export class ReturnsService {
  constructor(
    @InjectModel('Return') private readonly returns: Model<ReturnDoc>,
    @InjectModel('Remito') private readonly remitos: Model<RemitoDoc>,
    @InjectModel('Invoice') private readonly invoices: Model<InvoiceDoc>,
    @InjectModel('Customer') private readonly customers: Model<CustomerDoc>,
    @InjectConnection() private readonly conn: Connection,
    private readonly invoicing: InvoicesService,
    private readonly orders: OrdersService,
    private readonly files: FilesService,
    private readonly audit: AuditService,
  ) {}

  /** Lo vendido en el remito menos lo ya devuelto (devoluciones no anuladas), por variante. */
  private async returned(remitoId: Types.ObjectId, session?: ClientSession) {
    const rows = await this.returns.find({ remitoId, status: 'confirmada' }, { items: 1 }).session(session ?? null).lean();
    const m = new Map<string, number>();
    for (const r of rows) for (const i of r.items) m.set(String(i.variantId), (m.get(String(i.variantId)) ?? 0) + i.qty);
    return m;
  }

  /** Factura vigente que incluye el remito (si la hay). */
  private async invoiceOf(r: RemitoDoc, session?: ClientSession) {
    if (!r.invoiceId) return null;
    const i = await this.invoices.findById(r.invoiceId).session(session ?? null).lean<InvoiceDoc>();
    return i && !i.voided && !i.voidedBy ? i : null;
  }

  private async remito(id: string, session?: ClientSession) {
    const r = isValidObjectId(id) ? await this.remitos.findById(id).session(session ?? null).lean<RemitoDoc>() : null;
    if (!r) throw notFound('No existe ese remito');
    if (r.voided) throw badState('El remito está anulado: no hay nada para devolver.');
    return r;
  }

  /** Para el formulario: renglones con lo disponible y las formas de compensar permitidas. */
  async source(remitoId: string) {
    const r = await this.remito(remitoId);
    const [done, inv, c] = await Promise.all([this.returned(r._id), this.invoiceOf(r), this.customers.findById(r.customerId, { system: 1, name: 1 }).lean<CustomerDoc>()]);
    const settlements: ReturnSettlement[] = inv ? ['nota_credito', ...(c?.system ? [] : ['cambio' as const])] : [...(c?.system ? [] : (['credito_cc', 'cambio'] as const)), 'efectivo'];
    return {
      remito: { id: String(r._id), number: r.formatted, orderNumber: r.orderNumber, issuedAt: r.issuedAt, discountPct: r.discountPct },
      customer: { id: String(r.customerId), name: c?.name ?? r.customer.name, system: !!c?.system },
      invoice: inv ? { id: String(inv._id), label: `${inv.type === 'factura' ? 'Factura' : 'NC'} ${inv.letter} ${inv.formatted}`, status: inv.arca.status, discountPct: inv.discountPct } : null,
      settlements,
      lines: this.merged(r).map((l) => {
        const returned = done.get(String(l.variantId)) ?? 0;
        return { variantId: String(l.variantId), productId: String(l.productId), sku: l.sku, name: l.name, variantName: l.variantName, sold: l.qty, returned, available: Math.max(0, l.qty - returned), unitPriceCents: l.unitPriceCents, discountPct: l.discountPct, vatRate: l.vatRate };
      }),
    };
  }

  /** Renglones del remito agrupados por variante (por si una variante aparece dos veces). */
  private merged(r: RemitoDoc): LineItemDoc[] {
    const m = new Map<string, LineItemDoc>();
    for (const l of r.items as LineItemDoc[]) {
      const k = String(l.variantId);
      const cur = m.get(k);
      m.set(k, cur ? { ...cur, qty: cur.qty + l.qty } : { ...l });
    }
    return [...m.values()];
  }

  /** Arma los renglones y totales. Mismo cálculo que el remito y la factura: redondeo por renglón. */
  private build(r: RemitoDoc, input: Input, done: Map<string, number>, invoiceDiscountPct: number) {
    const lines = this.merged(r);
    const items: ReturnItemDoc[] = input.items.map((it) => {
      const l = lines.find((x) => String(x.variantId) === it.variantId);
      if (!l) throw new AppError('VALIDATION_ERROR', 400, 'Ese producto no está en el remito.');
      const available = l.qty - (done.get(it.variantId) ?? 0);
      if (it.qty > available) throw new AppError('VALIDATION_ERROR', 409, `De ${l.name} ${l.variantName} quedan ${Math.max(0, available)} para devolver.`, { sku: l.sku, available });
      return { productId: l.productId, variantId: l.variantId, sku: l.sku, name: l.name, variantName: l.variantName, qty: it.qty, unitPriceCents: l.unitPriceCents, discountPct: l.discountPct, vatRate: l.vatRate, netCents: applyDiscount(lineNet(l.unitPriceCents, it.qty, l.discountPct), r.discountPct), restock: it.restock };
    });
    const invLines: InvoiceLine[] = items.map((i) => ({ description: `${i.name} — ${i.variantName} (devolución)`, sku: i.sku, qty: i.qty, unitPriceCents: i.unitPriceCents, netCents: i.netCents, vatRate: i.vatRate, kind: 'item' }));
    const t = invoiceTotals(invLines, invoiceDiscountPct);
    return { items, invLines, totals: { netCents: t.netCents, vatCents: t.vatCents, totalCents: t.totalCents } };
  }

  async create(input: Input, key: string | undefined, who: Who) {
    if (input.preview) {
      const r = await this.remito(input.remitoId);
      const inv = await this.invoiceOf(r);
      const { items, totals } = this.build(r, input, await this.returned(r._id), inv?.discountPct ?? 0);
      this.checkSettlement(input.settlement, !!inv, (await this.customers.findById(r.customerId, { system: 1 }).lean<CustomerDoc>())?.system ?? false);
      return { preview: true, items: items.map((i) => ({ ...i, productId: String(i.productId), variantId: String(i.variantId) })), totals };
    }
    const res = await idempotent(this.conn, who.userId, key, (session) => this.createInTx(session, input, who));
    if (res.creditNote) await this.invoicing.enqueue(res.creditNote.id, res.creditNote.status);
    return this.get(res.id);
  }

  private checkSettlement(s: ReturnSettlement, invoiced: boolean, system: boolean) {
    if (invoiced && !['nota_credito', 'cambio'].includes(s)) throw new AppError('VALIDATION_ERROR', 400, 'El remito está facturado: se compensa con nota de crédito (o cambio con nota de crédito).');
    if (!invoiced && s === 'nota_credito') throw new AppError('VALIDATION_ERROR', 400, 'El remito no está facturado: elegí crédito en cuenta corriente, efectivo o cambio.');
    if (system && ['credito_cc', 'cambio'].includes(s)) throw new AppError('VALIDATION_ERROR', 400, 'Consumidor final no tiene cuenta corriente: se devuelve en efectivo.');
  }

  private async createInTx(session: ClientSession, input: Input, who: Who) {
    const r = await this.remito(input.remitoId, session);
    // Escribe en el remito para serializar devoluciones simultáneas del mismo remito (conflicto de escritura → reintento).
    await this.conn.collection('remitos').updateOne({ _id: r._id }, { $inc: { returnsSeq: 1 } }, { session });
    const inv = await this.invoiceOf(r, session);
    const c = await this.customers.findById(r.customerId, { system: 1, name: 1 }).session(session).lean<CustomerDoc>();
    if (!c) throw notFound('No existe el cliente');
    this.checkSettlement(input.settlement, !!inv, c.system);
    const { items, invLines, totals } = this.build(r, input, await this.returned(r._id, session), inv?.discountPct ?? 0);
    const _id = new Types.ObjectId();
    const number = `D-${String(await nextNumber(this.conn, 'return', session)).padStart(4, '0')}`;
    const ref = `devolución ${number} (R ${r.formatted})`;

    // 1. Stock: solo lo que vuelve a la venta. Lo vencido o fallado queda registrado sin volver.
    for (const i of items.filter((x) => x.restock)) {
      await applyStock(this.conn, session, { productId: i.productId, variantId: i.variantId, qty: i.qty, reason: 'return', refType: 'return', refId: String(_id), note: number, userId: who.userId });
    }

    // 2. Compensación.
    let creditNote: { id: string; status: string } | null = null;
    let ledgerEntryId: Types.ObjectId | null = null;
    let paymentId: Types.ObjectId | null = null;
    let exchangeOrderId: Types.ObjectId | null = null;
    if (inv) {
      creditNote = await this.invoicing.creditNoteForReturnInTx(session, inv._id, invLines, _id, who);
    } else if (input.settlement === 'credito_cc' || input.settlement === 'cambio') {
      const { entry } = await postLedger(this.conn, session, { customerId: c._id, type: 'ajuste', creditCents: totals.totalCents, refType: 'return', refId: _id, refNumber: number, description: `Crédito por ${ref}`, userId: who.userId });
      ledgerEntryId = entry._id;
    } else if (input.settlement === 'efectivo') {
      // Egreso de la caja del día (se resta en la caja). Lo cobrado y lo devuelto se compensan: no toca el libro.
      paymentId = new Types.ObjectId();
      const o = r.orderIds[0] ? await this.conn.model('Order').findById(r.orderIds[0], { source: 1 }).session(session).lean<OrderDoc>() : null;
      await this.conn.model('Payment').create(
        [{ _id: paymentId, number: `RE-${String(await nextNumber(this.conn, 'refund', session)).padStart(5, '0')}`, customerId: c._id, at: new Date(), amountCents: totals.totalCents, kind: 'reintegro', method: 'efectivo', reference: `Reintegro por ${ref}`, origin: o?.source === 'pos' ? 'local' : 'pedidos', cashRegister: true, userId: new Types.ObjectId(who.userId), ledgerEntryId: null }],
        { session },
      );
    }
    if (input.settlement === 'cambio') {
      const o = await this.orders.createInTx(session, { customerId: String(c._id), items: input.exchangeItems!, payment: { method: 'cuenta_corriente' }, deliveryNote: `Cambio por ${ref}` }, who);
      exchangeOrderId = o._id;
    }

    await this.returns.create(
      [
        {
          _id,
          number,
          customerId: c._id,
          orderId: r.orderIds[0] ?? null,
          remitoId: r._id,
          remitoNumber: r.formatted,
          invoiceId: inv?._id ?? null,
          items,
          reason: input.reason,
          notes: input.notes ?? '',
          settlement: input.settlement,
          totals,
          creditNoteId: creditNote ? new Types.ObjectId(creditNote.id) : null,
          creditNoteStatus: creditNote?.status ?? null,
          ledgerEntryId,
          paymentId,
          exchangeOrderId,
          userId: new Types.ObjectId(who.userId),
          at: new Date(),
        },
      ],
      { session },
    );
    // 3. Auditoría.
    await this.audit.record(who, { action: 'return.create', entity: 'return', entityId: String(_id), after: { number, remito: r.formatted, customer: c.name, settlement: input.settlement, totalCents: totals.totalCents, units: items.reduce((a, i) => a + i.qty, 0), restocked: items.filter((i) => i.restock).reduce((a, i) => a + i.qty, 0) } }, session);
    return { id: String(_id), creditNote };
  }

  /** Anular con motivo: revierte stock, crédito o reintegro. Con nota de crédito no se anula (ya es un comprobante fiscal). */
  async void(id: string, input: z.infer<typeof returnVoidSchema>, who: Who) {
    await withTransaction(this.conn, async (session) => {
      const d = isValidObjectId(id) ? await this.returns.findById(id).session(session).lean() : null;
      if (!d) throw notFound('No existe esa devolución');
      if (d.status === 'anulada') throw badState('La devolución ya está anulada.');
      if (d.creditNoteId) throw badState('Tiene nota de crédito: no se anula. Si hace falta, se corrige con una nota de débito.');
      const u = await this.returns.updateOne({ _id: d._id, status: 'confirmada' }, { $set: { status: 'anulada', voided: { at: new Date(), userId: new Types.ObjectId(who.userId), reason: input.reason } } }, { session });
      if (u.modifiedCount !== 1) throw badState('La devolución ya está anulada.');
      for (const i of d.items.filter((x) => x.restock)) {
        await applyStock(this.conn, session, { productId: i.productId, variantId: i.variantId, qty: -i.qty, reason: 'return_voided', refType: 'return', refId: String(d._id), note: `${d.number} anulada`, userId: who.userId });
      }
      if (d.ledgerEntryId) {
        await postLedger(this.conn, session, { customerId: d.customerId, type: 'ajuste', debitCents: d.totals.totalCents, refType: 'return', refId: d._id, refNumber: d.number, description: `Anulación de la devolución ${d.number}: ${input.reason}`, reversalOf: d.ledgerEntryId, userId: who.userId });
      }
      if (d.paymentId) await this.conn.model('Payment').updateOne({ _id: d.paymentId }, { $set: { voided: { at: new Date(), userId: new Types.ObjectId(who.userId), reason: `Devolución ${d.number} anulada` } } }, { session });
      await this.audit.record(who, { action: 'return.void', entity: 'return', entityId: id, details: { number: d.number, reason: input.reason } }, session);
    });
    return this.get(id);
  }

  // ---------- lectura ----------

  private async views(rows: ReturnDoc[]) {
    const [cs, ns, os, us] = await Promise.all([
      this.customers.find({ _id: op({ $in: rows.map((r) => r.customerId) }) }, { name: 1 }).lean<CustomerDoc[]>(),
      this.invoices.find({ _id: op({ $in: rows.map((r) => r.creditNoteId).filter(Boolean) }) }, { letter: 1, formatted: 1, arca: 1 }).lean<InvoiceDoc[]>(),
      this.conn.model('Order').find({ _id: op({ $in: rows.map((r) => r.exchangeOrderId).filter(Boolean) }) }, { number: 1 }).lean<{ _id: Types.ObjectId; number: string }[]>(),
      this.conn.model('User').find({ _id: op({ $in: rows.map((r) => r.userId) }) }, { name: 1 }).lean<{ _id: Types.ObjectId; name: string }[]>(),
    ]);
    return rows.map((r) => {
      const nc = r.creditNoteId ? ns.find((x) => x._id.equals(r.creditNoteId!)) : undefined;
      const ex = r.exchangeOrderId ? os.find((x) => x._id.equals(r.exchangeOrderId!)) : undefined;
      return {
        id: String(r._id),
        number: r.number,
        at: r.at,
        customer: { id: String(r.customerId), name: cs.find((c) => c._id.equals(r.customerId))?.name ?? '—' },
        remitoId: String(r.remitoId),
        remitoNumber: r.remitoNumber,
        invoiceId: r.invoiceId ? String(r.invoiceId) : null,
        items: r.items.map((i) => ({ sku: i.sku, name: i.name, variantName: i.variantName, qty: i.qty, unitPriceCents: i.unitPriceCents, netCents: i.netCents, restock: i.restock })),
        reason: r.reason,
        reasonLabel: returnReasonLabel(r.reason),
        notes: r.notes,
        settlement: r.settlement,
        settlementLabel: returnSettlementLabel(r.settlement),
        totals: r.totals,
        creditNote: nc ? { id: String(nc._id), label: `NC ${nc.letter} ${nc.formatted}`, status: nc.arca.status } : null,
        exchangeOrder: ex ? { id: String(ex._id), number: ex.number } : null,
        status: r.status,
        voided: r.voided,
        userName: us.find((u) => u._id.equals(r.userId))?.name ?? null,
      };
    });
  }

  async list(f: { customerId?: string; remitoId?: string }) {
    const q: Record<string, unknown> = {};
    if (f.customerId && isValidObjectId(f.customerId)) q.customerId = new Types.ObjectId(f.customerId);
    if (f.remitoId && isValidObjectId(f.remitoId)) q.remitoId = new Types.ObjectId(f.remitoId);
    return this.views(await this.returns.find(q).sort({ at: -1 }).limit(200).lean());
  }

  async get(id: string) {
    const r = isValidObjectId(id) ? await this.returns.findById(id).lean() : null;
    if (!r) throw notFound('No existe esa devolución');
    return (await this.views([r]))[0]!;
  }

  async pdf(id: string) {
    const v = await this.get(id);
    const r = await this.remitos.findById(v.remitoId).lean<RemitoDoc>();
    if (!r) throw notFound('No existe el remito');
    const d: DocData = {
      title: 'DEVOLUCIÓN',
      letter: null,
      code: null,
      legend: v.status === 'anulada' ? 'Anulada · Documento no válido como factura' : 'Documento no válido como factura',
      number: v.number,
      date: dateAR(v.at),
      issuer: r.issuer.business,
      party: { label: 'Cliente', name: r.customer.name, lines: [r.customer.cuit && `CUIT/DNI ${r.customer.cuit}`, r.customer.ivaCondition].filter(Boolean) as string[] },
      meta: [
        ['Remito', `R ${v.remitoNumber}`],
        ['Motivo', v.reasonLabel],
        ['Compensación', v.creditNote ? `${v.settlementLabel} · ${v.creditNote.label}` : v.settlementLabel],
      ],
      items: v.items.map((i) => ({ code: i.sku, desc: `${i.name} — ${i.variantName}${i.restock ? '' : ' (no vuelve al stock)'}`, qty: i.qty, unitCents: i.unitPriceCents, amountCents: i.netCents })),
      totals: [
        ['Neto', v.totals.netCents],
        ['IVA', v.totals.vatCents],
        ['Total', v.totals.totalCents, true],
      ],
      cc: null,
      notes: [v.notes].filter(Boolean),
      signatures: true,
      copies: [null],
      footer: '',
    };
    const logo = r.issuer.logoFileId ? ((await this.files.readById(r.issuer.logoFileId))?.data ?? null) : null;
    return { filename: `Devolucion-${v.number}.pdf`, data: await renderDoc(d, logo) };
  }
}

@Controller('returns')
export class ReturnsController {
  constructor(private readonly service: ReturnsService) {}

  @Get()
  @RequirePermission('returns.create')
  list(@Query('customerId') customerId?: string, @Query('remitoId') remitoId?: string) {
    return this.service.list({ customerId, remitoId });
  }

  @Get('source/:remitoId')
  @RequirePermission('returns.create')
  source(@Param('remitoId') id: string) {
    return this.service.source(id);
  }

  @Get(':id')
  @RequirePermission('returns.create')
  get(@Param('id') id: string) {
    return this.service.get(id);
  }

  @Get(':id/pdf')
  @RequirePermission('returns.create')
  async pdf(@Param('id') id: string, @Res() res: Response) {
    const { filename, data } = await this.service.pdf(id);
    res.type('application/pdf').setHeader('Content-Disposition', `attachment; filename="${filename}"`).send(data);
  }

  @Post()
  @RequirePermission('returns.create')
  create(@Body(new Zod(returnCreateSchema)) body: z.infer<typeof returnCreateSchema>, @Headers('idempotency-key') key: string | undefined, @Auth() a: AuthContext, @Req() req: Request) {
    return this.service.create(body, key, whoOf(a, req));
  }

  @Post(':id/void')
  @RequirePermission('returns.create')
  @RequireRecentAuth()
  void(@Param('id') id: string, @Body(new Zod(returnVoidSchema)) body: z.infer<typeof returnVoidSchema>, @Auth() a: AuthContext, @Req() req: Request) {
    return this.service.void(id, body, whoOf(a, req));
  }
}
