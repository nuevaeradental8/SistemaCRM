import { Body, Controller, Get, Headers, Injectable, Logger, Param, Post, Query, Req, Res, type OnModuleInit } from '@nestjs/common';
import { InjectConnection, InjectModel } from '@nestjs/mongoose';
import {
  ARCA_VAT_ID,
  CBTE_TIPO,
  circuloPeriodSchema,
  circuloSurchargeNet,
  docSendSchema,
  firstPeriod,
  addMonths,
  formatInvoiceNumber,
  installmentsOf,
  invoiceFilterSchema,
  invoiceFromRemitosSchema,
  invoiceManualSchema,
  invoiceTotals,
  invoiceTypeLabel,
  invoiceVoidSchema,
  IVA_CONDITION_ID,
  manualAuthorizationSchema,
  receptorDoc,
  applyDiscount,
  vatOf,
  type InvoiceLine,
  type InvoiceType,
  type Letter,
} from '@ned/shared';
import type { Request, Response } from 'express';
import { isValidObjectId, Types, type ClientSession, type Connection, type Model } from 'mongoose';
import type { z } from 'zod';
import { Auth, RequirePermission, RequireRecentAuth, type AuthContext } from '../../common/auth-context';
import { op } from '../../common/db';
import { AppError, notFound } from '../../common/errors';
import { withTransaction } from '../../common/transaction';
import { Zod } from '../../common/validation';
import { AuditService } from '../audit/audit.service';
import { idempotent, postLedger } from '../customers/ledger';
import type { CustomerDoc } from '../customers/models';
import { FilesService } from '../files/files.service';
import { JobsService } from '../jobs/jobs.service';
import { MailService } from '../mail/mail.service';
import { todayAR, whoOf, type Who } from '../orders/lines';
import type { LineItemDoc } from '../orders/models';
import { SettingsService } from '../settings/settings.service';
import { WebhooksService } from '../whatsapp/webhooks.service';
import { WhatsappService } from '../whatsapp/whatsapp.service';
import type { SettingsData } from '../settings/settings.model';
import type { RemitoDoc } from '../billing/models';
import { dateAR, invoiceDocData, renderDoc } from '../billing/pdf';
import { issuerSnapshot, partySnapshot, sendPdf } from '../billing/remitos';
import * as arca from '../arca/client';
import { ArcaService, notify } from './arca.service';
import type { CirculoInstallmentDoc, InvoiceDoc } from './models';

const conflict = () => new AppError('VERSION_CONFLICT', 409, 'Otra persona modificó esta factura. Recargá y volvé a intentar.');
const badState = (msg: string) => new AppError('INVALID_STATE_TRANSITION', 409, msg);
const alreadyInvoiced = () => new AppError('ALREADY_INVOICED', 409, 'Alguno de los remitos ya está facturado o anulado. Recargá la lista.');
/** 9.3.6: reintentos con espera creciente; después queda en "error" con el botón Reintentar. */
const RETRY_DELAYS_MS = [5_000, 30_000, 120_000, 600_000, 1_800_000];
const JOB = 'arca.requestCae';

interface Draft {
  type: InvoiceType;
  letter: Letter;
  customer: CustomerDoc;
  lines: InvoiceLine[];
  discountPct: number;
  payment: z.infer<typeof invoiceFromRemitosSchema>['payment'];
  surchargeBps: number;
  remitos: RemitoDoc[];
  manualInvoice: boolean;
  forceManual: boolean;
  receptorDocument: string;
  partyOverride?: InvoiceDoc['customer'];
  associatedInvoiceId?: Types.ObjectId;
  returnId?: Types.ObjectId;
}

/** Facturación electrónica (6.7, 6.8, 9). La factura se arma en una transacción; el CAE se pide después, en la cola. */
@Injectable()
export class InvoicesService implements OnModuleInit {
  private readonly log = new Logger('Invoices');

  constructor(
    @InjectModel('Invoice') private readonly invoices: Model<InvoiceDoc>,
    @InjectModel('Remito') private readonly remitos: Model<RemitoDoc>,
    @InjectModel('Customer') private readonly customers: Model<CustomerDoc>,
    @InjectModel('CirculoInstallment') private readonly installments: Model<CirculoInstallmentDoc>,
    @InjectConnection() private readonly conn: Connection,
    private readonly settings: SettingsService,
    private readonly audit: AuditService,
    private readonly jobs: JobsService,
    private readonly arca: ArcaService,
    private readonly files: FilesService,
    private readonly mail: MailService,
    private readonly wa: WhatsappService,
    private readonly webhooks: WebhooksService,
  ) {}

  onModuleInit() {
    // Uno a la vez: nunca se piden dos números al mismo tiempo (9.3.1).
    this.jobs.define(JOB, (d) => this.processCae(String(d.invoiceId)), { concurrency: 1 });
  }

  private async find(id: string, session?: ClientSession) {
    const i = isValidObjectId(id) ? await this.invoices.findById(id).session(session ?? null).lean<InvoiceDoc>() : null;
    if (!i) throw notFound('No existe esa factura');
    return i;
  }

  // ---------- armado ----------

  private async customerFor(id: string, session: ClientSession) {
    const c = isValidObjectId(id) ? await this.customers.findById(id).session(session).lean<CustomerDoc>() : null;
    if (!c) throw notFound('No existe ese cliente');
    return c;
  }

  private checkLetterAndPayment(c: CustomerDoc, letter: Letter, payment: Draft['payment']) {
    if (c.system && letter === 'A') throw new AppError('VALIDATION_ERROR', 400, 'A consumidor final se le emite factura B.');
    if (payment.method === 'circulo' && !c.circulo?.member) throw new AppError('VALIDATION_ERROR', 400, 'Solo los socios del Círculo pagan por Círculo.');
    if (c.system && payment.method === 'cuenta_corriente') throw new AppError('VALIDATION_ERROR', 400, 'Consumidor final no tiene cuenta corriente.');
  }

  /** Renglones desde los remitos: el neto de cada renglón ya trae el descuento general del remito. */
  private linesFromRemitos(rs: RemitoDoc[]): InvoiceLine[] {
    return rs.flatMap((r) =>
      (r.items as LineItemDoc[]).map((l) => ({
        description: `${l.name} — ${l.variantName}${l.discountPct ? ` (desc. ${l.discountPct}%)` : ''}`,
        sku: l.sku,
        qty: l.qty,
        unitPriceCents: l.unitPriceCents,
        netCents: applyDiscount(l.lineNetCents, r.discountPct),
        vatRate: l.vatRate,
        kind: 'item' as const,
      })),
    );
  }

  /** 6.7 Facturar remitos (uno o varios) dentro de la transacción que recibe. También la usa el mostrador. */
  async fromRemitosInTx(session: ClientSession, input: z.infer<typeof invoiceFromRemitosSchema>, who: Who) {
    const s = await this.settings.get();
    const c = await this.customerFor(input.customerId, session);
    this.checkLetterAndPayment(c, input.letter, input.payment);
    const ids = [...new Set(input.remitoIds)].map((x) => new Types.ObjectId(x));
    const rs = await this.remitos.find({ _id: op({ $in: ids }) }).session(session).lean<RemitoDoc[]>();
    if (rs.length !== ids.length) throw notFound('No existe alguno de los remitos');
    if (rs.some((r) => !r.customerId.equals(c._id))) throw new AppError('VALIDATION_ERROR', 400, 'Todos los remitos tienen que ser del mismo cliente.');
    if (rs.some((r) => r.invoiceId || r.voided)) throw alreadyInvoiced();
    rs.sort((a, b) => a.number - b.number);
    const buyer = c.system ? rs.find((r) => r.customer.cuit) : undefined;
    return this.insert(
      session,
      {
        type: 'factura',
        letter: input.letter,
        customer: c,
        lines: this.linesFromRemitos(rs),
        discountPct: input.discountPct,
        payment: input.payment,
        surchargeBps: input.payment.method === 'circulo' ? s.circulo.surcharges[String(input.payment.installments) as '1' | '3' | '6'] : 0,
        remitos: rs,
        manualInvoice: false,
        forceManual: !!input.manual,
        receptorDocument: c.system ? (buyer?.customer.cuit ?? '') : (c.cuit ?? ''),
        partyOverride: buyer?.customer,
      },
      who,
      s,
    );
  }

  private async insert(session: ClientSession, d: Draft, who: Who, s: SettingsData) {
    const lines = [...d.lines];
    if (d.surchargeBps > 0) {
      const base = invoiceTotals(lines, d.discountPct).netCents;
      const net = circuloSurchargeNet(base, d.surchargeBps);
      // TODO(confirmar) 15.5: el recargo del Círculo va como renglón gravado a la alícuota general.
      if (net > 0) lines.push({ description: `Recargo financiación Círculo · ${d.payment.installments} cuotas`, sku: 'REC-CIRC', qty: 1, unitPriceCents: net, netCents: net, vatRate: s.sales.defaultVatRate, kind: 'surcharge' });
    }
    const totals = invoiceTotals(lines, d.discountPct);
    const installments = d.payment.method === 'circulo' ? (d.payment.installments ?? 1) : 1;
    const manual = d.forceManual || s.arca.mode === 'manual';
    const pointOfSale = manual ? s.arca.manualPointOfSale : s.arca.pointOfSale;
    const _id = new Types.ObjectId();
    const reserved = d.remitos.length
      ? await this.remitos.updateMany({ _id: op({ $in: d.remitos.map((r) => r._id) }), invoiceId: null, voided: null }, { $set: { invoiceId: _id, invoiceDecision: 'facturar' }, $inc: { version: 1 } }, { session })
      : null;
    if (reserved && reserved.modifiedCount !== d.remitos.length) throw alreadyInvoiced();
    const orderIds = d.remitos.flatMap((r) => r.orderIds);
    if (orderIds.length) await this.conn.model('Order').updateMany({ _id: op({ $in: orderIds }) }, { $set: { invoiceId: _id, invoiceDecision: 'facturar' }, $inc: { version: 1 } }, { session });
    const doc = {
      _id,
      type: d.type,
      letter: d.letter,
      cbteTipo: CBTE_TIPO[d.type][d.letter],
      pointOfSale,
      number: null,
      formatted: formatInvoiceNumber(pointOfSale, null),
      customerId: d.customer._id,
      remitoIds: d.remitos.map((r) => r._id),
      remitoNumbers: d.remitos.map((r) => r.formatted),
      orderIds,
      manual: d.manualInvoice,
      lines,
      discountPct: d.discountPct,
      totals,
      payment: { method: d.payment.method, installments, installmentCents: installmentsOf(totals.totalCents, installments)[0]!, surchargeBps: d.surchargeBps },
      receptor: { ...receptorDoc(d.receptorDocument), condIvaId: IVA_CONDITION_ID[d.customer.ivaCondition] ?? 5 },
      arca: { status: manual ? ('pendiente_manual' as const) : ('pendiente' as const), source: manual ? ('manual' as const) : ('webservice' as const), env: s.arca.env, cae: null, caeExpiry: null, cbteDate: null, requestedAt: null, attempts: 0, attemptNumber: null, observations: [] },
      associatedInvoiceId: d.associatedInvoiceId ?? null,
      returnId: d.returnId ?? null,
      issuedAt: new Date(),
      issuer: { ...issuerSnapshot(s, 'factura'), arcaCuit: s.arca.cuit || s.business.cuit || '' },
      customer: d.partyOverride ?? partySnapshot(d.customer),
      userId: new Types.ObjectId(who.userId),
    };
    await this.invoices.create([doc], { session });
    await this.audit.record(
      who,
      { action: `invoice.create`, entity: 'invoice', entityId: String(_id), after: { type: d.type, letter: d.letter, customer: d.customer.name, totalCents: totals.totalCents, remitos: doc.remitoNumbers, mode: manual ? 'manual' : 'webservice' } },
      session,
    );
    return { id: String(_id), status: doc.arca.status };
  }

  async fromRemitos(input: z.infer<typeof invoiceFromRemitosSchema>, key: string | undefined, who: Who) {
    const r = await idempotent(this.conn, who.userId, key, (session) => this.fromRemitosInTx(session, input, who));
    await this.enqueue(r.id, r.status);
    return this.get(r.id);
  }

  /** 6.8 Factura manual: renglones libres; al autorizarse genera el `charge` y el débito. */
  async manualInvoice(input: z.infer<typeof invoiceManualSchema>, key: string | undefined, who: Who) {
    const r = await idempotent(this.conn, who.userId, key, async (session) => {
      const s = await this.settings.get();
      const c = await this.customerFor(input.customerId, session);
      this.checkLetterAndPayment(c, input.letter, input.payment);
      const lines: InvoiceLine[] = input.lines.map((l) => ({ description: l.description, sku: '', qty: l.qty, unitPriceCents: l.unitPriceCents, netCents: l.qty * l.unitPriceCents, vatRate: l.vatRate, kind: 'item' }));
      return this.insert(
        session,
        {
          type: 'factura',
          letter: input.letter,
          customer: c,
          lines,
          discountPct: 0,
          payment: input.payment,
          surchargeBps: input.payment.method === 'circulo' ? s.circulo.surcharges[String(input.payment.installments) as '1' | '3' | '6'] : 0,
          remitos: [],
          manualInvoice: true,
          forceManual: !!input.manual,
          receptorDocument: c.cuit ?? '',
        },
        who,
        s,
      );
    });
    await this.enqueue(r.id, r.status);
    return this.get(r.id);
  }

  /** Después del commit: pide el CAE (las pendientes de carga manual no se encolan). */
  async enqueue(id: string, status: string) {
    if (status === 'pendiente') await this.jobs.now(JOB, { invoiceId: id });
  }

  // ---------- 9.3 pedido de CAE [CRÍTICO] ----------

  private caeRequest(i: InvoiceDoc, number: number, date: string, assoc: InvoiceDoc | null): arca.CaeRequest {
    return {
      pointOfSale: i.pointOfSale,
      cbteTipo: i.cbteTipo,
      number,
      date,
      docTipo: i.receptor.docTipo,
      docNro: i.receptor.docNro,
      condIvaId: i.receptor.condIvaId,
      netCents: i.totals.netCents,
      vatCents: i.totals.vatCents,
      totalCents: i.totals.totalCents,
      vat: i.totals.vat.map((v) => ({ id: ARCA_VAT_ID[v.rate] ?? 5, baseCents: v.baseCents, vatCents: v.vatCents })),
      associated: assoc && assoc.number ? { cbteTipo: assoc.cbteTipo, pointOfSale: assoc.pointOfSale, number: assoc.number, cuit: i.issuer.arcaCuit, date: assoc.arca.cbteDate ?? date } : null,
    };
  }

  private async setArca(id: Types.ObjectId, set: Record<string, unknown>) {
    await this.invoices.updateOne({ _id: id }, { $set: Object.fromEntries(Object.entries(set).map(([k, v]) => [`arca.${k}`, v])), $inc: { version: 1 } });
  }

  /**
   * Trabajo `arca.requestCae`:
   * 1. si hay un número pedido sin respuesta, se consulta antes de reintentar (no se duplica);
   * 2. último autorizado + 1, que se guarda ANTES de pedirlo;
   * 3. FECAESolicitar: aprobado → autorizar; rechazado → observaciones; sin respuesta → reintento con espera.
   */
  async processCae(id: string) {
    const i = await this.invoices.findById(id).lean<InvoiceDoc>();
    if (!i || i.arca.status !== 'pendiente') return;
    const date = todayAR().replace(/-/g, '');
    try {
      const { env, cuit, creds } = await this.arca.credentials();
      if (i.arca.attemptNumber) {
        const found = await arca.consult(env, creds, cuit, i.pointOfSale, i.cbteTipo, i.arca.attemptNumber);
        if (found && found.totalCents === i.totals.totalCents && found.docNro === i.receptor.docNro) {
          return await this.authorize(i._id, { number: i.arca.attemptNumber, cae: found.cae, caeExpiry: fmtArcaDate(found.caeExpiry), cbteDate: found.date, source: 'webservice' });
        }
        await this.setArca(i._id, { attemptNumber: null });
      }
      const assoc = i.associatedInvoiceId ? await this.invoices.findById(i.associatedInvoiceId).lean<InvoiceDoc>() : null;
      const number = (await arca.lastAuthorized(env, creds, cuit, i.pointOfSale, i.cbteTipo)) + 1;
      await this.setArca(i._id, { attemptNumber: number, requestedAt: new Date(), attempts: i.arca.attempts + 1 });
      const r = await arca.requestCae(env, creds, cuit, this.caeRequest(i, number, date, assoc));
      if (r.result === 'A') return await this.authorize(i._id, { number, cae: r.cae, caeExpiry: fmtArcaDate(r.caeExpiry), cbteDate: date, source: 'webservice', observations: r.observations });
      await this.setArca(i._id, { status: 'rechazado', attemptNumber: null, observations: r.observations });
      await this.caeProblem(i, `ARCA rechazó ${invoiceTypeLabel(i.type)} ${i.letter} de ${i.customer.name}: ${r.observations.join(' · ')}`);
    } catch (e) {
      if (e instanceof arca.ArcaNetworkError) {
        const attempts = i.arca.attempts + 1;
        const delay = RETRY_DELAYS_MS[attempts - 1];
        if (delay === undefined) {
          await this.setArca(i._id, { status: 'error', attempts, observations: [e.message] });
          await this.caeProblem(i, `No se pudo obtener el CAE de ${invoiceTypeLabel(i.type)} ${i.letter} de ${i.customer.name} después de ${attempts} intentos: ${e.message}`);
        } else {
          await this.setArca(i._id, { attempts, observations: [`${e.message} Se reintenta automáticamente.`] });
          await this.jobs.later(JOB, { invoiceId: id }, delay);
        }
        return;
      }
      // Error de ARCA (credenciales, formato): no se reintenta solo.
      await this.setArca(i._id, { status: 'error', attemptNumber: null, observations: [(e as Error).message] });
      await this.caeProblem(i, (e as Error).message);
    }
  }

  /** Aviso por email (Configuración → Avisos). Si el aviso falla, no cambia el estado de la factura. */
  private async caeProblem(i: InvoiceDoc, text: string) {
    this.log.warn(text);
    await notify(this.conn, await this.settings.get(), this.mail, 'arca.cae_error', 'Error de CAE en ARCA', text).catch((e: Error) => this.log.error(`No se pudo avisar el error de CAE: ${e.message}`));
  }

  /**
   * Autorizar (webservice o carga manual, 9.3.4 y 9.4.5): número y CAE, asientos en la cuenta corriente
   * (descuento, recargo del Círculo o factura manual), cuotas del Círculo y, si es una nota de crédito que anula,
   * la reversión de la factura original. Todo en una transacción.
   */
  async authorize(id: Types.ObjectId, a: { number: number; cae: string; caeExpiry: string; cbteDate: string; source: 'webservice' | 'manual'; observations?: string[] }, who?: Who) {
    await withTransaction(this.conn, async (session) => {
      const i = await this.invoices.findById(id).session(session).lean<InvoiceDoc>();
      if (!i || i.arca.status === 'autorizado') return;
      const s = await this.settings.get();
      const label = `${i.type === 'factura' ? 'Factura' : 'NC'} ${i.letter} ${formatInvoiceNumber(i.pointOfSale, a.number)}`;
      const userId = who?.userId ?? (i.userId ? String(i.userId) : null);
      const entries: Types.ObjectId[] = [];
      let chargeId: Types.ObjectId | null = null;
      const c = await this.customers.findById(i.customerId).session(session).lean<CustomerDoc>();
      const hasLedger = !!c && !c.system;
      const post = async (p: Parameters<typeof postLedger>[2]) => {
        if (!hasLedger) return;
        const r = await postLedger(this.conn, session, { ...p, refType: 'invoice', refId: i._id, refNumber: label, userId, limit: 'skip' });
        entries.push(r.entry._id);
      };
      if (i.type === 'factura') {
        if (i.manual) {
          // 6.8: la factura manual es deuda nueva.
          chargeId = new Types.ObjectId();
          await post({ customerId: i.customerId, type: 'factura_manual', debitCents: i.totals.totalCents, description: `${label} · factura manual` });
          await this.conn.model('Charge').create([{ _id: chargeId, number: label, customerId: i.customerId, at: new Date(), amountCents: i.totals.totalCents, concept: i.lines.map((l) => l.description).join(', ').slice(0, 200), kind: 'factura_manual', invoiceId: i._id, userId, ledgerEntryId: entries[0] ?? null }], { session });
        } else {
          // La venta ya la asentó el remito: solo el descuento (6.7.4, con IVA) y el recargo del Círculo.
          const items = i.lines.filter((l) => l.kind === 'item');
          const discount = invoiceTotals(items, 0).totalCents - invoiceTotals(items, i.discountPct).totalCents;
          if (discount > 0) await post({ customerId: i.customerId, type: 'descuento', creditCents: discount, description: `${label} · descuento ${i.discountPct}%` });
          const surcharge = i.lines.filter((l) => l.kind === 'surcharge').reduce((x, l) => x + l.netCents + vatOf(l.netCents, l.vatRate), 0);
          if (surcharge > 0) await post({ customerId: i.customerId, type: 'nota_debito', debitCents: surcharge, description: `${label} · recargo Círculo ${i.payment.installments} cuotas` });
        }
        if (i.payment.method === 'circulo' && c) {
          const first = firstPeriod(todayAR(), s.circulo.closingDay);
          const amounts = installmentsOf(i.totals.totalCents, i.payment.installments);
          await this.installments.create(
            amounts.map((amountCents, k) => ({ invoiceId: i._id, customerId: i.customerId, license: c.circulo?.license ?? '', cuit: c.cuit ?? '', invoiceLabel: label, period: addMonths(first, k), n: k + 1, of: amounts.length, amountCents, example: i.example })),
            { session, ordered: true },
          );
        }
      } else if (i.type === 'nota_credito' && i.returnId) {
        // 6.13: devolución facturada. Solo acredita lo devuelto; la factura sigue vigente.
        await post({ customerId: i.customerId, type: 'nota_credito', creditCents: i.totals.totalCents, description: `${label} · devolución` });
        await this.conn.collection('returns').updateOne({ _id: i.returnId }, { $set: { creditNoteStatus: 'autorizado' } }, { session });
      } else if (i.type === 'nota_credito' && i.associatedInvoiceId) {
        // Anulación: revierte lo que asentó la factura, libera los remitos y da de baja las cuotas.
        const orig = await this.invoices.findById(i.associatedInvoiceId).session(session).lean<InvoiceDoc>();
        if (orig) {
          const olds = await this.conn.model('LedgerEntry').find({ _id: op({ $in: orig.ledgerEntryIds }) }).session(session).lean<{ _id: Types.ObjectId; debitCents: number; creditCents: number; description: string }[]>();
          for (const e of olds) {
            await post({ customerId: i.customerId, type: 'nota_credito', ...(e.debitCents ? { creditCents: e.debitCents } : { debitCents: e.creditCents }), description: `${label} · anula ${e.description}`, reversalOf: e._id });
          }
          if (orig.chargeId) await this.conn.model('Charge').updateOne({ _id: orig.chargeId }, { $set: { voided: { at: new Date(), userId: userId ? new Types.ObjectId(userId) : null, reason: `Anulada por ${label}` } } }, { session });
          await this.remitos.updateMany({ invoiceId: orig._id }, { $set: { invoiceId: null, invoiceDecision: 'pendiente' }, $inc: { version: 1 } }, { session });
          await this.conn.model('Order').updateMany({ invoiceId: orig._id }, { $set: { invoiceId: null, invoiceDecision: 'pendiente' } }, { session });
          await this.installments.updateMany({ invoiceId: orig._id }, { $set: { voided: true } }, { session });
          await this.invoices.updateOne({ _id: orig._id }, { $set: { voided: true }, $inc: { version: 1 } }, { session });
        }
      }
      const u = await this.invoices.updateOne(
        { _id: i._id, version: i.version },
        {
          $set: {
            number: a.number,
            formatted: formatInvoiceNumber(i.pointOfSale, a.number),
            'arca.status': 'autorizado',
            'arca.source': a.source,
            'arca.cae': a.cae,
            'arca.caeExpiry': a.caeExpiry,
            'arca.cbteDate': a.cbteDate,
            'arca.attemptNumber': null,
            'arca.observations': a.observations ?? [],
            authorizedAt: new Date(),
            ledgerEntryIds: entries,
            chargeId,
          },
          $inc: { version: 1 },
        },
        { session },
      );
      if (u.modifiedCount !== 1) throw conflict();
      await this.audit.record(who ?? { userId }, { action: 'invoice.authorize', entity: 'invoice', entityId: String(i._id), details: { number: label, cae: a.cae, source: a.source, totalCents: i.totals.totalCents } }, session);
    });
    const done = await this.invoices.findById(id).lean<InvoiceDoc>();
    if (done?.arca.status === 'autorizado') {
      await this.webhooks.emit('invoice.authorized', { id: String(id), type: done.type, letter: done.letter, number: done.formatted, cae: done.arca.cae, customerId: String(done.customerId), totalCents: done.totals.totalCents });
    }
  }

  // ---------- acciones ----------

  async retry(id: string, who: Who) {
    const i = await this.find(id);
    if (!['rechazado', 'error'].includes(i.arca.status)) throw badState('Solo se reintentan facturas rechazadas o con error.');
    const s = await this.settings.get();
    await this.invoices.updateOne({ _id: i._id, version: i.version }, { $set: { 'arca.status': 'pendiente', 'arca.attempts': 0, 'arca.observations': [], 'arca.env': s.arca.env }, $inc: { version: 1 } });
    await this.audit.record(who, { action: 'invoice.retry', entity: 'invoice', entityId: id });
    await this.enqueue(id, 'pendiente');
    return this.get(id);
  }

  /** 9.4: cargar esta factura a mano en "Comprobantes en línea" aunque el modo general sea webservice. */
  async toManual(id: string, who: Who) {
    const i = await this.find(id);
    if (!['rechazado', 'error'].includes(i.arca.status)) throw badState('Solo se pasan a carga manual facturas rechazadas o con error.');
    if (i.arca.attemptNumber) throw badState('Hay un pedido a ARCA sin confirmar: reintentá primero para no duplicar el comprobante.');
    const pv = (await this.settings.get()).arca.manualPointOfSale;
    await this.invoices.updateOne({ _id: i._id, version: i.version }, { $set: { 'arca.status': 'pendiente_manual', 'arca.source': 'manual', pointOfSale: pv, formatted: formatInvoiceNumber(pv, null) }, $inc: { version: 1 } });
    await this.audit.record(who, { action: 'invoice.to_manual', entity: 'invoice', entityId: id });
    return this.get(id);
  }

  /** 9.4.3–9.4.5: carga de número, CAE y vencimiento, con avisos antes de guardar. */
  async manualAuthorization(id: string, input: z.infer<typeof manualAuthorizationSchema>, who: Who) {
    const i = await this.find(id);
    if (i.arca.status !== 'pendiente_manual') throw badState('Esta factura no está pendiente de carga manual.');
    const last = await this.invoices.findOne({ pointOfSale: i.pointOfSale, cbteTipo: i.cbteTipo, number: op({ $ne: null }) }, { number: 1 }).sort({ number: -1 }).lean<{ number: number }>();
    const warnings: string[] = [];
    const expected = (last?.number ?? 0) + 1;
    if (last && input.number !== expected) warnings.push(`El número no es correlativo: el último registrado para este punto de venta y tipo es ${last.number}, se esperaba ${expected}.`);
    if (input.totalCents !== i.totals.totalCents) warnings.push(`El total cargado no coincide con el calculado (${(i.totals.totalCents / 100).toFixed(2)}).`);
    if (warnings.length && !input.force) throw new AppError('VALIDATION_ERROR', 409, warnings.join(' '), { warnings });
    if (await this.invoices.exists({ _id: op({ $ne: i._id }), pointOfSale: i.pointOfSale, cbteTipo: i.cbteTipo, number: input.number })) {
      throw new AppError('DUPLICATE', 409, `Ya hay un comprobante ${i.letter} ${formatInvoiceNumber(i.pointOfSale, input.number)} registrado.`);
    }
    await this.authorize(i._id, { number: input.number, cae: input.cae, caeExpiry: input.caeExpiry, cbteDate: todayAR().replace(/-/g, ''), source: 'manual', observations: warnings }, who);
    return this.get(id);
  }

  /**
   * 6.13: nota de crédito parcial por una devolución, dentro de la transacción de la devolución. Los renglones vienen
   * con el precio y el descuento del remito; el descuento de la factura se aplica igual que en ella.
   */
  async creditNoteForReturnInTx(session: ClientSession, invoiceId: Types.ObjectId, lines: InvoiceLine[], returnId: Types.ObjectId, who: Who) {
    const i = await this.find(String(invoiceId), session);
    if (i.type !== 'factura' || i.arca.status !== 'autorizado') throw badState('La factura todavía no tiene CAE: esperá a que se autorice para hacer la devolución.');
    if (i.voided || i.voidedBy) throw badState('La factura está anulada.');
    const s = await this.settings.get();
    const c = await this.customerFor(String(i.customerId), session);
    return this.insert(
      session,
      {
        type: 'nota_credito',
        letter: i.letter,
        customer: c,
        lines,
        discountPct: i.discountPct,
        payment: { method: i.payment.method, installments: i.payment.installments as 1 | 3 | 6 },
        surchargeBps: 0,
        remitos: [],
        manualInvoice: false,
        forceManual: i.arca.source === 'manual' && s.arca.mode === 'manual',
        receptorDocument: i.receptor.docNro === '0' ? '' : i.receptor.docNro,
        partyOverride: i.customer,
        associatedInvoiceId: i._id,
        returnId,
      },
      who,
      s,
    );
  }

  /** Anular (admin): nota de crédito electrónica por el total, asociada. Al autorizarse revierte la factura. */
  async void(id: string, input: z.infer<typeof invoiceVoidSchema>, key: string | undefined, who: Who) {
    const r = await idempotent(this.conn, who.userId, key, async (session) => {
      const i = await this.find(id, session);
      if (i.type !== 'factura' || i.arca.status !== 'autorizado') throw badState('Solo se anulan facturas autorizadas.');
      if (i.voided || i.voidedBy) throw badState('Esta factura ya tiene una nota de crédito.');
      if (await this.invoices.exists({ associatedInvoiceId: i._id, returnId: op({ $ne: null }) }).session(session)) throw badState('La factura tiene devoluciones con nota de crédito: lo que queda se devuelve con otra devolución.');
      const s = await this.settings.get();
      const c = await this.customerFor(String(i.customerId), session);
      const res = await this.insert(
        session,
        {
          type: 'nota_credito',
          letter: i.letter,
          customer: c,
          lines: i.lines.filter((l) => l.kind === 'item'),
          discountPct: i.discountPct,
          payment: { method: i.payment.method, installments: i.payment.installments as 1 | 3 | 6 },
          surchargeBps: 0, // la NC copia los renglones y totales de la factura (abajo), recargo incluido
          remitos: [],
          manualInvoice: false,
          forceManual: i.arca.source === 'manual' && s.arca.mode === 'manual',
          receptorDocument: i.receptor.docNro === '0' ? '' : i.receptor.docNro,
          partyOverride: i.customer,
          associatedInvoiceId: i._id,
        },
        who,
        s,
      );
      // La NC replica la factura (con el mismo recargo): mismos totales.
      await this.invoices.updateOne({ _id: new Types.ObjectId(res.id) }, { $set: { lines: i.lines, totals: i.totals } }, { session });
      const u = await this.invoices.updateOne({ _id: i._id, version: i.version, voidedBy: null }, { $set: { voidedBy: { invoiceId: new Types.ObjectId(res.id), reason: input.reason, at: new Date(), userId: new Types.ObjectId(who.userId) } }, $inc: { version: 1 } }, { session });
      if (u.modifiedCount !== 1) throw conflict();
      await this.audit.record(who, { action: 'invoice.void', entity: 'invoice', entityId: id, details: { number: i.formatted, reason: input.reason, creditNoteId: res.id } }, session);
      return res;
    });
    await this.enqueue(r.id, r.status);
    return this.get(r.id);
  }

  // ---------- lectura ----------

  async list(f: z.infer<typeof invoiceFilterSchema>) {
    const q: Record<string, unknown> = {};
    if (f.customerId) q.customerId = new Types.ObjectId(f.customerId);
    if (f.state) q['arca.status'] = f.state;
    if (f.q) {
      const t = f.q.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      q.$or = op([{ formatted: op({ $regex: t }) }, { 'customer.name': op({ $regex: t, $options: 'i' }) }, { remitoNumbers: op({ $regex: t }) }]);
    }
    const rows = await this.invoices.find(q, { lines: 0, issuer: 0 }).sort({ issuedAt: -1 }).limit(f.limit ?? 200).lean<InvoiceDoc[]>();
    return rows.map((i) => ({
      id: String(i._id),
      type: i.type,
      letter: i.letter,
      formatted: i.formatted,
      issuedAt: i.issuedAt,
      customerId: String(i.customerId),
      customerName: i.customer.name,
      totalCents: i.totals.totalCents,
      status: i.arca.status,
      source: i.arca.source,
      remitoNumbers: i.remitoNumbers,
      payment: i.payment,
      voided: i.voided,
      voiding: !!i.voidedBy && !i.voided,
    }));
  }

  async get(id: string) {
    const i = await this.find(id);
    const ids = [i.associatedInvoiceId, i.voidedBy?.invoiceId].filter(Boolean) as Types.ObjectId[];
    const related = ids.length ? await this.invoices.find({ _id: op({ $in: ids }) }, { formatted: 1, letter: 1, type: 1, 'arca.status': 1 }).lean<InvoiceDoc[]>() : [];
    const rel = (x: Types.ObjectId | null | undefined) => {
      const r = x ? related.find((y) => y._id.equals(x)) : null;
      return r ? { id: String(r._id), label: `${invoiceTypeLabel(r.type)} ${r.letter} ${r.formatted}`, status: r.arca.status } : null;
    };
    const installments = i.payment.method === 'circulo' ? await this.installments.find({ invoiceId: i._id }).sort({ n: 1 }).lean<CirculoInstallmentDoc[]>() : [];
    const customer = await this.customers.findById(i.customerId, { email: 1 }).lean<CustomerDoc>();
    return {
      id: String(i._id),
      type: i.type,
      letter: i.letter,
      cbteTipo: i.cbteTipo,
      pointOfSale: i.pointOfSale,
      number: i.number,
      formatted: i.formatted,
      customerId: String(i.customerId),
      customer: i.customer,
      customerEmail: customer?.email ?? '',
      remitoIds: i.remitoIds.map(String),
      remitoNumbers: i.remitoNumbers,
      manual: i.manual,
      lines: i.lines,
      discountPct: i.discountPct,
      totals: i.totals,
      payment: i.payment,
      receptor: i.receptor,
      arca: { ...i.arca, attemptNumber: i.arca.attemptNumber },
      issuer: { business: i.issuer.business, arcaCuit: i.issuer.arcaCuit },
      issuedAt: i.issuedAt,
      authorizedAt: i.authorizedAt,
      associated: rel(i.associatedInvoiceId),
      voidedBy: i.voidedBy ? { ...rel(i.voidedBy.invoiceId), reason: i.voidedBy.reason } : null,
      voided: i.voided,
      installments: installments.map((x) => ({ n: x.n, of: x.of, period: x.period, amountCents: x.amountCents, voided: x.voided })),
      sends: i.sends,
      version: i.version,
    };
  }

  async pdf(id: string) {
    const i = await this.find(id);
    const f = i.issuer.logoFileId ? await this.files.readById(i.issuer.logoFileId) : null;
    const logo = f && (f.kind === 'png' || f.kind === 'jpeg') ? f.data : null;
    const assoc = i.associatedInvoiceId ? await this.invoices.findById(i.associatedInvoiceId, { formatted: 1, letter: 1 }).lean<InvoiceDoc>() : null;
    return { filename: `${i.type === 'factura' ? 'Factura' : 'NC'}-${i.letter}-${i.formatted}.pdf`, data: await renderDoc(await invoiceDocData(i, assoc ? `${assoc.letter} ${assoc.formatted}` : null), logo) };
  }

  async send(id: string, input: z.infer<typeof docSendSchema>, who: Who) {
    const i = await this.find(id);
    if (i.arca.status !== 'autorizado') throw badState('Se envían solo comprobantes autorizados.');
    let to = '';
    if (input.channel === 'email') {
      const c = await this.customers.findById(i.customerId, { email: 1 }).lean<CustomerDoc>();
      to = input.to ?? c?.email ?? '';
      if (!to) throw new AppError('VALIDATION_ERROR', 400, 'El cliente no tiene email. Cargá uno para enviarlo.');
      const { filename, data } = await this.pdf(id);
      await this.mail.send({
        to,
        subject: `${invoiceTypeLabel(i.type)} ${i.letter} ${i.formatted} · ${i.issuer.business.name}`,
        text: `Hola ${i.customer.name}:\n\nTe enviamos ${invoiceTypeLabel(i.type).toLowerCase()} ${i.letter} ${i.formatted} del ${dateAR(i.issuedAt)}.\n\n${i.issuer.business.name}`,
        attachments: [{ filename, content: data, contentType: 'application/pdf' }],
      });
    }
    let providerId: string | null = null;
    if (input.channel === 'whatsapp') {
      const label = `${invoiceTypeLabel(i.type).toLowerCase()} ${i.letter} ${i.formatted}`;
      const q = await this.wa.sendDocument(i.customerId, { text: `Hola ${i.customer.name}: te enviamos ${label}.`, template: 'documentSent', params: [i.customer.name, label] }, await this.pdf(id), { collection: 'invoices', id: i._id }, who.userId);
      to = q.to;
      providerId = q.messageId;
    }
    await this.invoices.updateOne({ _id: i._id }, { $push: { sends: { channel: input.channel, to, at: new Date(), userId: new Types.ObjectId(who.userId), status: input.channel === 'email' ? 'enviado' : 'en_cola', providerId } } });
    await this.audit.record(who, { action: 'invoice.send', entity: 'invoice', entityId: id, details: { channel: input.channel } });
    return this.get(id);
  }

  /** Remitos sin facturar de un cliente (Facturar remitos acumulados). */
  async pendingRemitos(customerId: string) {
    if (!isValidObjectId(customerId)) throw notFound('No existe ese cliente');
    const rs = await this.remitos.find({ customerId: new Types.ObjectId(customerId), invoiceId: null, voided: null }, { issuer: 0 }).sort({ issuedAt: 1 }).lean<RemitoDoc[]>();
    return rs.map((r) => ({ id: String(r._id), formatted: r.formatted, issuedAt: r.issuedAt, orderNumber: r.orderNumber, totalCents: r.totals.totalCents, decision: r.invoiceDecision, items: (r.items as LineItemDoc[]).map((l) => `${l.qty}× ${l.name} ${l.variantName}`).join(' · ') }));
  }

  // ---------- 7.9 Círculo ----------

  async settlement(period: string) {
    const rows = await this.installments.find({ period, voided: false }).sort({ license: 1, invoiceLabel: 1 }).lean<CirculoInstallmentDoc[]>();
    const names = await this.customers.find({ _id: op({ $in: rows.map((r) => r.customerId) }) }, { name: 1 }).lean<CustomerDoc[]>();
    return {
      period,
      items: rows.map((r) => ({ license: r.license, cuit: r.cuit, customerName: names.find((c) => c._id.equals(r.customerId))?.name ?? '', invoice: r.invoiceLabel, n: r.n, of: r.of, amountCents: r.amountCents, invoiceId: String(r.invoiceId) })),
      totalCents: rows.reduce((a, r) => a + r.amountCents, 0),
    };
  }

  /** Archivo de liquidación del Círculo (7.9), con el formato de la muestra que entrega el negocio (decisión 193). */
  async settlementFile(period: string) {
    const s = await this.settings.get();
    const rows = await this.installments.find({ period, voided: false }).lean<CirculoInstallmentDoc[]>();
    const invs = await this.invoices.find({ _id: op({ $in: rows.map((r) => r.invoiceId) }) }, { letter: 1, pointOfSale: 1, number: 1, issuedAt: 1, 'arca.cbteDate': 1 }).lean<InvoiceDoc[]>();
    const lines = rows.map((r) => {
      const i = invs.find((x) => x._id.equals(r.invoiceId));
      if (!i?.number) throw new AppError('VALIDATION_ERROR', 409, `${r.invoiceLabel} todavía no tiene número de ARCA.`);
      const d = i.arca.cbteDate ? fmtArcaDate(i.arca.cbteDate) : todayAR(i.issuedAt);
      return { license: r.license, letter: i.letter, pointOfSale: i.pointOfSale, number: i.number, date: addMonthsClamped(d, r.n - 1), amountCents: r.amountCents };
    });
    return { filename: `circulo-${period}.txt`, content: CIRCULO_FORMATS[s.circulo.fileFormat](lines, todayAR()) };
  }
}

const fmtArcaDate = (d: string) => (/^\d{8}$/.test(d) ? `${d.slice(0, 4)}-${d.slice(4, 6)}-${d.slice(6, 8)}` : d);
/** Misma fecha n meses después; si ese mes no tiene el día (31), el último del mes. */
export function addMonthsClamped(isoDate: string, months: number) {
  const [y, m, d] = isoDate.split('-').map(Number) as [number, number, number];
  const total = y * 12 + (m - 1) + months;
  const ny = Math.floor(total / 12);
  const nm = (total % 12) + 1;
  const last = new Date(Date.UTC(ny, nm, 0)).getUTCDate();
  return `${ny}-${String(nm).padStart(2, '0')}-${String(Math.min(d, last)).padStart(2, '0')}`;
}

export interface CirculoLine {
  license: string;
  letter: string;
  pointOfSale: number;
  number: number;
  /** AAAA-MM-DD: fecha de la cuota (la de la compra, corrida un mes por cuota). */
  date: string;
  amountCents: number;
}
const ddmmyyyy = (iso: string) => `${iso.slice(8, 10)}/${iso.slice(5, 7)}/${iso.slice(0, 4)}`;
/**
 * Formato del Círculo Odontológico (muestra del negocio): ancho fijo de 59 caracteres, CRLF, una línea por cuota del
 * período, sin cabecera ni total, ordenado por letra, fecha y número. Las notas de crédito no van.
 *   matrícula (5, ceros a la izquierda) · fecha de la cuota dd/mm/aaaa · "FAC  " · letra · punto de venta (4) ·
 *   " " · número (8) · 4 espacios · fecha de generación dd/mm/aaaa · importe con punto decimal alineado a la derecha (11)
 */
export const CIRCULO_FORMATS: Record<'v1', (lines: CirculoLine[], generatedOn: string) => string> = {
  v1: (lines, generatedOn) =>
    [...lines]
      .sort((a, b) => a.letter.localeCompare(b.letter) || a.date.localeCompare(b.date) || a.pointOfSale - b.pointOfSale || a.number - b.number)
      .map((l) => {
        const license = l.license.replace(/\D/g, '');
        if (!license || license.length > 5) throw new AppError('VALIDATION_ERROR', 409, `La matrícula "${l.license}" no tiene entre 1 y 5 dígitos: corregila en la ficha del cliente.`);
        const amount = `${Math.floor(l.amountCents / 100)}.${String(l.amountCents % 100).padStart(2, '0')}`;
        return `${license.padStart(5, '0')}${ddmmyyyy(l.date)}FAC  ${l.letter}${String(l.pointOfSale).padStart(4, '0')} ${String(l.number).padStart(8, '0')}    ${ddmmyyyy(generatedOn)}${amount.padStart(11, ' ')}\r\n`;
      })
      .join(''),
};

@Controller()
export class InvoicesController {
  constructor(private readonly service: InvoicesService) {}

  @Get('invoices')
  @RequirePermission('invoices.issue')
  list(@Query(new Zod(invoiceFilterSchema)) q: z.infer<typeof invoiceFilterSchema>) {
    return this.service.list(q);
  }

  @Get('invoices/:id')
  @RequirePermission('invoices.issue')
  get(@Param('id') id: string) {
    return this.service.get(id);
  }

  @Get('invoices/:id/pdf')
  @RequirePermission('invoices.issue')
  async pdf(@Param('id') id: string, @Res() res: Response) {
    sendPdf(res, await this.service.pdf(id));
  }

  @Post('invoices/from-remitos')
  @RequirePermission('invoices.issue')
  fromRemitos(@Body(new Zod(invoiceFromRemitosSchema)) body: z.infer<typeof invoiceFromRemitosSchema>, @Headers('idempotency-key') key: string | undefined, @Auth() a: AuthContext, @Req() req: Request) {
    return this.service.fromRemitos(body, key, whoOf(a, req));
  }

  @Post('invoices/manual')
  @RequirePermission('invoices.issue')
  manual(@Body(new Zod(invoiceManualSchema)) body: z.infer<typeof invoiceManualSchema>, @Headers('idempotency-key') key: string | undefined, @Auth() a: AuthContext, @Req() req: Request) {
    return this.service.manualInvoice(body, key, whoOf(a, req));
  }

  @Post('invoices/:id/retry-cae')
  @RequirePermission('invoices.issue')
  retry(@Param('id') id: string, @Auth() a: AuthContext, @Req() req: Request) {
    return this.service.retry(id, whoOf(a, req));
  }

  @Post('invoices/:id/to-manual')
  @RequirePermission('invoices.issue')
  toManual(@Param('id') id: string, @Auth() a: AuthContext, @Req() req: Request) {
    return this.service.toManual(id, whoOf(a, req));
  }

  @Post('invoices/:id/manual-authorization')
  @RequirePermission('invoices.issue')
  manualAuthorization(@Param('id') id: string, @Body(new Zod(manualAuthorizationSchema)) body: z.infer<typeof manualAuthorizationSchema>, @Auth() a: AuthContext, @Req() req: Request) {
    return this.service.manualAuthorization(id, body, whoOf(a, req));
  }

  @Post('invoices/:id/send')
  @RequirePermission('invoices.issue')
  send(@Param('id') id: string, @Body(new Zod(docSendSchema)) body: z.infer<typeof docSendSchema>, @Auth() a: AuthContext, @Req() req: Request) {
    return this.service.send(id, body, whoOf(a, req));
  }

  @Post('invoices/:id/void')
  @RequirePermission('documents.void')
  @RequireRecentAuth()
  void(@Param('id') id: string, @Body(new Zod(invoiceVoidSchema)) body: z.infer<typeof invoiceVoidSchema>, @Headers('idempotency-key') key: string | undefined, @Auth() a: AuthContext, @Req() req: Request) {
    return this.service.void(id, body, key, whoOf(a, req));
  }

  @Get('customers/:id/pending-remitos')
  @RequirePermission('invoices.issue')
  pendingRemitos(@Param('id') id: string) {
    return this.service.pendingRemitos(id);
  }

  @Get('circulo/settlement')
  @RequirePermission('invoices.issue')
  settlement(@Query(new Zod(circuloPeriodSchema)) q: z.infer<typeof circuloPeriodSchema>) {
    return this.service.settlement(q.period);
  }

  @Get('circulo/settlement/file')
  @RequirePermission('invoices.issue')
  async settlementFile(@Query(new Zod(circuloPeriodSchema)) q: z.infer<typeof circuloPeriodSchema>, @Res() res: Response) {
    const f = await this.service.settlementFile(q.period);
    res.setHeader('Content-Type', 'text/plain; charset=utf-8');
    res.setHeader('Content-Disposition', `attachment; filename="${f.filename}"`);
    res.send(f.content);
  }
}
