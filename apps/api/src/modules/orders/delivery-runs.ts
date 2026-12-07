import { Body, Controller, Delete, Get, Injectable, Param, Patch, Post, Query, Req } from '@nestjs/common';
import { InjectConnection, InjectModel } from '@nestjs/mongoose';
import { deliveryRunCreateSchema, deliveryRunFilterSchema, deliveryRunUpdateSchema, effectivePermissions, orderVersionSchema, type Role } from '@ned/shared';
import type { Request } from 'express';
import { isValidObjectId, Types, type ClientSession, type Connection, type Model } from 'mongoose';
import type { z } from 'zod';
import { Auth, RequirePermission, type AuthContext } from '../../common/auth-context';
import { op } from '../../common/db';
import { AppError, forbidden, notFound } from '../../common/errors';
import { withTransaction } from '../../common/transaction';
import { Zod } from '../../common/validation';
import { AuditService } from '../audit/audit.service';
import { addDays, todayAR, type Who } from './lines';
import type { DeliveryRunDoc, OrderDoc } from './models';
import { FollowupsService } from '../whatsapp/followups';
import { OrdersService, whoOf } from './orders';

const conflict = () => new AppError('VERSION_CONFLICT', 409, 'Otra persona modificó esta tanda. Recargá y volvé a intentar.');

/** Tandas de reparto (5.10, 7.4). El repartidor solo ve y opera las suyas (16.3). */
@Injectable()
export class DeliveryRunsService {
  constructor(
    @InjectModel('DeliveryRun') private readonly runs: Model<DeliveryRunDoc>,
    @InjectModel('Order') private readonly orders: Model<OrderDoc>,
    @InjectConnection() private readonly conn: Connection,
    private readonly audit: AuditService,
    private readonly orderService: OrdersService,
    private readonly followups: FollowupsService,
  ) {}

  /** Quién ve qué: con `orders.dispatch` todas; con solo `orders.deliver`, las propias; sin ninguno, nada. */
  private scope(who: Who): Record<string, unknown> {
    if (who.permissions.includes('orders.dispatch')) return {};
    if (who.permissions.includes('orders.deliver')) return { driverUserId: new Types.ObjectId(who.userId) };
    throw forbidden();
  }

  /** Desde ayer en adelante, más las viejas que todavía tienen pedidos sin entregar. */
  async list(f: z.infer<typeof deliveryRunFilterSchema>, who: Who) {
    const scope = this.scope(who);
    const pendingRunIds = await this.orders.distinct('delivery.runId', { status: 'en_tanda' });
    const from = f.from ?? addDays(todayAR(), -1);
    const runs = await this.runs
      .find({ ...scope, $or: op([{ date: op({ $gte: from }) }, { _id: op({ $in: pendingRunIds }) }]) })
      .sort({ date: 1, windowFrom: 1 })
      .lean<DeliveryRunDoc[]>();
    return this.views(runs);
  }

  async get(id: string, who: Who) {
    const run = isValidObjectId(id) ? await this.runs.findOne({ _id: id, ...this.scope(who) }).lean<DeliveryRunDoc>() : null;
    if (!run) throw notFound('No existe esa tanda');
    return (await this.views([run]))[0]!;
  }

  private async views(runs: DeliveryRunDoc[]) {
    const ids = runs.map((r) => r._id);
    const orders = ids.length ? await this.orders.find({ 'delivery.runId': op({ $in: ids }), status: op({ $in: ['en_tanda', 'entregado'] }) }).sort({ number: 1 }).lean<OrderDoc[]>() : [];
    const views = await this.orderService.views(orders);
    const drivers = await this.conn
      .model('User')
      .find({ _id: op({ $in: runs.map((r) => r.driverUserId).filter(Boolean) }) }, { name: 1 })
      .lean<{ _id: Types.ObjectId; name: string }[]>();
    const dn = new Map(drivers.map((d) => [String(d._id), d.name]));
    return runs.map((r) => {
      const os = views.filter((o) => o.delivery.runId === String(r._id));
      const pending = os.filter((o) => o.status === 'en_tanda');
      return {
        id: String(r._id),
        date: r.date,
        windowFrom: r.windowFrom,
        windowTo: r.windowTo,
        driverUserId: r.driverUserId ? String(r.driverUserId) : null,
        driverName: r.driverUserId ? (dn.get(String(r.driverUserId)) ?? null) : null,
        capacity: r.capacity,
        departedAt: r.departedAt,
        pending: pending.length,
        delivered: os.length - pending.length,
        // 7.4: total a cobrar contra reembolso de lo que falta entregar.
        codPendingCents: pending.filter((o) => o.payment.method === 'contra_reembolso').reduce((a, o) => a + o.totals.totalCents, 0),
        orders: os,
        version: r.version,
      };
    });
  }

  /** Repartidores: usuarios activos (no admin) que pueden registrar entregas. */
  async drivers() {
    const users = await this.conn.model('User').find({ active: true, role: op({ $in: ['reparto', 'deposito', 'ventas'] }) }, { name: 1, role: 1, permissions: 1 }).lean<{ _id: Types.ObjectId; name: string; role: Role; permissions: string[] }[]>();
    return users.filter((u) => effectivePermissions(u.role, u.permissions).includes('orders.deliver')).map((u) => ({ id: String(u._id), name: u.name, role: u.role }));
  }

  private async assertDriver(id: string | null | undefined, session: ClientSession) {
    if (!id) return null;
    const u = await this.conn.model('User').findById(id, { role: 1, permissions: 1, active: 1 }).session(session).lean<{ role: Role; permissions: string[]; active: boolean }>();
    if (!u?.active || !effectivePermissions(u.role, u.permissions).includes('orders.deliver')) throw new AppError('VALIDATION_ERROR', 400, 'Ese usuario no puede hacer repartos.');
    return new Types.ObjectId(id);
  }

  async create(input: z.infer<typeof deliveryRunCreateSchema>, who: Who) {
    const id = await withTransaction(this.conn, async (session) => {
      const driverUserId = await this.assertDriver(input.driverUserId, session);
      const [r] = await this.runs.create([{ ...input, driverUserId, createdBy: who.userId, updatedBy: who.userId }], { session });
      await this.audit.record(who, { action: 'deliveryRun.create', entity: 'deliveryRun', entityId: String(r!._id), after: input }, session);
      return String(r!._id);
    });
    return this.get(id, who);
  }

  async update(id: string, input: z.infer<typeof deliveryRunUpdateSchema>, who: Who) {
    await withTransaction(this.conn, async (session) => {
      const r = await this.find(id, session);
      if (r.version !== input.version) throw conflict();
      if (r.departedAt) throw new AppError('INVALID_STATE_TRANSITION', 409, 'La tanda ya salió: no se cambia.');
      const { version: _, ...data } = input;
      const driverUserId = await this.assertDriver(data.driverUserId, session);
      const res = await this.runs.updateOne({ _id: r._id, version: r.version }, { $set: { ...data, driverUserId, updatedBy: who.userId }, $inc: { version: 1 } }, { session });
      if (res.modifiedCount !== 1) throw conflict();
      // La franja de la tanda viaja con cada pedido para medir el cumplimiento.
      await this.orders.updateMany({ 'delivery.runId': r._id, status: 'en_tanda' }, { $set: { 'delivery.windowFrom': data.windowFrom, 'delivery.windowTo': data.windowTo } }, { session });
      await this.audit.record(who, { action: 'deliveryRun.update', entity: 'deliveryRun', entityId: id, before: { date: r.date, windowFrom: r.windowFrom, windowTo: r.windowTo, capacity: r.capacity }, after: data }, session);
    });
    return this.get(id, who);
  }

  async remove(id: string, who: Who) {
    await withTransaction(this.conn, async (session) => {
      const r = await this.find(id, session);
      if (await this.orders.exists({ 'delivery.runId': r._id, status: op({ $in: ['en_tanda', 'entregado'] }) }).session(session)) {
        throw new AppError('IN_USE', 409, 'La tanda tiene pedidos: movelos a otra tanda antes de borrarla.');
      }
      await this.runs.deleteOne({ _id: r._id }, { session });
      await this.audit.record(who, { action: 'deliveryRun.delete', entity: 'deliveryRun', entityId: id, before: { date: r.date, windowFrom: r.windowFrom, windowTo: r.windowTo } }, session);
    });
  }

  /** Registra la salida (7.4). La hora viaja a cada pedido pendiente. */
  async depart(id: string, version: number, who: Who) {
    await withTransaction(this.conn, async (session) => {
      const r = await this.find(id, session);
      if (who.role === 'reparto' && String(r.driverUserId) !== who.userId) throw notFound('No existe esa tanda');
      if (r.version !== version) throw conflict();
      if (r.departedAt) throw new AppError('INVALID_STATE_TRANSITION', 409, 'La tanda ya tiene registrada la salida.');
      if (!(await this.orders.exists({ 'delivery.runId': r._id, status: 'en_tanda' }).session(session))) {
        throw new AppError('INVALID_STATE_TRANSITION', 409, 'La tanda no tiene pedidos para entregar.');
      }
      const at = new Date();
      await this.runs.updateOne({ _id: r._id, version: r.version }, { $set: { departedAt: at, updatedBy: who.userId }, $inc: { version: 1 } }, { session });
      await this.orders.updateMany(
        { 'delivery.runId': r._id, status: 'en_tanda' },
        { $set: { 'delivery.departedAt': at }, $inc: { version: 1 }, $push: { events: { at, userId: new Types.ObjectId(who.userId), type: 'departed' } } },
        { session },
      );
      await this.audit.record(who, { action: 'deliveryRun.depart', entity: 'deliveryRun', entityId: id, details: { date: r.date, window: `${r.windowFrom}–${r.windowTo}` } }, session);
    });
    // Aviso "pedido en camino" por WhatsApp (10.4), después del commit.
    await this.followups.runDeparted(id);
    return this.get(id, who);
  }

  private async find(id: string, session: ClientSession) {
    const r = isValidObjectId(id) ? await this.runs.findById(id).session(session).lean<DeliveryRunDoc>() : null;
    if (!r) throw notFound('No existe esa tanda');
    return r;
  }
}

@Controller('delivery-runs')
export class DeliveryRunsController {
  constructor(private readonly service: DeliveryRunsService) {}

  // Lectura: con orders.dispatch se ven todas; con orders.deliver, solo las propias (lo resuelve el servicio).
  @Get()
  list(@Query(new Zod(deliveryRunFilterSchema)) q: z.infer<typeof deliveryRunFilterSchema>, @Auth() a: AuthContext, @Req() req: Request) {
    return this.service.list(q, whoOf(a, req));
  }

  @Get('drivers')
  @RequirePermission('orders.dispatch')
  drivers() {
    return this.service.drivers();
  }

  @Get(':id')
  get(@Param('id') id: string, @Auth() a: AuthContext, @Req() req: Request) {
    return this.service.get(id, whoOf(a, req));
  }

  @Post()
  @RequirePermission('orders.dispatch')
  create(@Body(new Zod(deliveryRunCreateSchema)) body: z.infer<typeof deliveryRunCreateSchema>, @Auth() a: AuthContext, @Req() req: Request) {
    return this.service.create(body, whoOf(a, req));
  }

  @Patch(':id')
  @RequirePermission('orders.dispatch')
  update(@Param('id') id: string, @Body(new Zod(deliveryRunUpdateSchema)) body: z.infer<typeof deliveryRunUpdateSchema>, @Auth() a: AuthContext, @Req() req: Request) {
    return this.service.update(id, body, whoOf(a, req));
  }

  @Delete(':id')
  @RequirePermission('orders.dispatch')
  async remove(@Param('id') id: string, @Auth() a: AuthContext, @Req() req: Request) {
    await this.service.remove(id, whoOf(a, req));
    return { ok: true };
  }

  @Post(':id/depart')
  @RequirePermission('orders.deliver')
  depart(@Param('id') id: string, @Body(new Zod(orderVersionSchema)) body: z.infer<typeof orderVersionSchema>, @Auth() a: AuthContext, @Req() req: Request) {
    return this.service.depart(id, body.version, whoOf(a, req));
  }
}
