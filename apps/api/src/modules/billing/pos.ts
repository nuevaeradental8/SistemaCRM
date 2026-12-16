import { Body, Controller, Delete, Get, Headers, Injectable, Param, Post, Put, Query, Req } from '@nestjs/common';
import { InjectConnection, InjectModel } from '@nestjs/mongoose';
import { cashRegisterFilterSchema, formatARS, posCheckoutSchema, posDraftSchema, POS_TO_PAYMENT, type PosCheckoutInput, type PosDraftInput } from '@ned/shared';
import type { Request } from 'express';
import { isValidObjectId, Types, type Connection, type Model } from 'mongoose';
import type { z } from 'zod';
import { Auth, RequirePermission, type AuthContext } from '../../common/auth-context';
import { nextNumber } from '../../common/counters';
import { op } from '../../common/db';
import { AppError, forbidden, notFound } from '../../common/errors';
import { withTransaction } from '../../common/transaction';
import { Zod } from '../../common/validation';
import { AuditService } from '../audit/audit.service';
import { creditExceeded, idempotent, postLedger } from '../customers/ledger';
import type { CustomerDoc, PaymentDoc } from '../customers/models';
import type { ProductDoc } from '../inventory/models';
import { applyStock, assertStock } from '../inventory/stock';
import { buildLines, endOfDayAR, todayAR, whoOf, type Who } from '../orders/lines';
import type { OrderDoc } from '../orders/models';
import { SettingsService } from '../settings/settings.service';
import type { PosDraftDoc } from './models';
import { issueRemito } from './remitos';
import { InvoicesService } from '../invoicing/invoices';

const EMPTY: PosDraftInput = { customerId: null, items: [], discountPct: 0, posMethod: 'efectivo', buyerName: '', buyerDocument: '', docChoice: 'remito' };

/** Mostrador (6.5, 7.5): venta en curso, ventas en pausa, cobro y caja del día. */
@Injectable()
export class PosService {
  constructor(
    @InjectModel('PosDraft') private readonly drafts: Model<PosDraftDoc>,
    @InjectModel('Order') private readonly orders: Model<OrderDoc>,
    @InjectModel('Customer') private readonly customers: Model<CustomerDoc>,
    @InjectModel('Payment') private readonly payments: Model<PaymentDoc>,
    @InjectConnection() private readonly conn: Connection,
    private readonly settings: SettingsService,
    private readonly audit: AuditService,
    private readonly invoices: InvoicesService,
  ) {}

  // ---------- venta en curso y en pausa (5.18) ----------

  /** Renglones con los datos para mostrar (nombre, variante, lista, stock y código), leídos al momento. */
  private async view(d: PosDraftDoc | null) {
    if (!d) return { ...EMPTY, id: null, items: [], updatedAt: null };
    const products = await (this.conn.model('Product') as Model<ProductDoc>)
      .find({ _id: op({ $in: d.items.map((i) => new Types.ObjectId(i.productId)) }) }, { sku: 1, name: 1, priceCents: 1, vatRate: 1, lastCostCents: 1, variants: 1, photo: 1 })
      .lean<ProductDoc[]>();
    const items = d.items.flatMap((i) => {
      const p = products.find((x) => String(x._id) === i.productId);
      const v = p?.variants.find((x) => String(x._id) === i.variantId);
      if (!p || !v) return [];
      return [
        {
          productId: i.productId,
          variantId: i.variantId,
          qty: i.qty,
          unitPriceCents: i.unitPriceCents ?? p.priceCents,
          discountPct: i.discountPct ?? 0,
          sku: p.sku,
          name: p.name,
          variantName: v.name,
          listPriceCents: p.priceCents,
          costCents: p.lastCostCents ?? null,
          vatRate: p.vatRate,
          stock: v.stock,
          barcode: v.barcode ?? '',
        },
      ];
    });
    return {
      id: String(d._id),
      customerId: d.customerId ? String(d.customerId) : null,
      items,
      discountPct: d.discountPct,
      posMethod: d.posMethod,
      buyerName: d.buyerName,
      buyerDocument: d.buyerDocument,
      docChoice: d.docChoice ?? 'remito',
      updatedAt: d.updatedAt,
    };
  }

  async draft(who: Who) {
    const [d, cf] = await Promise.all([this.drafts.findOne({ userId: new Types.ObjectId(who.userId), paused: false }).lean<PosDraftDoc>(), this.customers.findOne({ code: 'CF', system: true }, { _id: 1 }).lean<CustomerDoc>()]);
    return { ...(await this.view(d)), consumidorFinalId: cf ? String(cf._id) : null };
  }

  /** Se guarda sola con cada cambio (debounce de 500 ms en la pantalla). Sobrevive a recargas y al bloqueo de pantalla. */
  async saveDraft(input: PosDraftInput, who: Who) {
    const d = await this.drafts
      .findOneAndUpdate(
        { userId: new Types.ObjectId(who.userId), paused: false },
        { $set: { ...input, customerId: input.customerId ? new Types.ObjectId(input.customerId) : null } },
        { upsert: true, returnDocument: 'after' },
      )
      .lean<PosDraftDoc>();
    return { id: String(d!._id), updatedAt: d!.updatedAt };
  }

  async paused() {
    const rows = await this.drafts.find({ paused: true }).sort({ pausedAt: 1 }).lean<PosDraftDoc[]>();
    const [cs, us] = await Promise.all([
      this.customers.find({ _id: op({ $in: rows.map((r) => r.customerId).filter(Boolean) }) }, { name: 1 }).lean<CustomerDoc[]>(),
      this.conn.model('User').find({ _id: op({ $in: rows.map((r) => r.userId) }) }, { name: 1 }).lean<{ _id: Types.ObjectId; name: string }[]>(),
    ]);
    return Promise.all(
      rows.map(async (r) => {
        const v = await this.view(r);
        const net = v.items.reduce((a, i) => a + Math.round(i.qty * i.unitPriceCents * (1 - i.discountPct / 100)), 0);
        return {
          id: String(r._id),
          customerName: r.customerId ? (cs.find((c) => c._id.equals(r.customerId!))?.name ?? null) : null,
          units: v.items.reduce((a, i) => a + i.qty, 0),
          approxNetCents: Math.round(net * (1 - r.discountPct / 100)),
          pausedAt: r.pausedAt,
          pausedBy: us.find((u) => u._id.equals(r.userId))?.name ?? null,
        };
      }),
    );
  }

  /** Pausa la venta en curso del usuario para atender a otro cliente (7.5). */
  async pause(who: Who) {
    const r = await this.drafts.updateOne({ userId: new Types.ObjectId(who.userId), paused: false, 'items.0': op({ $exists: true }) }, { $set: { paused: true, pausedAt: new Date() } });
    if (r.modifiedCount !== 1) throw new AppError('VALIDATION_ERROR', 400, 'No hay una venta en curso para pausar.');
    return this.draft(who);
  }

  /** Retoma una venta en pausa (de cualquier usuario del puesto). Si había una venta en curso con productos, queda en pausa. */
  async resume(id: string, who: Who) {
    if (!isValidObjectId(id)) throw notFound('No existe esa venta en pausa');
    await withTransaction(this.conn, async (session) => {
      const target = await this.drafts.findOne({ _id: id, paused: true }).session(session).lean<PosDraftDoc>();
      if (!target) throw notFound('Esa venta ya no está en pausa');
      const userId = new Types.ObjectId(who.userId);
      const current = await this.drafts.findOne({ userId, paused: false }).session(session).lean<PosDraftDoc>();
      if (current?.items.length) await this.drafts.updateOne({ _id: current._id }, { $set: { paused: true, pausedAt: new Date() } }, { session });
      else if (current) await this.drafts.deleteOne({ _id: current._id }, { session });
      await this.drafts.updateOne({ _id: target._id }, { $set: { userId, paused: false, pausedAt: null } }, { session });
    });
    return this.draft(who);
  }

  async discard(id: string) {
    if (!isValidObjectId(id)) throw notFound('No existe esa venta en pausa');
    const r = await this.drafts.deleteOne({ _id: id, paused: true });
    if (r.deletedCount !== 1) throw notFound('Esa venta ya no está en pausa');
  }

  // ---------- 6.5 cobrar [CRÍTICO] ----------

  async checkout(input: PosCheckoutInput, key: string | undefined, who: Who) {
    const r = await this.checkoutTx(input, key, who);
    if (r.invoiceId) await this.invoices.enqueue(r.invoiceId, r.invoiceStatus!);
    return r;
  }

  private checkoutTx(input: PosCheckoutInput, key: string | undefined, who: Who) {
    return idempotent(this.conn, who.userId, key, async (session) => {
      const s = await this.settings.get();
      const c = await this.customers.findById(input.customerId).session(session).lean<CustomerDoc>();
      if (!c) throw notFound('No existe ese cliente');
      if (!c.active) throw new AppError('VALIDATION_ERROR', 400, `${c.name} está inactivo.`);
      const method = s.sales.paymentMethods.find((m) => m.key === input.posMethod);
      if (!method?.active || !(method.channels as string[]).includes('mostrador')) throw new AppError('VALIDATION_ERROR', 400, 'Ese medio de pago no está habilitado para el mostrador.');
      const onAccount = input.posMethod === 'cuenta_corriente';
      if (c.system && onAccount) throw new AppError('VALIDATION_ERROR', 400, 'Consumidor final no tiene cuenta corriente. Elegí otro medio de pago o un cliente registrado.');

      const { items, totals } = await buildLines(this.conn, session, input.items, { discountPct: input.discountPct, settings: s, who });
      // 5.7: consumidor final identificado sobre el umbral de ARCA.
      const threshold = s.arca.cfIdentificationThresholdCents;
      if (c.system && threshold !== null && totals.totalCents > threshold && (!input.buyerName || !input.buyerDocument)) {
        throw new AppError('VALIDATION_ERROR', 400, `Las ventas a consumidor final de más de ${formatARS(threshold)} llevan nombre y DNI del comprador.`, { field: 'buyer' });
      }
      if (input.posMethod === 'efectivo' && input.cashReceivedCents !== null && input.cashReceivedCents < totals.totalCents) {
        throw new AppError('VALIDATION_ERROR', 400, 'El monto con el que paga es menor al total.');
      }

      // Tope (6.5.6): en cuenta corriente se controla; superarlo pide credit.override con la política "autorizar".
      let limit: 'check' | 'skip' = 'skip';
      if (onAccount) {
        limit = 'check';
        const fresh = await this.customers.findById(c._id, { balanceCents: 1, creditLimitCents: 1 }).session(session).lean<CustomerDoc>();
        const x = { balance: fresh!.balanceCents, total: totals.totalCents, limit: fresh!.creditLimitCents };
        if (x.balance + x.total > x.limit) {
          if (s.credit.overLimitPolicy === 'bloquear' || !input.override) throw creditExceeded(x);
          if (!who.permissions.includes('credit.override')) throw forbidden('Supera el tope: lo tiene que autorizar alguien con permiso para autorizar topes.');
          limit = 'skip';
          await this.audit.record(who, { action: 'credit.override', entity: 'customer', entityId: String(c._id), details: { ref: 'mostrador', customer: c.name, ...x, excess: x.balance + x.total - x.limit } }, session);
        }
      }

      // 6.5.2: stock todo o nada.
      const orderId = new Types.ObjectId();
      const number = `P-${String(await nextNumber(this.conn, 'order', session)).padStart(4, '0')}`;
      await assertStock(this.conn, session, items);
      for (const l of items) {
        await applyStock(this.conn, session, { productId: l.productId, variantId: l.variantId, qty: -l.qty, reason: 'pos_sale', refType: 'order', refId: String(orderId), note: number, userId: who.userId });
      }
      const order = {
        _id: orderId,
        number,
        customerId: c._id,
        items,
        totals,
        discountPct: input.discountPct,
        payment: { method: onAccount ? 'cuenta_corriente' : 'contado', installments: null, posMethod: input.posMethod },
        buyerName: c.system ? input.buyerName : '',
        buyerDocument: c.system ? input.buyerDocument : '',
      };
      // 6.5.4: el remito siempre.
      const remito = await issueRemito(this.conn, session, { order, customer: c, settings: s, delivery: 'Retira en el local', who, limit });
      // 6.5.5: remito + factura A/B (el CAE se pide después del commit).
      const docChoice = input.docChoice ?? 'remito';
      const invoice =
        docChoice === 'remito'
          ? null
          : await this.invoices.fromRemitosInTx(
              session,
              { customerId: String(c._id), remitoIds: [String(remito.remitoId)], letter: docChoice === 'remito_factura_a' ? 'A' : 'B', discountPct: 0, payment: { method: onAccount ? 'cuenta_corriente' : 'cobrado' } },
              who,
            );
      const now = new Date();
      // 6.5.6: pago inmediato → cobro que entra a la caja con origen "local" (y su asiento si el cliente tiene libro).
      let paymentNumber: string | null = null;
      if (!onAccount) {
        const paymentId = new Types.ObjectId();
        paymentNumber = `RC-${String(await nextNumber(this.conn, 'receipt', session)).padStart(5, '0')}`;
        const entry = c.system
          ? null
          : await postLedger(this.conn, session, {
              customerId: c._id,
              type: 'cobro',
              creditCents: totals.totalCents,
              refType: 'payment',
              refId: paymentId,
              refNumber: paymentNumber,
              description: `Cobro ${paymentNumber} · ${method.label} · mostrador ${number}`,
              userId: who.userId,
            });
        await this.payments.create(
          [
            {
              _id: paymentId,
              number: paymentNumber,
              customerId: c._id,
              at: now,
              amountCents: totals.totalCents,
              kind: 'cobro',
              method: POS_TO_PAYMENT[input.posMethod as keyof typeof POS_TO_PAYMENT],
              reference: `Mostrador ${number} · R ${remito.formatted}`,
              allocations: [{ orderId, remitoId: remito.remitoId, amountCents: totals.totalCents }],
              origin: 'local',
              cashRegister: true,
              userId: new Types.ObjectId(who.userId),
              ledgerEntryId: entry?.entry._id ?? null,
            },
          ],
          { session },
        );
      }
      await this.orders.create(
        [
          {
            ...order,
            source: 'pos',
            status: 'entregado',
            stockCommitted: true,
            remitoId: remito.remitoId,
            sellerUserId: new Types.ObjectId(who.userId),
            delivery: { deliveredAt: now },
            events: [{ at: now, userId: new Types.ObjectId(who.userId), type: 'pos_sale', data: { remito: remito.formatted, posMethod: input.posMethod } }],
            createdBy: who.userId,
            updatedBy: who.userId,
          },
        ],
        { session },
      );
      // 6.5.7: la venta en curso se borra.
      await this.drafts.deleteOne({ userId: new Types.ObjectId(who.userId), paused: false }, { session });
      await this.audit.record(who, { action: 'pos.sale', entity: 'order', entityId: String(orderId), after: { number, remito: remito.formatted, customer: c.name, totalCents: totals.totalCents, posMethod: input.posMethod } }, session);
      return {
        orderId: String(orderId),
        orderNumber: number,
        remitoId: String(remito.remitoId),
        remitoNumber: remito.formatted,
        paymentNumber,
        totalCents: totals.totalCents,
        posMethod: input.posMethod,
        posMethodLabel: method.label,
        changeCents: input.posMethod === 'efectivo' && input.cashReceivedCents ? input.cashReceivedCents - totals.totalCents : 0,
        customerName: c.system && input.buyerName ? input.buyerName : c.name,
        invoiceId: invoice?.id ?? null,
        invoiceStatus: invoice?.status ?? null,
      };
    });
  }

  // ---------- 7.5 caja del día ----------

  /** Una sola caja para local y pedidos. Lo vendido a cuenta corriente se muestra pero no suma. */
  async cashRegister(f: z.infer<typeof cashRegisterFilterSchema>) {
    const date = f.date ?? todayAR();
    const from = new Date(`${date}T00:00:00-03:00`);
    const to = endOfDayAR(date);
    const [pays, ccSales] = await Promise.all([
      // Los reintegros en efectivo de una devolución (6.13) restan.
      this.payments.find({ kind: op({ $in: ['cobro', 'reintegro'] }), cashRegister: true, voided: null, at: op({ $gte: from, $lte: to }) }).lean<PaymentDoc[]>(),
      this.orders.find({ source: 'pos', 'payment.method': 'cuenta_corriente', status: 'entregado', createdAt: op({ $gte: from, $lte: to }) }).lean<OrderDoc[]>(),
    ]);
    const cids = [...pays.map((p) => p.customerId), ...ccSales.map((o) => o.customerId)];
    const uids = [...pays.map((p) => p.userId), ...ccSales.map((o) => o.sellerUserId)].filter(Boolean);
    const [cs, us] = await Promise.all([
      this.customers.find({ _id: op({ $in: cids }) }, { name: 1 }).lean<CustomerDoc[]>(),
      this.conn.model('User').find({ _id: op({ $in: uids }) }, { name: 1 }).lean<{ _id: Types.ObjectId; name: string }[]>(),
    ]);
    const cname = (id: Types.ObjectId) => cs.find((c) => c._id.equals(id))?.name ?? '—';
    const user = (id: Types.ObjectId | null) => (id ? (us.find((u) => u._id.equals(id)) ?? null) : null);
    const all = [
      ...pays.map((p) => ({
        at: p.at,
        number: p.number,
        ref: p.reference,
        origin: p.origin === 'local' ? ('local' as const) : ('pedidos' as const),
        customerName: cname(p.customerId),
        userId: p.userId ? String(p.userId) : null,
        userName: user(p.userId)?.name ?? null,
        method: p.method ?? '',
        amountCents: (p.kind as string) === 'reintegro' ? -p.amountCents : p.amountCents,
        inRegister: true,
      })),
      ...ccSales.map((o) => ({
        at: o.createdAt,
        number: o.number,
        ref: 'Venta a cuenta corriente',
        origin: 'local' as const,
        customerName: cname(o.customerId),
        userId: o.sellerUserId ? String(o.sellerUserId) : null,
        userName: user(o.sellerUserId)?.name ?? null,
        method: 'cuenta_corriente',
        amountCents: o.totals.totalCents,
        inRegister: false,
      })),
    ].sort((a, b) => +b.at - +a.at);
    const byUser = f.userId ? all.filter((r) => r.userId === f.userId) : all;
    const rows = f.origin ? byUser.filter((r) => r.origin === f.origin) : byUser;
    const sum = (l: typeof all) => l.reduce((a, r) => a + r.amountCents, 0);
    const byMethod: Record<string, number> = {};
    for (const r of rows.filter((x) => x.inRegister)) byMethod[r.method] = (byMethod[r.method] ?? 0) + r.amountCents;
    return {
      date,
      rows,
      totals: {
        inRegisterCents: sum(rows.filter((r) => r.inRegister)),
        localCents: sum(byUser.filter((r) => r.inRegister && r.origin === 'local')),
        ordersCents: sum(byUser.filter((r) => r.inRegister && r.origin === 'pedidos')),
        onAccountCents: sum(rows.filter((r) => !r.inRegister)),
        byMethod,
      },
      users: [...new Map(all.filter((r) => r.userId).map((r) => [r.userId!, { id: r.userId!, name: r.userName ?? '—' }])).values()],
    };
  }
}

@Controller('pos')
export class PosController {
  constructor(private readonly service: PosService) {}

  @Get('draft')
  @RequirePermission('pos.sell')
  draft(@Auth() a: AuthContext, @Req() req: Request) {
    return this.service.draft(whoOf(a, req));
  }

  @Put('draft')
  @RequirePermission('pos.sell')
  saveDraft(@Body(new Zod(posDraftSchema)) body: PosDraftInput, @Auth() a: AuthContext, @Req() req: Request) {
    return this.service.saveDraft(body, whoOf(a, req));
  }

  @Get('paused')
  @RequirePermission('pos.sell')
  paused() {
    return this.service.paused();
  }

  @Post('pause')
  @RequirePermission('pos.sell')
  pause(@Auth() a: AuthContext, @Req() req: Request) {
    return this.service.pause(whoOf(a, req));
  }

  @Post('resume/:id')
  @RequirePermission('pos.sell')
  resume(@Param('id') id: string, @Auth() a: AuthContext, @Req() req: Request) {
    return this.service.resume(id, whoOf(a, req));
  }

  @Delete('paused/:id')
  @RequirePermission('pos.sell')
  async discard(@Param('id') id: string) {
    await this.service.discard(id);
    return { ok: true };
  }

  @Post('checkout')
  @RequirePermission('pos.sell')
  checkout(@Body(new Zod(posCheckoutSchema)) body: PosCheckoutInput, @Headers('idempotency-key') key: string | undefined, @Auth() a: AuthContext, @Req() req: Request) {
    return this.service.checkout(body, key, whoOf(a, req));
  }
}

@Controller('cash-register')
export class CashRegisterController {
  constructor(private readonly service: PosService) {}

  @Get()
  @RequirePermission('reports.view')
  get(@Query(new Zod(cashRegisterFilterSchema)) q: z.infer<typeof cashRegisterFilterSchema>) {
    return this.service.cashRegister(q);
  }
}
