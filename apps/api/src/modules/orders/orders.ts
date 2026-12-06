import { Body, Controller, Get, Injectable, Param, Patch, Post, Query, Req } from '@nestjs/common';
import { InjectConnection, InjectModel } from '@nestjs/mongoose';
import {
  deliveryCompliance,
  orderCancelSchema,
  orderConfirmSchema,
  orderCreateSchema,
  orderDeliverSchema,
  orderDispatchSchema,
  orderFilterSchema,
  orderUpdateSchema,
  orderVersionSchema,
  type LineInput,
} from '@ned/shared';
import type { Request } from 'express';
import { isValidObjectId, Types, type ClientSession, type Connection, type Model } from 'mongoose';
import type { z } from 'zod';
import { Auth, RequirePermission, type AuthContext } from '../../common/auth-context';
import { nextNumber } from '../../common/counters';
import { op } from '../../common/db';
import { AppError, forbidden, notFound } from '../../common/errors';
import { withTransaction } from '../../common/transaction';
import { Zod } from '../../common/validation';
import { AuditService } from '../audit/audit.service';
import { creditExceeded, postLedger } from '../customers/ledger';
import { issueRemito } from '../billing/remitos';
import type { CustomerDoc, PaymentDoc } from '../customers/models';
import { applyStock, assertStock } from '../inventory/stock';
import type { ProductDoc } from '../inventory/models';
import { SettingsService } from '../settings/settings.service';
import { FollowupsService } from '../whatsapp/followups';
import { WebhooksService } from '../whatsapp/webhooks.service';
import type { SettingsData } from '../settings/settings.model';
import { buildLines, lineView, timeAR, todayAR, whoOf, type Who } from './lines';
import type { DeliveryRunDoc, LineItemDoc, OrderDoc } from './models';

type CreateInput = z.infer<typeof orderCreateSchema>;
type UpdateInput = z.infer<typeof orderUpdateSchema>;
type Filter = z.infer<typeof orderFilterSchema>;
type Payment = CreateInput['payment'];

const conflict = () => new AppError('VERSION_CONFLICT', 409, 'Otra persona modificó este pedido. Recargá y volvé a intentar.');
const badState = (msg: string) => new AppError('INVALID_STATE_TRANSITION', 409, msg);

/** Pedidos (6.1–6.4, 7.3). Todo lo que toca stock o plata va en una transacción. */
@Injectable()
export class OrdersService {
  constructor(
    @InjectModel('Order') private readonly orders: Model<OrderDoc>,
    @InjectModel('Customer') private readonly customers: Model<CustomerDoc>,
    @InjectModel('DeliveryRun') private readonly runs: Model<DeliveryRunDoc>,
    @InjectConnection() private readonly conn: Connection,
    private readonly settings: SettingsService,
    private readonly audit: AuditService,
    private readonly webhooks: WebhooksService,
    private readonly followups: FollowupsService,
  ) {}

  /** 10.6.5: evento para webhooks salientes, después del commit. */
  private async emit(event: 'order.created' | 'order.confirmed' | 'order.dispatched' | 'order.delivered', id: string) {
    const o = await this.orders.findById(id).lean<OrderDoc>();
    if (!o) return;
    await this.webhooks.emit(event, { id, number: o.number, status: o.status, source: o.source, customerId: String(o.customerId), totalCents: o.totals.totalCents, paymentMethod: o.payment.method });
    if (event === 'order.dispatched' && o.remitoId) {
      const r = await this.conn.collection('remitos').findOne({ _id: o.remitoId }, { projection: { formatted: 1, totals: 1 } });
      if (r) await this.webhooks.emit('remito.issued', { id: String(o.remitoId), number: r.formatted, orderId: id, customerId: String(o.customerId) });
    }
  }

  // ---------- lectura ----------

  /** Tablero: lo abierto más lo entregado en los últimos 7 días. Con filtros: la lista pedida. Sin ventas de mostrador. */
  async list(f: Filter) {
    const q: Record<string, unknown> = { source: op({ $ne: 'pos' }) };
    if (f.customerId) q.customerId = new Types.ObjectId(f.customerId);
    if (f.source) q.source = f.source;
    if (f.status) q.status = f.status;
    else if (!f.customerId) {
      q.$or = op([{ status: op({ $in: ['nuevo', 'preparando', 'en_tanda'] }) }, { status: 'entregado', 'delivery.deliveredAt': op({ $gte: new Date(Date.now() - 7 * 86_400_000) }) }]);
    }
    const rows = await this.orders.find(q).sort({ createdAt: -1 }).limit(f.limit ?? 300).lean<OrderDoc[]>();
    return this.views(rows);
  }

  async get(id: string) {
    const [v] = await this.views([await this.findLean(id)]);
    return v!;
  }

  private async findLean(id: string, session?: ClientSession) {
    const o = isValidObjectId(id) ? await this.orders.findById(id).session(session ?? null).lean<OrderDoc>() : null;
    if (!o) throw notFound('No existe ese pedido');
    return o;
  }

  async views(rows: OrderDoc[]) {
    const cids = [...new Set(rows.map((r) => String(r.customerId)))];
    const rids = [...new Set(rows.map((r) => r.delivery?.runId).filter(Boolean).map(String))];
    const [cs, rs] = await Promise.all([
      this.customers.find({ _id: op({ $in: cids }) }, { name: 1, code: 1, deliveryAddress: 1, phone: 1, balanceCents: 1, creditLimitCents: 1 }).lean<CustomerDoc[]>(),
      rids.length ? this.runs.find({ _id: op({ $in: rids }) }).lean<DeliveryRunDoc[]>() : [],
    ]);
    const c = new Map(cs.map((x) => [String(x._id), x]));
    const r = new Map(rs.map((x) => [String(x._id), x]));
    return rows.map((o) => {
      const cu = c.get(String(o.customerId));
      const run = o.delivery?.runId ? r.get(String(o.delivery.runId)) : undefined;
      // Aviso de tope (7.3): antes de confirmar, saldo actual + este pedido contra el tope.
      const credit =
        o.payment.method === 'cuenta_corriente' && o.status === 'nuevo' && cu
          ? { balance: cu.balanceCents, total: o.totals.totalCents, limit: cu.creditLimitCents, excess: Math.max(0, cu.balanceCents + o.totals.totalCents - cu.creditLimitCents) }
          : null;
      return {
        id: String(o._id),
        number: o.number,
        customerId: String(o.customerId),
        customer: cu ? { name: cu.name, code: cu.code, deliveryAddress: cu.deliveryAddress, phone: cu.phone ?? '' } : null,
        source: o.source,
        status: o.status,
        items: o.items.map(lineView),
        discountPct: o.discountPct,
        totals: o.totals,
        payment: o.payment,
        stockCommitted: o.stockCommitted,
        creditOverride: o.creditOverride,
        credit,
        quoteId: o.quoteId ? String(o.quoteId) : null,
        conversationId: o.whatsappConversationId ? String(o.whatsappConversationId) : null,
        repeatOfOrderId: o.repeatOfOrderId ? String(o.repeatOfOrderId) : null,
        deliveryNote: o.deliveryNote,
        delivery: { ...o.delivery, runId: o.delivery?.runId ? String(o.delivery.runId) : null, paymentId: o.delivery?.paymentId ? String(o.delivery.paymentId) : null },
        run: run ? { id: String(run._id), date: run.date, windowFrom: run.windowFrom, windowTo: run.windowTo, departedAt: run.departedAt } : null,
        cancelled: o.cancelled,
        remitoId: o.remitoId ? String(o.remitoId) : null,
        createdAt: o.createdAt,
        version: o.version,
      };
    });
  }

  // ---------- alta y edición ----------

  private async customerFor(id: string, session: ClientSession) {
    const c = isValidObjectId(id) ? await this.customers.findById(id).session(session).lean<CustomerDoc>() : null;
    if (!c) throw notFound('No existe ese cliente');
    if (c.system) throw new AppError('VALIDATION_ERROR', 400, 'Consumidor final se usa solo en mostrador. Elegí un cliente registrado.');
    if (!c.active) throw new AppError('VALIDATION_ERROR', 400, `${c.name} está inactivo.`);
    return c;
  }

  /** Medio de pago válido para pedidos: activo en Configuración para el canal "pedido"; Círculo solo para socios. */
  private payment(p: Payment, c: CustomerDoc, s: SettingsData) {
    if (p.method === 'circulo') {
      if (!c.circulo?.member) throw new AppError('VALIDATION_ERROR', 400, 'Solo los socios del Círculo pagan por Círculo.');
      return { method: 'circulo', installments: p.installments ?? 1, posMethod: null };
    }
    const m = s.sales.paymentMethods.find((x) => x.key === p.method);
    if (!m?.active || !(m.channels as string[]).includes('pedido')) throw new AppError('VALIDATION_ERROR', 400, 'Ese medio de pago no está habilitado para pedidos.');
    return { method: p.method, installments: null, posMethod: null };
  }

  /** Alta dentro de una transacción (también la usa "convertir presupuesto"). */
  async createInTx(session: ClientSession, input: Omit<CreateInput, 'customerId'> & { customerId: string }, who: Who, extra: { previous?: LineItemDoc[]; previousDiscountPct?: number; quoteId?: Types.ObjectId; source?: 'whatsapp'; whatsappConversationId?: Types.ObjectId } = {}) {
    const s = await this.settings.get();
    const c = await this.customerFor(input.customerId, session);
    const discountPct = input.discountPct ?? 0;
    const { items, totals } = await buildLines(this.conn, session, input.items, { previous: extra.previous, previousDiscountPct: extra.previousDiscountPct, discountPct, settings: s, who });
    const number = `P-${String(await nextNumber(this.conn, 'order', session)).padStart(4, '0')}`;
    const repeatOf = input.repeatOfOrderId && (await this.orders.exists({ _id: input.repeatOfOrderId }).session(session)) ? new Types.ObjectId(input.repeatOfOrderId) : null;
    const [o] = await this.orders.create(
      [
        {
          number,
          customerId: c._id,
          source: extra.source ?? 'manual',
          status: 'nuevo',
          whatsappConversationId: extra.whatsappConversationId ?? null,
          items,
          discountPct,
          totals,
          payment: this.payment(input.payment, c, s),
          quoteId: extra.quoteId ?? null,
          repeatOfOrderId: repeatOf,
          deliveryNote: input.deliveryNote ?? '',
          events: [{ at: new Date(), userId: new Types.ObjectId(who.userId), type: 'created', data: extra.quoteId ? { quoteId: extra.quoteId } : repeatOf ? { repeatOf } : extra.source ? { source: extra.source } : undefined }],
          createdBy: who.userId,
          updatedBy: who.userId,
        },
      ],
      { session },
    );
    await this.audit.record(who, { action: 'order.create', entity: 'order', entityId: String(o!._id), after: { number, customer: c.name, totalCents: totals.totalCents, payment: input.payment.method } }, session);
    return o!;
  }

  async create(input: CreateInput, who: Who) {
    const o = await withTransaction(this.conn, (session) => this.createInTx(session, input, who));
    await this.emit('order.created', String(o._id));
    return this.get(String(o._id));
  }

  /** Solo pedidos nuevos (7.3). Los renglones que ya estaban conservan su precio. */
  async update(id: string, input: UpdateInput, who: Who) {
    await withTransaction(this.conn, async (session) => {
      const o = await this.findLean(id, session);
      if (o.status !== 'nuevo') throw badState('Solo se editan pedidos nuevos. Volvelo a nuevo para cambiarlo (repone el stock).');
      if (o.version !== input.version) throw conflict();
      const s = await this.settings.get();
      const c = await this.customerFor(String(o.customerId), session);
      const discountPct = input.discountPct ?? 0;
      const { items, totals } = await buildLines(this.conn, session, input.items, { previous: o.items, previousDiscountPct: o.discountPct, discountPct, settings: s, who });
      await this.save(session, o, { items, discountPct, totals, payment: this.payment(input.payment, c, s), deliveryNote: input.deliveryNote ?? '' }, who, 'edited');
      await this.audit.record(who, { action: 'order.update', entity: 'order', entityId: id, before: { totalCents: o.totals.totalCents, items: o.items.length }, after: { totalCents: totals.totalCents, items: items.length } }, session);
    });
    return this.get(id);
  }

  /** Escribe con control de versión y agrega el evento. */
  private async save(session: ClientSession, o: OrderDoc, set: Record<string, unknown>, who: Who, type: string, data?: unknown) {
    const r = await this.orders.updateOne(
      { _id: o._id, version: o.version, status: o.status },
      { $set: { ...set, updatedBy: new Types.ObjectId(who.userId) }, $inc: { version: 1 }, $push: { events: { at: new Date(), userId: new Types.ObjectId(who.userId), type, data } } },
      { session },
    );
    if (r.modifiedCount !== 1) throw conflict();
  }

  // ---------- 6.1 confirmar [CRÍTICO] ----------

  async confirm(id: string, input: z.infer<typeof orderConfirmSchema>, who: Who) {
    await withTransaction(this.conn, async (session) => {
      const o = await this.findLean(id, session);
      if (o.status !== 'nuevo') throw badState(`${o.number} ya no está en nuevo.`);
      if (o.version !== input.version) throw conflict();
      const set: Record<string, unknown> = { status: 'preparando', stockCommitted: true };
      let method = o.payment.method;
      if (input.switchToTransfer) {
        if (!who.permissions.includes('orders.edit')) throw forbidden('No tenés permiso para cambiar la forma de pago.');
        method = 'transferencia';
        set.payment = { method, installments: null, posMethod: null };
      }

      // 6.1.2: tope de cuenta corriente.
      if (method === 'cuenta_corriente') {
        const c = await this.customers.findById(o.customerId, { name: 1, balanceCents: 1, creditLimitCents: 1 }).session(session).lean<CustomerDoc>();
        if (!c) throw notFound('No existe el cliente del pedido');
        const x = { balance: c.balanceCents, total: o.totals.totalCents, limit: c.creditLimitCents };
        if (x.balance + x.total > x.limit) {
          const { credit } = await this.settings.get();
          if (credit.overLimitPolicy === 'bloquear' || !input.override) throw creditExceeded(x);
          if (!who.permissions.includes('credit.override')) throw forbidden('Supera el tope: lo tiene que autorizar alguien con permiso para autorizar topes.');
          set.creditOverride = { userId: new Types.ObjectId(who.userId), at: new Date(), reason: input.reason ?? '' };
          await this.audit.record(who, { action: 'credit.override', entity: 'order', entityId: id, details: { ref: o.number, customer: c.name, ...x, excess: x.balance + x.total - x.limit, reason: input.reason ?? '' } }, session);
        }
      }

      // 6.1.3: todo o nada. Primero el detalle completo de faltantes; después el descuento atómico condicionado.
      await assertStock(this.conn, session, o.items);
      for (const l of o.items) {
        await applyStock(this.conn, session, { productId: l.productId, variantId: l.variantId, qty: -l.qty, reason: 'order_confirmed', refType: 'order', refId: String(o._id), note: o.number, userId: who.userId });
      }
      await this.save(session, o, set, who, 'confirmed', input.switchToTransfer ? { switchedToTransfer: true } : undefined);
      await this.audit.record(who, { action: 'order.confirm', entity: 'order', entityId: id, details: { number: o.number, totalCents: o.totals.totalCents } }, session);
    });
    // 6.1.6: aviso por WhatsApp al cliente (después del commit; nunca hace fallar la confirmación).
    await this.followups.orderConfirmed(id);
    await this.emit('order.confirmed', id);
    return this.get(id);
  }

  private async restock(session: ClientSession, o: OrderDoc, who: Who) {
    for (const l of o.items) {
      await applyStock(this.conn, session, { productId: l.productId, variantId: l.variantId, qty: l.qty, reason: 'order_reverted', refType: 'order', refId: String(o._id), note: o.number, userId: who.userId });
    }
  }

  // ---------- 6.2 volver un paso / anular ----------

  /** En tanda → en preparación (sale de la tanda). En preparación → nuevo (repone el stock). */
  async revert(id: string, version: number, who: Who) {
    await withTransaction(this.conn, async (session) => {
      const o = await this.findLean(id, session);
      if (o.version !== version) throw conflict();
      if (o.remitoId) throw badState('El pedido tiene remito emitido: para volverlo hay que anular el remito.');
      if (o.status === 'en_tanda') {
        await this.save(session, o, { status: 'preparando', 'delivery.runId': null, 'delivery.departedAt': null, 'delivery.windowFrom': null, 'delivery.windowTo': null }, who, 'reverted', { to: 'preparando' });
      } else if (o.status === 'preparando') {
        if (o.stockCommitted) await this.restock(session, o, who);
        await this.save(session, o, { status: 'nuevo', stockCommitted: false, creditOverride: null }, who, 'reverted', { to: 'nuevo' });
      } else throw badState(`Un pedido ${o.status === 'nuevo' ? 'nuevo' : o.status} no se puede volver atrás.`);
      await this.audit.record(who, { action: 'order.revert', entity: 'order', entityId: id, details: { number: o.number, from: o.status } }, session);
    });
    return this.get(id);
  }

  async cancel(id: string, input: z.infer<typeof orderCancelSchema>, who: Who) {
    await withTransaction(this.conn, async (session) => {
      const o = await this.findLean(id, session);
      if (o.version !== input.version) throw conflict();
      if (!['nuevo', 'preparando', 'en_tanda'].includes(o.status)) throw badState('Solo se anulan pedidos que no se entregaron.');
      if (o.remitoId) throw badState('El pedido tiene remito emitido: para anularlo hay que anular el remito.');
      if (o.stockCommitted) await this.restock(session, o, who);
      await this.save(session, o, { status: 'anulado', stockCommitted: false, cancelled: { at: new Date(), userId: new Types.ObjectId(who.userId), reason: input.reason } }, who, 'cancelled', { reason: input.reason });
      await this.audit.record(who, { action: 'order.cancel', entity: 'order', entityId: id, details: { number: o.number, reason: input.reason, restocked: o.stockCommitted } }, session);
    });
    return this.get(id);
  }

  // ---------- 6.3 pasar a tanda ----------

  /** Asigna la tanda elegida o la primera con cupo que no salió. También mueve un pedido en tanda a otra. */
  async dispatch(id: string, input: z.infer<typeof orderDispatchSchema>, who: Who) {
    await withTransaction(this.conn, async (session) => {
      const o = await this.findLean(id, session);
      if (o.version !== input.version) throw conflict();
      if (o.status !== 'preparando' && o.status !== 'en_tanda') throw badState('Solo se pasan a tanda pedidos en preparación.');
      const run = input.runId ? await this.runs.findById(input.runId).session(session).lean<DeliveryRunDoc>() : await this.firstRunWithRoom(session);
      if (!run) throw new AppError('VALIDATION_ERROR', 400, input.runId ? 'No existe esa tanda.' : 'No hay tandas con cupo. Creá una tanda nueva.');
      if (run.departedAt) throw badState('Esa tanda ya salió. Elegí otra.');
      const set: Record<string, unknown> = { status: 'en_tanda', 'delivery.runId': run._id, 'delivery.windowFrom': run.windowFrom, 'delivery.windowTo': run.windowTo, 'delivery.departedAt': null };
      // 6.3.2: el remito se emite al pasar a tanda, en la misma transacción. Mover de tanda conserva el remito.
      if (!o.remitoId) {
        const c = await this.customers.findById(o.customerId).session(session).lean<CustomerDoc>();
        if (!c) throw notFound('No existe el cliente del pedido');
        const [y, m, d] = run.date.split('-');
        // El tope ya se controló al confirmar (6.1.2): el remito no lo vuelve a exigir.
        const r = await issueRemito(this.conn, session, { order: o, customer: c, settings: await this.settings.get(), delivery: `Tanda ${d}/${m}/${y} ${run.windowFrom}–${run.windowTo}`, who, limit: 'skip' });
        set.remitoId = r.remitoId;
      }
      await this.save(
        session,
        o,
        set,
        who,
        o.status === 'en_tanda' ? 'moved' : 'dispatched',
        { runId: run._id, date: run.date, window: `${run.windowFrom}–${run.windowTo}` },
      );
      await this.audit.record(who, { action: 'order.dispatch', entity: 'order', entityId: id, details: { number: o.number, run: `${run.date} ${run.windowFrom}–${run.windowTo}` } }, session);
    });
    await this.emit('order.dispatched', id);
    return this.get(id);
  }

  /** ponytail: el cupo se cuenta al elegir; dos despachos simultáneos pueden pasarlo por uno. Alcanza para 2 a 4 usuarios. */
  private async firstRunWithRoom(session: ClientSession) {
    const open = await this.runs.find({ departedAt: null, date: op({ $gte: todayAR() }) }).sort({ date: 1, windowFrom: 1 }).session(session).lean<DeliveryRunDoc[]>();
    for (const run of open) {
      const used = await this.orders.countDocuments({ 'delivery.runId': run._id, status: op({ $in: ['en_tanda', 'entregado'] }) }).session(session);
      if (used < run.capacity) return run;
    }
    return null;
  }

  // ---------- 6.4 entregar ----------

  async deliver(id: string, input: z.infer<typeof orderDeliverSchema>, who: Who) {
    await withTransaction(this.conn, async (session) => {
      const o = await this.findLean(id, session);
      if (o.version !== input.version) throw conflict();
      if (o.status !== 'en_tanda' || !o.delivery.runId) throw badState('Solo se entregan pedidos que están en una tanda.');
      const run = await this.runs.findById(o.delivery.runId).session(session).lean<DeliveryRunDoc>();
      if (!run) throw notFound('No existe la tanda del pedido');
      // 16.3: el repartidor solo opera sus tandas.
      if (who.role === 'reparto' && String(run.driverUserId) !== who.userId) throw notFound('No existe ese pedido');
      const { lateToleranceMin } = (await this.settings.get()).delivery;
      const time = input.time ?? timeAR();
      // La hora es del día en que se registra (la tanda puede entregarse antes o después de su fecha).
      const deliveredAt = input.time ? new Date(`${todayAR()}T${input.time}:00-03:00`) : new Date();
      const { compliance, lateMinutes } = deliveryCompliance(time, run.windowFrom, run.windowTo, lateToleranceMin);
      const set: Record<string, unknown> = {
        status: 'entregado',
        'delivery.deliveredAt': deliveredAt,
        'delivery.receivedBy': input.receivedBy ?? '',
        'delivery.onTime': compliance === 'en_franja',
        'delivery.compliance': compliance,
        'delivery.lateMinutes': lateMinutes,
        'delivery.departedAt': o.delivery.departedAt ?? run.departedAt ?? null,
      };
      if (o.payment.method === 'contra_reembolso') {
        if (!input.collectedWith) throw new AppError('VALIDATION_ERROR', 400, 'Indicá cómo se cobró el contra reembolso (efectivo o transferencia).');
        set['delivery.paymentId'] = await this.collect(session, o, input.collectedWith, who, run);
      }
      await this.save(session, o, set, who, 'delivered', { time, receivedBy: input.receivedBy ?? '', compliance, lateMinutes });
      await this.audit.record(who, { action: 'order.deliver', entity: 'order', entityId: id, details: { number: o.number, time, compliance } }, session);
    });
    await this.emit('order.delivered', id);
    return this.get(id);
  }

  /**
   * Cobro contra reembolso: `payment` que entra a la caja del día con origen "pedidos", imputado al pedido y al remito,
   * con su asiento de crédito en la cuenta corriente (el remito ya asentó la venta). Un pedido sin remito
   * (anterior a la Etapa 5) no asienta, para no dejar saldo a favor (decisión 81).
   */
  private async collect(session: ClientSession, o: OrderDoc, method: 'efectivo' | 'transferencia', who: Who, run: DeliveryRunDoc) {
    const driver = run.driverUserId ? await this.conn.model('User').findById(run.driverUserId, { name: 1 }).session(session).lean<{ name: string }>() : null;
    const _id = new Types.ObjectId();
    const number = `RC-${String(await nextNumber(this.conn, 'receipt', session)).padStart(5, '0')}`;
    const entry = o.remitoId
      ? await postLedger(this.conn, session, {
          customerId: o.customerId,
          type: 'cobro',
          creditCents: o.totals.totalCents,
          refType: 'payment',
          refId: _id,
          refNumber: number,
          description: `Cobro ${number} · contra reembolso ${o.number}`,
          userId: who.userId,
        })
      : null;
    await (this.conn.model('Payment') as Model<PaymentDoc>).create(
      [
        {
          _id,
          number,
          customerId: o.customerId,
          at: new Date(),
          amountCents: o.totals.totalCents,
          kind: 'cobro',
          method,
          reference: `Contra reembolso ${o.number} · cobrado en tanda${driver ? ` · ${driver.name}` : ''}`,
          allocations: [{ orderId: o._id, ...(o.remitoId && { remitoId: o.remitoId }), amountCents: o.totals.totalCents }],
          origin: 'pedidos',
          cashRegister: true,
          userId: new Types.ObjectId(who.userId),
          ledgerEntryId: entry?.entry._id ?? null,
        },
      ],
      { session },
    );
    await this.audit.record(who, { action: 'payment.create', entity: 'payment', entityId: String(_id), after: { number, order: o.number, amountCents: o.totals.totalCents, method } }, session);
    return _id;
  }

  // ---------- repetir ----------

  /** Borrador con los mismos productos y cantidades a precios vigentes (no se guarda). */
  async repeatDraft(id: string) {
    const o = await this.findLean(id);
    const products = await (this.conn.model('Product') as Model<ProductDoc>).find({ _id: op({ $in: o.items.map((l) => l.productId) }) }).lean<ProductDoc[]>();
    const items: (LineInput & { sku: string; name: string; variantName: string; listPriceCents: number; vatRate: number })[] = [];
    const missing: string[] = [];
    for (const l of o.items) {
      const p = products.find((x) => x._id.equals(l.productId));
      const v = p?.variants.find((x) => x._id.equals(l.variantId));
      if (!p || !v || !p.active) missing.push(`${l.name} ${l.variantName}`);
      else items.push({ productId: String(p._id), variantId: String(v._id), qty: l.qty, unitPriceCents: p.priceCents, discountPct: 0, sku: p.sku, name: p.name, variantName: v.name, listPriceCents: p.priceCents, vatRate: p.vatRate });
    }
    return { customerId: String(o.customerId), repeatOfOrderId: id, repeatOfNumber: o.number, payment: o.payment, deliveryNote: o.deliveryNote, items, missing };
  }
}

export { whoOf };

@Controller('orders')
export class OrdersController {
  constructor(private readonly service: OrdersService) {}

  @Get()
  @RequirePermission('orders.confirm')
  list(@Query(new Zod(orderFilterSchema)) q: Filter) {
    return this.service.list(q);
  }

  @Get(':id')
  @RequirePermission('orders.confirm')
  get(@Param('id') id: string) {
    return this.service.get(id);
  }

  @Post()
  @RequirePermission('orders.create')
  create(@Body(new Zod(orderCreateSchema)) body: CreateInput, @Auth() a: AuthContext, @Req() req: Request) {
    return this.service.create(body, whoOf(a, req));
  }

  @Patch(':id')
  @RequirePermission('orders.edit')
  update(@Param('id') id: string, @Body(new Zod(orderUpdateSchema)) body: UpdateInput, @Auth() a: AuthContext, @Req() req: Request) {
    return this.service.update(id, body, whoOf(a, req));
  }

  @Post(':id/confirm')
  @RequirePermission('orders.confirm')
  confirm(@Param('id') id: string, @Body(new Zod(orderConfirmSchema)) body: z.infer<typeof orderConfirmSchema>, @Auth() a: AuthContext, @Req() req: Request) {
    return this.service.confirm(id, body, whoOf(a, req));
  }

  @Post(':id/revert')
  @RequirePermission('orders.confirm')
  revert(@Param('id') id: string, @Body(new Zod(orderVersionSchema)) body: z.infer<typeof orderVersionSchema>, @Auth() a: AuthContext, @Req() req: Request) {
    return this.service.revert(id, body.version, whoOf(a, req));
  }

  @Post(':id/cancel')
  @RequirePermission('orders.edit')
  cancel(@Param('id') id: string, @Body(new Zod(orderCancelSchema)) body: z.infer<typeof orderCancelSchema>, @Auth() a: AuthContext, @Req() req: Request) {
    return this.service.cancel(id, body, whoOf(a, req));
  }

  @Post(':id/dispatch')
  @RequirePermission('orders.dispatch')
  dispatch(@Param('id') id: string, @Body(new Zod(orderDispatchSchema)) body: z.infer<typeof orderDispatchSchema>, @Auth() a: AuthContext, @Req() req: Request) {
    return this.service.dispatch(id, body, whoOf(a, req));
  }

  @Post(':id/deliver')
  @RequirePermission('orders.deliver')
  deliver(@Param('id') id: string, @Body(new Zod(orderDeliverSchema)) body: z.infer<typeof orderDeliverSchema>, @Auth() a: AuthContext, @Req() req: Request) {
    return this.service.deliver(id, body, whoOf(a, req));
  }

  @Post(':id/repeat')
  @RequirePermission('orders.create')
  repeat(@Param('id') id: string) {
    return this.service.repeatDraft(id);
  }
}
