import { Controller, Get, Injectable, Param, Post } from '@nestjs/common';
import { InjectConnection } from '@nestjs/mongoose';
import { formatARS, type Permission } from '@ned/shared';
import { isValidObjectId, Schema, Types, type Connection } from 'mongoose';
import { Auth, type AuthContext } from '../../common/auth-context';
import { op } from '../../common/db';
import { notFound } from '../../common/errors';
import { PosService } from '../billing/pos';
import { CustomersService } from '../customers/customers';
import { todayAR } from '../orders/lines';
import { SettingsService } from '../settings/settings.service';

// 7.10 Inicio: indicadores, "Para atender" ordenado por gravedad, próximas tandas, caja de hoy y avisos en la app.

/** Avisos en la app (Configuración → Avisos, columna "en la app"). Se borran solos a los 60 días. */
export const notificationSchema = new Schema(
  {
    event: { type: String, required: true },
    title: { type: String, required: true },
    text: { type: String, default: '' },
    roles: { type: [String], required: true },
    link: { type: String, default: null },
    at: { type: Date, required: true },
    dismissedBy: { type: [Schema.Types.ObjectId], default: [] },
  },
  { versionKey: false, collection: 'notifications' },
);
notificationSchema.index({ at: 1 }, { expireAfterSeconds: 60 * 86_400 });
export const DASHBOARD_MODELS = { Notification: notificationSchema } as const;

type Severity = 'bad' | 'warn' | 'info';
interface Item {
  key: string;
  severity: Severity;
  text: string;
  link: string;
  section: string;
  count?: number;
  notificationId?: string;
}
const RANK: Record<Severity, number> = { bad: 0, warn: 1, info: 2 };
const plural = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`;

@Injectable()
export class DashboardService {
  constructor(
    @InjectConnection() private readonly conn: Connection,
    private readonly customers: CustomersService,
    private readonly pos: PosService,
    private readonly settings: SettingsService,
  ) {}

  /** Colección nativa del modelo (lecturas de agregados; sin hidratar documentos). */
  private col(model: string) {
    return this.conn.model(model).collection;
  }

  async get(a: AuthContext) {
    const can = (...p: Permission[]) => p.some((x) => a.permissions.includes(x));
    const items: Item[] = [];
    const seeOrders = can('orders.confirm', 'orders.create', 'orders.dispatch');
    const seeStock = can('products.edit', 'purchasing.manage', 'orders.create', 'stock.adjust');
    const seeMoney = can('payments.register', 'invoices.issue', 'customers.view');

    // --- indicadores ---
    const [toConfirm, toDeliver, stockAgg] = await Promise.all([
      seeOrders ? this.col('Order').countDocuments({ status: 'nuevo', source: op({ $ne: 'pos' }) }) : 0,
      seeOrders ? this.col('Order').countDocuments({ status: op({ $in: ['preparando', 'en_tanda'] }) }) : 0,
      seeStock
        ? this.col('Product')
            .aggregate<{ below: number; out: number; outProducts: number }>([
              { $match: { active: true } },
              { $project: { below: { $size: { $filter: { input: '$variants', as: 'v', cond: { $lt: ['$$v.stock', '$$v.minStock'] } } } }, out: { $size: { $filter: { input: '$variants', as: 'v', cond: { $lte: ['$$v.stock', 0] } } } } } },
              { $group: { _id: null, below: { $sum: '$below' }, out: { $sum: '$out' }, outProducts: { $sum: { $cond: [{ $gt: ['$out', 0] }, 1, 0] } } } },
            ])
            .toArray()
            .then((r) => r[0] ?? { below: 0, out: 0, outProducts: 0 })
        : { below: 0, out: 0, outProducts: 0 },
    ]);
    const summary = seeMoney ? await this.customers.summary() : null;

    // --- Para atender ---
    if (seeOrders) {
      // Pedidos nuevos a cuenta corriente que superan el tope (7.3).
      const ccNew = await this.col('Order').find({ status: 'nuevo', 'payment.method': 'cuenta_corriente' }, { projection: { number: 1, customerId: 1, 'totals.totalCents': 1 } }).toArray();
      const cs = await this.col('Customer').find({ _id: op({ $in: ccNew.map((o) => o.customerId) }) }, { projection: { balanceCents: 1, creditLimitCents: 1 } }).toArray();
      const over = ccNew.filter((o) => {
        const c = cs.find((x) => x._id.equals(o.customerId));
        return c && c.balanceCents + o.totals.totalCents > c.creditLimitCents;
      });
      if (over.length) items.push({ key: 'over_limit', severity: 'bad', count: over.length, text: over.length === 1 ? `${over[0]!.number} supera el tope de cuenta corriente y espera autorización.` : `${over.length} pedidos superan el tope de cuenta corriente y esperan autorización.`, link: '/pedidos', section: 'Pedidos' });
      const noRemito = await this.col('Order').countDocuments({ status: 'entregado', remitoId: null, source: op({ $ne: 'pos' }) });
      if (noRemito) items.push({ key: 'delivered_no_remito', severity: 'warn', count: noRemito, text: `${plural(noRemito, 'pedido entregado', 'pedidos entregados')} sin remito.`, link: '/pedidos', section: 'Pedidos' });
      if (toConfirm) items.push({ key: 'to_confirm', severity: 'info', count: toConfirm, text: `${plural(toConfirm, 'pedido nuevo espera', 'pedidos nuevos esperan')} confirmación.`, link: '/pedidos', section: 'Pedidos' });
    }
    if (summary?.overdue) items.push({ key: 'overdue', severity: 'bad', count: summary.overdue, text: `${plural(summary.overdue, 'cuenta vencida', 'cuentas vencidas')} por ${formatARS(summary.overdueCents)}.`, link: '/clientes', section: 'Clientes' });
    if (seeStock && stockAgg.outProducts) items.push({ key: 'out_of_stock', severity: 'warn', count: stockAgg.out, text: `${plural(stockAgg.out, 'variante sin stock', 'variantes sin stock')} en ${plural(stockAgg.outProducts, 'producto', 'productos')}.`, link: '/inventario/reposicion', section: 'Inventario' });
    if (can('payments.register')) {
      const proofs = await this.col('TransferProof').countDocuments({ status: 'pendiente' });
      if (proofs) items.push({ key: 'transfer_proofs', severity: 'warn', count: proofs, text: `${plural(proofs, 'transferencia por confirmar', 'transferencias por confirmar')} (comprobante recibido por WhatsApp).`, link: '/facturacion/cobranzas', section: 'Facturación y cobros' });
    }
    if (seeStock && stockAgg.below) items.push({ key: 'below_min', severity: 'info', count: stockAgg.below, text: `${plural(stockAgg.below, 'variante', 'variantes')} bajo el mínimo.`, link: '/inventario/reposicion', section: 'Inventario' });
    if (can('invoices.issue')) {
      // Remitos sin decidir factura (no anulados, sin facturar), sin consumidor final.
      const cf = await this.col('Customer').findOne({ system: true }, { projection: { _id: 1 } });
      const pending = await this.col('Remito')
        .aggregate<{ _id: Types.ObjectId; n: number }>([{ $match: { voided: null, invoiceId: null, invoiceDecision: 'pendiente', ...(cf && { customerId: { $ne: cf._id } }) } }, { $group: { _id: '$customerId', n: { $sum: 1 } } }])
        .toArray();
      const total = pending.reduce((x, r) => x + r.n, 0);
      if (total) items.push({ key: 'remitos_undecided', severity: 'info', count: total, text: `${plural(total, 'remito', 'remitos')} sin decidir si se factura.`, link: '/facturacion/remitos', section: 'Facturación y cobros' });
      const accumulated = pending.filter((r) => r.n >= 2).length;
      if (accumulated) items.push({ key: 'remitos_accumulated', severity: 'info', count: accumulated, text: `${plural(accumulated, 'cliente tiene', 'clientes tienen')} remitos acumulados para facturar juntos.`, link: '/facturacion/manual', section: 'Facturación y cobros' });
    }
    if (can('quotes.manage')) {
      const [expired, accepted] = await Promise.all([this.col('Quote').countDocuments({ status: 'vencido' }), this.col('Quote').countDocuments({ status: 'aceptado' })]);
      if (expired + accepted)
        items.push({ key: 'quotes', severity: 'info', count: expired + accepted, text: [expired && `${plural(expired, 'presupuesto vencido', 'presupuestos vencidos')}`, accepted && `${plural(accepted, 'aceptado', 'aceptados')} sin pedido`].filter(Boolean).join(' y ') + '.', link: '/pedidos/presupuestos', section: 'Pedidos' });
    }
    // Avisos del sistema para el rol (clave de IA, tope de consumo, certificado de ARCA, cuenta bloqueada, WhatsApp…).
    const notes = await this.col('Notification')
      .find({ roles: a.role, dismissedBy: op({ $ne: new Types.ObjectId(a.userId) }), at: op({ $gt: new Date(Date.now() - 14 * 86_400_000) }) })
      .sort({ at: -1 })
      .limit(20)
      .toArray();
    const sev: Record<string, Severity> = { 'ai.key_error': 'bad', 'arca.cae_error': 'bad', 'backup.failed': 'bad', 'security.account_locked': 'warn', 'arca.cert_expiring': 'warn', 'ai.budget': 'warn', 'order.over_limit': 'warn' };
    for (const n of notes) items.push({ key: `n-${String(n._id)}`, severity: sev[n.event] ?? 'info', text: n.title, link: n.link ?? '/inicio', section: 'Aviso', notificationId: String(n._id) });
    items.sort((x, y) => RANK[x.severity] - RANK[y.severity]);

    // --- próximas tandas y caja de hoy ---
    const runs = can('orders.dispatch', 'orders.confirm')
      ? await this.col('DeliveryRun').find({ date: op({ $gte: todayAR() }), departedAt: null }).sort({ date: 1, windowFrom: 1 }).limit(3).toArray()
      : [];
    const counts = runs.length
      ? await this.col('Order')
          .aggregate<{ _id: Types.ObjectId; n: number }>([{ $match: { 'delivery.runId': { $in: runs.map((r) => r._id) }, status: 'en_tanda' } }, { $group: { _id: '$delivery.runId', n: { $sum: 1 } } }])
          .toArray()
      : [];
    const drivers = await this.conn.model('User').find({ _id: op({ $in: runs.map((r) => r.driverUserId).filter(Boolean) }) }, { name: 1 }).lean<{ _id: Types.ObjectId; name: string }[]>();
    const cash = can('pos.sell', 'payments.register') ? await this.pos.cashRegister({}) : null;

    return {
      indicators: {
        toConfirm: seeOrders ? toConfirm : null,
        toDeliver: seeOrders ? toDeliver : null,
        receivableCents: summary?.receivableCents ?? null,
        belowMin: seeStock ? stockAgg.below : null,
      },
      attention: items,
      runs: runs.map((r) => ({ id: String(r._id), date: r.date, windowFrom: r.windowFrom, windowTo: r.windowTo, driver: drivers.find((d) => r.driverUserId && d._id.equals(r.driverUserId))?.name ?? null, orders: counts.find((c) => c._id.equals(r._id))?.n ?? 0, capacity: r.capacity })),
      cash: cash ? { totalCents: cash.totals.inRegisterCents, localCents: cash.totals.localCents, ordersCents: cash.totals.ordersCents } : null,
    };
  }

  async dismiss(id: string, a: AuthContext) {
    if (!isValidObjectId(id)) throw notFound('No existe ese aviso');
    const r = await this.col('Notification').updateOne({ _id: new Types.ObjectId(id), roles: a.role }, { $addToSet: { dismissedBy: new Types.ObjectId(a.userId) } });
    if (!r.matchedCount) throw notFound('No existe ese aviso');
    return { ok: true };
  }
}

@Controller()
export class DashboardController {
  constructor(private readonly service: DashboardService) {}

  /** Cada usuario ve lo que su rol puede atender (no requiere un permiso específico). */
  @Get('dashboard')
  get(@Auth() a: AuthContext) {
    return this.service.get(a);
  }

  @Post('notifications/:id/dismiss')
  dismiss(@Param('id') id: string, @Auth() a: AuthContext) {
    return this.service.dismiss(id, a);
  }
}
