import { Body, Controller, Get, Injectable, Logger, Param, Patch, Post, Query, Req } from '@nestjs/common';
import { InjectModel } from '@nestjs/mongoose';
import { formatARS, proofResolveSchema } from '@ned/shared';
import type { Request } from 'express';
import { isValidObjectId, Types, type Model } from 'mongoose';
import type { z } from 'zod';
import { Auth, clientIp, RequirePermission, type AuthContext } from '../../common/auth-context';
import { op } from '../../common/db';
import { AppError, notFound } from '../../common/errors';
import { Zod } from '../../common/validation';
import { AuditService } from '../audit/audit.service';
import type { CustomerDoc } from '../customers/models';
import { FilesService } from '../files/files.service';
import type { ProductDoc } from '../inventory/models';
import type { DeliveryRunDoc, OrderDoc } from '../orders/models';
import type { RestockAlertDoc, TransferProofDoc } from './models';
import { WhatsappService } from './whatsapp.service';

/**
 * Avisos por WhatsApp a los clientes (10.4) y lo que deja el agente para que resuelva una persona:
 * comprobantes de transferencia (Cobranzas) y avisos de reposición (Reposición → Clientes esperando).
 * Los avisos nunca hacen fallar la operación que los origina.
 */
@Injectable()
export class FollowupsService {
  private readonly log = new Logger('Avisos');

  constructor(
    @InjectModel('Order') private readonly orders: Model<OrderDoc>,
    @InjectModel('DeliveryRun') private readonly runs: Model<DeliveryRunDoc>,
    @InjectModel('Customer') private readonly customers: Model<CustomerDoc>,
    @InjectModel('Product') private readonly products: Model<ProductDoc>,
    @InjectModel('RestockAlert') private readonly alerts: Model<RestockAlertDoc>,
    @InjectModel('TransferProof') private readonly proofs: Model<TransferProofDoc>,
    private readonly wa: WhatsappService,
    private readonly files: FilesService,
    private readonly audit: AuditService,
  ) {}

  private async safe(what: string, fn: () => Promise<unknown>) {
    try {
      await fn();
    } catch (e) {
      this.log.warn(`${what}: ${(e as Error).message}`);
    }
  }

  // TODO(confirmar) 10.4: hoy se avisa solo de los pedidos que entraron por WhatsApp.
  async orderConfirmed(orderId: string) {
    await this.safe('Aviso de pedido confirmado', async () => {
      const o = await this.orders.findById(orderId).lean<OrderDoc>();
      if (!o || o.source !== 'whatsapp') return;
      const c = await this.customers.findById(o.customerId, { name: 1 }).lean<CustomerDoc>();
      const total = formatARS(o.totals.totalCents);
      await this.wa.notifyCustomer(o.customerId, { text: `¡Hola ${c?.name ?? ''}! Confirmamos tu pedido ${o.number} por ${total}. Te avisamos cuando salga para entregar.`, template: 'orderConfirmed', params: [c?.name ?? '', o.number, total] });
    });
  }

  async runDeparted(runId: string) {
    await this.safe('Aviso de pedido en camino', async () => {
      const r = await this.runs.findById(runId).lean<DeliveryRunDoc>();
      if (!r) return;
      const os = await this.orders.find({ 'delivery.runId': r._id, status: 'en_tanda', source: 'whatsapp' }).lean<OrderDoc[]>();
      for (const o of os) {
        const c = await this.customers.findById(o.customerId, { name: 1 }).lean<CustomerDoc>();
        await this.wa.notifyCustomer(o.customerId, { text: `¡Hola ${c?.name ?? ''}! Tu pedido ${o.number} salió para entregar (franja ${r.windowFrom} a ${r.windowTo}).`, template: 'orderDispatched', params: [c?.name ?? '', o.number] });
      }
    });
  }

  /** Al ingresar mercadería: avisa a los clientes que esperaban esas variantes (10.3). */
  async restockArrived(variantIds: Types.ObjectId[]) {
    await this.safe('Aviso de reposición', async () => {
      const pending = await this.alerts.find({ variantId: op({ $in: variantIds }), status: 'pendiente' }).lean();
      for (const a of pending) {
        const p = await this.products.findById(a.productId, { name: 1, variants: 1 }).lean<ProductDoc>();
        const v = p?.variants.find((x) => String(x._id) === String(a.variantId));
        if (!p || !v || v.stock <= 0) continue;
        const c = await this.customers.findById(a.customerId, { name: 1 }).lean<CustomerDoc>();
        const item = `${p.name} ${v.name}`;
        const r = await this.wa.notifyCustomer(a.customerId, { text: `¡Hola ${c?.name ?? ''}! Ya ingresó ${item}. ¿Querés que te lo separemos?`, template: 'restockAvailable', params: [c?.name ?? '', item] });
        if (r.queued) await this.alerts.updateOne({ _id: a._id }, { $set: { status: 'avisado', notifiedAt: new Date() } });
      }
    });
  }

  // ---------- comprobantes de transferencia (Cobranzas) ----------

  async listProofs(status: string | undefined) {
    const q: Record<string, unknown> = {};
    if (status) q.status = status;
    const rows = await this.proofs.find(q).sort({ createdAt: -1 }).limit(100).lean();
    const [cs, os] = await Promise.all([
      this.customers.find({ _id: op({ $in: rows.map((r) => r.customerId) }) }, { name: 1, code: 1 }).lean<CustomerDoc[]>(),
      this.orders.find({ _id: op({ $in: rows.map((r) => r.orderId).filter(Boolean) }) }, { number: 1, totals: 1 }).lean<OrderDoc[]>(),
    ]);
    return rows.map((r) => {
      const c = cs.find((x) => String(x._id) === String(r.customerId));
      const o = r.orderId ? os.find((x) => String(x._id) === String(r.orderId)) : undefined;
      return {
        id: String(r._id),
        customer: c ? { id: String(c._id), name: c.name, code: c.code } : null,
        order: o ? { id: String(o._id), number: o.number, totalCents: o.totals.totalCents } : null,
        conversationId: r.conversationId ? String(r.conversationId) : null,
        fileUrl: r.fileId ? this.files.signedUrl(r.fileId) : null,
        status: r.status,
        paymentId: r.paymentId ? String(r.paymentId) : null,
        note: r.note,
        createdAt: r.createdAt,
        resolvedAt: r.resolvedAt,
      };
    });
  }

  async resolveProof(id: string, input: z.infer<typeof proofResolveSchema>, who: { userId: string; ip?: string }) {
    const p = isValidObjectId(id) ? await this.proofs.findById(id).lean() : null;
    if (!p) throw notFound('No existe ese comprobante');
    if (p.status !== 'pendiente') throw new AppError('INVALID_STATE_TRANSITION', 409, 'Ese comprobante ya se resolvió.');
    if (input.paymentId && !(await this.proofs.db.model('Payment').exists({ _id: input.paymentId, customerId: p.customerId }))) throw new AppError('VALIDATION_ERROR', 400, 'Ese cobro no es de este cliente.');
    await this.proofs.updateOne(
      { _id: p._id, status: 'pendiente' },
      { $set: { status: input.status, paymentId: input.paymentId ? new Types.ObjectId(input.paymentId) : null, note: input.note ?? '', resolvedBy: new Types.ObjectId(who.userId), resolvedAt: new Date() } },
    );
    await this.audit.record(who, { action: `transfer_proof.${input.status}`, entity: 'transferProof', entityId: id, details: { paymentId: input.paymentId ?? null } });
    return (await this.listProofs(undefined)).find((x) => x.id === id);
  }

  // ---------- avisos de reposición (Clientes esperando) ----------

  async listAlerts() {
    const rows = await this.alerts.find({ status: 'pendiente' }).sort({ createdAt: 1 }).lean();
    const [cs, ps] = await Promise.all([
      this.customers.find({ _id: op({ $in: rows.map((r) => r.customerId) }) }, { name: 1, code: 1 }).lean<CustomerDoc[]>(),
      this.products.find({ _id: op({ $in: rows.map((r) => r.productId) }) }, { sku: 1, name: 1, variants: 1 }).lean<ProductDoc[]>(),
    ]);
    return rows.map((r) => {
      const p = ps.find((x) => String(x._id) === String(r.productId));
      const v = p?.variants.find((x) => String(x._id) === String(r.variantId));
      const c = cs.find((x) => String(x._id) === String(r.customerId));
      return { id: String(r._id), product: p ? { id: String(p._id), sku: p.sku, name: p.name } : null, variant: v ? { id: String(v._id), name: v.name, stock: v.stock } : null, customer: c ? { id: String(c._id), name: c.name, code: c.code } : null, createdAt: r.createdAt };
    });
  }

  async cancelAlert(id: string, who: { userId: string; ip?: string }) {
    const r = isValidObjectId(id) ? await this.alerts.findOneAndUpdate({ _id: id, status: 'pendiente' }, { $set: { status: 'cancelado' } }) : null;
    if (!r) throw notFound('No existe ese aviso');
    await this.audit.record(who, { action: 'restock_alert.cancel', entity: 'restockAlert', entityId: id });
    return { ok: true };
  }
}

@Controller()
export class FollowupsController {
  constructor(private readonly f: FollowupsService) {}

  @Get('transfer-proofs')
  @RequirePermission('payments.register')
  proofs(@Query('status') status?: string) {
    if (status && !['pendiente', 'confirmado', 'descartado'].includes(status)) throw new AppError('VALIDATION_ERROR', 400, 'Estado inválido');
    return this.f.listProofs(status);
  }

  @Patch('transfer-proofs/:id')
  @RequirePermission('payments.register')
  resolve(@Param('id') id: string, @Body(new Zod(proofResolveSchema)) body: z.infer<typeof proofResolveSchema>, @Auth() a: AuthContext, @Req() req: Request) {
    return this.f.resolveProof(id, body, { userId: a.userId, ip: clientIp(req) });
  }

  @Get('restock-alerts')
  @RequirePermission('purchasing.manage')
  alerts() {
    return this.f.listAlerts();
  }

  @Post('restock-alerts/:id/cancel')
  @RequirePermission('purchasing.manage')
  cancel(@Param('id') id: string, @Auth() a: AuthContext, @Req() req: Request) {
    return this.f.cancelAlert(id, { userId: a.userId, ip: clientIp(req) });
  }
}
