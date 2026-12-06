import { Body, Controller, Get, Headers, Injectable, Param, Post, Query, Req } from '@nestjs/common';
import { InjectConnection, InjectModel } from '@nestjs/mongoose';
import { adjustmentCreateSchema, objectIdSchema, paymentCreateSchema, paymentMethodLabel, voidSchema, type Permission } from '@ned/shared';
import type { Request } from 'express';
import { isValidObjectId, Types, type ClientSession, type Connection, type Model } from 'mongoose';
import { z } from 'zod';
import { Auth, clientIp, RequirePermission, RequireRecentAuth, type AuthContext } from '../../common/auth-context';
import { nextNumber } from '../../common/counters';
import { op } from '../../common/db';
import { AppError, forbidden, notFound } from '../../common/errors';
import { withTransaction } from '../../common/transaction';
import { Zod } from '../../common/validation';
import { AuditService, type Actor } from '../audit/audit.service';
import { SettingsService } from '../settings/settings.service';
import { WebhooksService } from '../whatsapp/webhooks.service';
import { creditExceeded, idempotent, postLedger } from './ledger';
import type { ChargeDoc, CustomerDoc, PaymentDoc } from './models';

type PaymentInput = z.infer<typeof paymentCreateSchema>;
type AdjustmentInput = z.infer<typeof adjustmentCreateSchema>;
type Who = Actor & { userId: string; permissions: readonly Permission[] };

const TZ = 'America/Argentina/Buenos_Aires';
const todayAR = () => new Intl.DateTimeFormat('en-CA', { timeZone: TZ }).format(new Date());
const num = (prefix: string, n: number, pad: number) => `${prefix}-${String(n).padStart(pad, '0')}`;

/** Cobros (6.10), movimientos manuales (6.9) y sus anulaciones. Todo con withTransaction + postLedger. */
@Injectable()
export class AccountService {
  constructor(
    @InjectModel('Payment') private readonly payments: Model<PaymentDoc>,
    @InjectModel('Charge') private readonly charges: Model<ChargeDoc>,
    @InjectModel('Customer') private readonly customers: Model<CustomerDoc>,
    @InjectConnection() private readonly conn: Connection,
    private readonly settings: SettingsService,
    private readonly audit: AuditService,
    private readonly webhooks: WebhooksService,
  ) {}

  private async customer(id: string, session: ClientSession) {
    const c = await this.customers.findById(id, { name: 1, system: 1, balanceCents: 1, creditLimitCents: 1 }).session(session).lean<CustomerDoc>();
    if (!c) throw notFound('No existe ese cliente');
    if (c.system) throw new AppError('VALIDATION_ERROR', 400, 'Consumidor final no tiene cuenta corriente');
    return c;
  }

  /** Cobro "a cuenta" (Etapa 3). La imputación a remitos y pedidos se suma en la Etapa 5. */
  async register(input: PaymentInput, who: Who, key?: string) {
    if (input.date && input.date > todayAR()) throw new AppError('VALIDATION_ERROR', 400, 'La fecha del cobro no puede ser futura');
    const r = await this.registerTx(input, who, key);
    await this.webhooks.emit('payment.registered', { id: r.id, number: r.number, customerId: input.customerId, amountCents: input.amountCents, method: input.method });
    return r;
  }

  private registerTx(input: PaymentInput, who: Who, key?: string) {
    return idempotent(this.conn, who.userId, key, async (session) => {
      const c = await this.customer(input.customerId, session);
      const number = num('RC', await nextNumber(this.conn, 'receipt', session), 5);
      const at = input.date ? new Date(`${input.date}T12:00:00-03:00`) : new Date();
      const _id = new Types.ObjectId();
      const { entry, balanceAfterCents } = await postLedger(this.conn, session, {
        customerId: c._id,
        type: 'cobro',
        creditCents: input.amountCents,
        refType: 'payment',
        refId: _id,
        refNumber: number,
        description: [`Cobro · ${paymentMethodLabel(input.method)}`, input.reference].filter(Boolean).join(' · '),
        docDate: input.date ? at : null,
        userId: who.userId,
      });
      await this.payments.create(
        [
          {
            _id,
            number,
            customerId: c._id,
            at,
            amountCents: input.amountCents,
            kind: 'cobro',
            method: input.method,
            reference: input.reference ?? '',
            origin: 'pedidos',
            cashRegister: true,
            userId: new Types.ObjectId(who.userId),
            ledgerEntryId: entry._id,
          },
        ],
        { session },
      );
      await this.audit.record(who, { action: 'payment.create', entity: 'payment', entityId: String(_id), after: { number, customer: c.name, ...input } }, session);
      return { id: String(_id), number, balanceAfterCents };
    });
  }

  /**
   * Monto pendiente (débito) o descuento / acreditación (crédito, no entra a caja).
   * TODO(confirmar) 15.4: si además requieren NC/ND electrónica en ARCA (se suma con la Etapa 6).
   */
  adjust(input: AdjustmentInput, who: Who, key?: string) {
    return idempotent(this.conn, who.userId, key, async (session) => {
      const c = await this.customer(input.customerId, session);
      const _id = new Types.ObjectId();
      if (input.kind === 'monto_pendiente') {
        const { credit } = await this.settings.get();
        let limit: 'check' | 'skip' = 'check';
        if (input.override) {
          if (credit.overLimitPolicy === 'bloquear') throw creditExceeded({ balance: c.balanceCents, total: input.amountCents, limit: c.creditLimitCents });
          if (!who.permissions.includes('credit.override')) throw forbidden('Solo quien tiene permiso para autorizar topes puede superarlo');
          limit = 'skip';
        }
        const number = num('NDI', await nextNumber(this.conn, 'debit_note_internal', session), 4);
        const r = await postLedger(this.conn, session, {
          customerId: c._id,
          type: 'nota_debito',
          debitCents: input.amountCents,
          refType: 'charge',
          refId: _id,
          refNumber: number,
          description: `Monto pendiente · ${input.concept}`,
          userId: who.userId,
          limit,
        });
        await this.charges.create(
          [{ _id, number, customerId: c._id, at: new Date(), amountCents: input.amountCents, concept: input.concept, kind: 'monto_pendiente', userId: who.userId, ledgerEntryId: r.entry._id }],
          { session },
        );
        await this.audit.record(who, { action: 'account.charge', entity: 'charge', entityId: String(_id), after: { number, customer: c.name, ...input } }, session);
        if (r.balanceAfterCents > r.creditLimitCents) {
          await this.audit.record(
            who,
            { action: 'credit.override', entity: 'customer', entityId: String(c._id), details: { ref: number, balance: c.balanceCents, total: input.amountCents, limit: r.creditLimitCents } },
            session,
          );
        }
        return { id: String(_id), number, balanceAfterCents: r.balanceAfterCents };
      }
      const number = num('NCI', await nextNumber(this.conn, 'credit_note_internal', session), 4);
      const label = input.kind === 'descuento' ? 'Descuento' : 'Acreditación';
      const r = await postLedger(this.conn, session, {
        customerId: c._id,
        type: input.kind === 'descuento' ? 'descuento' : 'nota_credito',
        creditCents: input.amountCents,
        refType: 'payment',
        refId: _id,
        refNumber: number,
        description: `${label} · ${input.concept}`,
        userId: who.userId,
      });
      await this.payments.create(
        [
          {
            _id,
            number,
            customerId: c._id,
            at: new Date(),
            amountCents: input.amountCents,
            kind: input.kind,
            method: null,
            reference: input.concept,
            origin: 'ajuste',
            cashRegister: false,
            userId: new Types.ObjectId(who.userId),
            ledgerEntryId: r.entry._id,
          },
        ],
        { session },
      );
      await this.audit.record(who, { action: 'account.credit', entity: 'payment', entityId: String(_id), after: { number, customer: c.name, ...input } }, session);
      return { id: String(_id), number, balanceAfterCents: r.balanceAfterCents };
    });
  }

  /** Anulación (admin, documents.void + contraseña): marca el documento y agrega el contraasiento en el libro. */
  async void(id: string, reason: string, who: Who) {
    if (!isValidObjectId(id)) throw notFound('No existe ese comprobante');
    return withTransaction(this.conn, async (session) => {
      const voided = { at: new Date(), userId: new Types.ObjectId(who.userId), reason };
      const p = await this.payments.findOneAndUpdate({ _id: id, voided: null }, { $set: { voided } }, { session }).lean<PaymentDoc>();
      const ch = p ? null : await this.charges.findOneAndUpdate({ _id: id, voided: null }, { $set: { voided } }, { session }).lean<ChargeDoc>();
      const doc = p ?? ch;
      if (!doc) {
        const exists = (await this.payments.exists({ _id: id }).session(session)) || (await this.charges.exists({ _id: id }).session(session));
        throw exists ? new AppError('INVALID_STATE_TRANSITION', 409, 'Ese comprobante ya está anulado') : notFound('No existe ese comprobante');
      }
      // Cobro contra reembolso de la Etapa 4: no tiene asiento (decisión 81), así que la anulación tampoco.
      if (!doc.ledgerEntryId) {
        await this.audit.record(who, { action: 'payment.void', entity: 'payment', entityId: id, details: { number: doc.number, reason, amountCents: doc.amountCents } }, session);
        const c = await this.customers.findById(doc.customerId, { balanceCents: 1 }).session(session).lean<CustomerDoc>();
        return { id, number: doc.number, balanceAfterCents: c?.balanceCents ?? 0 };
      }
      const r = await postLedger(this.conn, session, {
        customerId: doc.customerId,
        type: 'ajuste',
        ...(p ? { debitCents: doc.amountCents } : { creditCents: doc.amountCents }),
        refType: p ? 'payment' : 'charge',
        refId: doc._id,
        refNumber: doc.number,
        description: `Anulación ${doc.number} · ${reason}`,
        reversalOf: doc.ledgerEntryId,
        userId: who.userId,
      });
      await this.audit.record(who, { action: p ? 'payment.void' : 'charge.void', entity: p ? 'payment' : 'charge', entityId: id, details: { number: doc.number, reason, amountCents: doc.amountCents } }, session);
      return { id, number: doc.number, balanceAfterCents: r.balanceAfterCents };
    });
  }

  private async names(rows: { customerId: Types.ObjectId; userId?: Types.ObjectId | null }[]) {
    const cids = [...new Set(rows.map((r) => String(r.customerId)))];
    const uids = [...new Set(rows.map((r) => r.userId).filter(Boolean).map(String))];
    const [cs, us] = await Promise.all([
      cids.length ? this.customers.find({ _id: op({ $in: cids }) }, { name: 1 }).lean<CustomerDoc[]>() : [],
      uids.length ? this.conn.model('User').find({ _id: op({ $in: uids }) }, { name: 1 }).lean<{ _id: Types.ObjectId; name: string }[]>() : [],
    ]);
    const c = new Map(cs.map((x) => [String(x._id), x.name]));
    const u = new Map(us.map((x) => [String(x._id), x.name]));
    return (r: { customerId: Types.ObjectId; userId?: Types.ObjectId | null }) => ({
      customerName: c.get(String(r.customerId)) ?? '',
      userName: r.userId ? (u.get(String(r.userId)) ?? null) : null,
    });
  }

  async listPayments(f: z.infer<typeof paymentsQuery>) {
    const q: Record<string, unknown> = { kind: 'cobro' };
    if (f.customerId) q.customerId = new Types.ObjectId(f.customerId);
    if (f.method) q.method = f.method;
    if (f.from || f.to) q.at = op({ ...(f.from && { $gte: new Date(`${f.from}T00:00:00-03:00`) }), ...(f.to && { $lte: new Date(`${f.to}T23:59:59.999-03:00`) }) });
    const rows = await this.payments.find(q).sort({ at: -1, _id: -1 }).limit(f.limit ?? 100).lean<PaymentDoc[]>();
    const last30 = await this.payments.aggregate<{ total: number }>([
      { $match: { kind: 'cobro', voided: null, at: { $gte: new Date(Date.now() - 30 * 86_400_000) } } },
      { $group: { _id: null, total: { $sum: '$amountCents' } } },
    ]);
    const n = await this.names(rows);
    return {
      items: rows.map((p) => ({ id: String(p._id), number: p.number, at: p.at, amountCents: p.amountCents, method: p.method, reference: p.reference, origin: p.origin, voided: p.voided, customerId: String(p.customerId), ...n(p) })),
      last30DaysCents: last30[0]?.total ?? 0,
    };
  }

  async listAdjustments(f: { customerId?: string; limit?: number }) {
    const q: Record<string, unknown> = f.customerId ? { customerId: new Types.ObjectId(f.customerId) } : {};
    const limit = f.limit ?? 100;
    const [credits, debits] = await Promise.all([
      this.payments.find({ ...q, kind: op({ $ne: 'cobro' }) }).sort({ at: -1 }).limit(limit).lean<PaymentDoc[]>(),
      this.charges.find(q).sort({ at: -1 }).limit(limit).lean<ChargeDoc[]>(),
    ]);
    const n = await this.names([...credits, ...debits]);
    return [
      ...credits.map((p) => ({ id: String(p._id), number: p.number, at: p.at, kind: p.kind, amountCents: p.amountCents, concept: p.reference, sign: -1, voided: p.voided, customerId: String(p.customerId), ...n(p) })),
      ...debits.map((c) => ({ id: String(c._id), number: c.number, at: c.at, kind: c.kind, amountCents: c.amountCents, concept: c.concept, sign: 1, voided: c.voided, customerId: String(c.customerId), ...n(c) })),
    ]
      .sort((a, b) => +b.at - +a.at)
      .slice(0, limit);
  }
}

const paymentsQuery = z
  .object({
    customerId: objectIdSchema.optional(),
    method: z.string().max(30).optional(),
    from: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
    to: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
    limit: z.coerce.number().int().min(1).max(500).optional(),
  })
  .strict();
const adjustmentsQuery = z.object({ customerId: objectIdSchema.optional(), limit: z.coerce.number().int().min(1).max(500).optional() }).strict();

const who = (a: AuthContext, req: Request): Who => ({ userId: a.userId, ip: clientIp(req), permissions: a.permissions });

@Controller()
export class AccountController {
  constructor(private readonly service: AccountService) {}

  @Get('payments')
  @RequirePermission('payments.register')
  payments(@Query(new Zod(paymentsQuery)) q: z.infer<typeof paymentsQuery>) {
    return this.service.listPayments(q);
  }

  @Post('payments')
  @RequirePermission('payments.register')
  register(@Body(new Zod(paymentCreateSchema)) body: PaymentInput, @Headers('idempotency-key') key: string | undefined, @Auth() a: AuthContext, @Req() req: Request) {
    return this.service.register(body, who(a, req), key);
  }

  @Post('payments/:id/void')
  @RequirePermission('documents.void')
  @RequireRecentAuth()
  voidPayment(@Param('id') id: string, @Body(new Zod(voidSchema)) body: z.infer<typeof voidSchema>, @Auth() a: AuthContext, @Req() req: Request) {
    return this.service.void(id, body.reason, who(a, req));
  }

  @Get('account-adjustments')
  @RequirePermission('account.adjust')
  adjustments(@Query(new Zod(adjustmentsQuery)) q: z.infer<typeof adjustmentsQuery>) {
    return this.service.listAdjustments(q);
  }

  @Post('account-adjustments')
  @RequirePermission('account.adjust')
  adjust(@Body(new Zod(adjustmentCreateSchema)) body: AdjustmentInput, @Headers('idempotency-key') key: string | undefined, @Auth() a: AuthContext, @Req() req: Request) {
    return this.service.adjust(body, who(a, req), key);
  }

  @Post('account-adjustments/:id/void')
  @RequirePermission('documents.void')
  @RequireRecentAuth()
  voidAdjustment(@Param('id') id: string, @Body(new Zod(voidSchema)) body: z.infer<typeof voidSchema>, @Auth() a: AuthContext, @Req() req: Request) {
    return this.service.void(id, body.reason, who(a, req));
  }
}
