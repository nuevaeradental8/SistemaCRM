import { Controller, Get, Injectable, Param, Query } from '@nestjs/common';
import { InjectConnection } from '@nestjs/mongoose';
import { applyDiscount, vatOf } from '@ned/shared';
import { isValidObjectId, Types, type Connection } from 'mongoose';
import { RequirePermission } from '../../common/auth-context';
import { op } from '../../common/db';
import { AppError, notFound } from '../../common/errors';
import type { LineItemDoc, OrderDoc } from '../orders/models';

// 7.8 Historial de consumo: lo que compró el cliente (pedidos entregados y ventas de mostrador), descontando lo
// devuelto. Montos con IVA, en centavos.

const TZ = 'America/Argentina/Buenos_Aires';
const monthOf = (d: Date) => new Intl.DateTimeFormat('sv-SE', { timeZone: TZ, year: 'numeric', month: '2-digit' }).format(d);
const monthsBack = (n: number, from = new Date()) => {
  const d = new Date(from);
  d.setMonth(d.getMonth() - n);
  return d;
};
const lineTotal = (netCents: number, vatRate: number) => netCents + vatOf(netCents, vatRate);

@Injectable()
export class ConsumptionService {
  constructor(@InjectConnection() private readonly conn: Connection) {}

  async get(customerId: string, months: number) {
    if (![3, 6, 12].includes(months)) throw new AppError('VALIDATION_ERROR', 400, 'El período es de 3, 6 o 12 meses');
    if (!isValidObjectId(customerId) || !(await this.conn.model('Customer').exists({ _id: customerId, system: false }))) throw notFound('No existe ese cliente');
    const cid = new Types.ObjectId(customerId);
    const now = new Date();
    const from = monthsBack(months, now);
    const prevFrom = monthsBack(months * 2, now);
    const orders = await this.conn
      .model('Order')
      .find({ customerId: cid, status: 'entregado', $or: [{ 'delivery.deliveredAt': op({ $gte: prevFrom }) }, { 'delivery.deliveredAt': null, createdAt: op({ $gte: prevFrom }) }] })
      .sort({ createdAt: -1 })
      .lean<OrderDoc[]>();
    const returns = await this.conn
      .model('Return')
      .find({ customerId: cid, status: 'confirmada', orderId: op({ $in: orders.map((o) => o._id) }) }, { orderId: 1, items: 1, totals: 1 })
      .lean<{ orderId: Types.ObjectId; items: { variantId: Types.ObjectId; qty: number; netCents: number; vatRate: number }[]; totals: { totalCents: number } }[]>();
    const dateOf = (o: OrderDoc) => o.delivery?.deliveredAt ?? o.createdAt;

    const rows = orders.map((o) => {
      const rs = returns.filter((r) => r.orderId.equals(o._id));
      const returnedCents = rs.reduce((x, r) => x + r.totals.totalCents, 0);
      return { o, at: new Date(dateOf(o)), totalCents: o.totals.totalCents - returnedCents, returnedCents, rs };
    });
    const current = rows.filter((r) => r.at >= from);
    const previous = rows.filter((r) => r.at < from);
    const sum = (l: typeof rows) => l.reduce((x, r) => x + r.totalCents, 0);
    const total = sum(current);
    const prevTotal = sum(previous);

    // Barras por mes (también los meses sin compras).
    const byMonth = new Map<string, number>();
    for (let i = months - 1; i >= 0; i--) byMonth.set(monthOf(monthsBack(i, now)), 0);
    for (const r of current) byMonth.set(monthOf(r.at), (byMonth.get(monthOf(r.at)) ?? 0) + r.totalCents);

    // Productos que más compra, por variante, con lo devuelto descontado.
    const top = new Map<string, { productId: string; sku: string; name: string; variantName: string; units: number; totalCents: number; lastAt: Date }>();
    for (const r of current) {
      for (const l of r.o.items as LineItemDoc[]) {
        const k = String(l.variantId);
        const amount = lineTotal(applyDiscount(l.lineNetCents, r.o.discountPct), l.vatRate);
        const t = top.get(k) ?? { productId: String(l.productId), sku: l.sku, name: l.name, variantName: l.variantName, units: 0, totalCents: 0, lastAt: r.at };
        t.units += l.qty;
        t.totalCents += amount;
        if (r.at > t.lastAt) t.lastAt = r.at;
        top.set(k, t);
      }
      for (const ret of r.rs) {
        for (const i of ret.items) {
          const t = top.get(String(i.variantId));
          if (!t) continue;
          t.units -= i.qty;
          t.totalCents -= lineTotal(i.netCents, i.vatRate);
        }
      }
    }

    const purchases = current.length;
    return {
      months,
      totalCents: total,
      previousTotalCents: prevTotal,
      changePct: prevTotal > 0 ? Math.round(((total - prevTotal) / prevTotal) * 100) : null,
      monthlyAvgCents: Math.round(total / months),
      purchases,
      avgTicketCents: purchases ? Math.round(total / purchases) : 0,
      lastPurchaseAt: current[0]?.at ?? null,
      byMonth: [...byMonth].map(([month, totalCents]) => ({ month, totalCents })),
      topProducts: [...top.values()].filter((t) => t.units > 0).sort((a, b) => b.totalCents - a.totalCents).slice(0, 10),
      list: current.map((r) => ({
        id: String(r.o._id),
        number: r.o.number,
        at: r.at,
        channel: r.o.source === 'pos' ? 'local' : r.o.source,
        items: (r.o.items as LineItemDoc[]).map((l) => `${l.qty}× ${l.name} ${l.variantName}`).join(', '),
        totalCents: r.totalCents,
        returnedCents: r.returnedCents,
        repeatable: r.o.source !== 'pos',
      })),
    };
  }
}

@Controller('customers')
export class ConsumptionController {
  constructor(private readonly service: ConsumptionService) {}

  @Get(':id/consumption')
  @RequirePermission('customers.view')
  get(@Param('id') id: string, @Query('months') months?: string) {
    return this.service.get(id, Number(months ?? 3));
  }
}
