import type { InvoiceLine, InvoiceTotals, InvoiceType, Letter } from '@ned/shared';
import { Schema, Types } from 'mongoose';
import type { IssuerSnapshot, PartySnapshot } from '../billing/models';

// 5.12 [CRÍTICO] Facturas, notas de crédito y débito electrónicas.
export interface InvoiceDoc {
  _id: Types.ObjectId;
  type: InvoiceType;
  letter: Letter;
  cbteTipo: number;
  pointOfSale: number;
  /** Lo confirma ARCA (o se carga a mano, 9.4). */
  number: number | null;
  formatted: string;
  customerId: Types.ObjectId;
  remitoIds: Types.ObjectId[];
  remitoNumbers: string[];
  orderIds: Types.ObjectId[];
  manual: boolean; // factura manual con renglones libres (6.8)
  lines: InvoiceLine[];
  discountPct: number;
  totals: InvoiceTotals;
  payment: { method: 'cuenta_corriente' | 'cobrado' | 'circulo'; installments: number; installmentCents: number; surchargeBps: number };
  receptor: { docTipo: number; docNro: string; condIvaId: number };
  arca: {
    status: 'pendiente' | 'pendiente_manual' | 'autorizado' | 'rechazado' | 'error';
    source: 'webservice' | 'manual';
    env: 'homologacion' | 'produccion';
    cae: string | null;
    caeExpiry: string | null;
    cbteDate: string | null;
    requestedAt: Date | null;
    attempts: number;
    /** Número pedido a ARCA sin respuesta confirmada: antes de reintentar se consulta (9.3.6). */
    attemptNumber: number | null;
    observations: string[];
  };
  associatedInvoiceId: Types.ObjectId | null;
  /** Nota de crédito parcial por una devolución (6.13): no anula la factura asociada. */
  returnId?: Types.ObjectId | null;
  /** Nota de crédito que la anula (pedida o autorizada). */
  voidedBy: { invoiceId: Types.ObjectId; reason: string; at: Date; userId: Types.ObjectId | null } | null;
  voided: boolean;
  ledgerEntryIds: Types.ObjectId[];
  chargeId: Types.ObjectId | null;
  issuedAt: Date;
  authorizedAt: Date | null;
  issuer: IssuerSnapshot & { arcaCuit: string };
  customer: PartySnapshot;
  sends: { channel: string; to: string; at: Date; userId: Types.ObjectId | null; status: string }[];
  userId: Types.ObjectId | null;
  version: number;
  example: boolean;
}

const mixed = { type: Schema.Types.Mixed, required: true };
export const invoiceSchema = new Schema<InvoiceDoc>(
  {
    type: { type: String, required: true },
    letter: { type: String, required: true },
    cbteTipo: { type: Number, required: true },
    pointOfSale: { type: Number, required: true },
    number: { type: Number, default: null },
    formatted: { type: String, required: true },
    customerId: { type: Schema.Types.ObjectId, required: true },
    remitoIds: { type: [Schema.Types.ObjectId], default: [] },
    remitoNumbers: { type: [String], default: [] },
    orderIds: { type: [Schema.Types.ObjectId], default: [] },
    manual: { type: Boolean, default: false },
    lines: mixed,
    discountPct: { type: Number, default: 0 },
    totals: mixed,
    payment: mixed,
    receptor: mixed,
    arca: mixed,
    associatedInvoiceId: { type: Schema.Types.ObjectId, default: null },
    returnId: { type: Schema.Types.ObjectId, default: null },
    voidedBy: { type: Schema.Types.Mixed, default: null },
    voided: { type: Boolean, default: false },
    ledgerEntryIds: { type: [Schema.Types.ObjectId], default: [] },
    chargeId: { type: Schema.Types.ObjectId, default: null },
    issuedAt: { type: Date, required: true },
    authorizedAt: { type: Date, default: null },
    issuer: mixed,
    customer: mixed,
    sends: { type: Schema.Types.Mixed, default: () => [] },
    userId: { type: Schema.Types.ObjectId, default: null },
    version: { type: Number, default: 0 },
    example: { type: Boolean, default: false },
  },
  { timestamps: true, versionKey: false },
);
// Un número por punto de venta y tipo (las pendientes todavía no tienen número).
invoiceSchema.index({ pointOfSale: 1, cbteTipo: 1, number: 1 }, { unique: true, partialFilterExpression: { number: { $type: 'number' } } });
invoiceSchema.index({ customerId: 1, issuedAt: -1 });
invoiceSchema.index({ 'arca.status': 1, issuedAt: -1 });

// 7.9 Cuotas del Círculo: una por mes desde el período de la factura.
export interface CirculoInstallmentDoc {
  _id: Types.ObjectId;
  invoiceId: Types.ObjectId;
  customerId: Types.ObjectId;
  license: string;
  cuit: string;
  invoiceLabel: string;
  period: string;
  n: number;
  of: number;
  amountCents: number;
  voided: boolean;
  example: boolean;
}
export const circuloInstallmentSchema = new Schema<CirculoInstallmentDoc>(
  {
    invoiceId: { type: Schema.Types.ObjectId, required: true },
    customerId: { type: Schema.Types.ObjectId, required: true },
    license: { type: String, default: '' },
    cuit: { type: String, default: '' },
    invoiceLabel: { type: String, required: true },
    period: { type: String, required: true },
    n: { type: Number, required: true },
    of: { type: Number, required: true },
    amountCents: { type: Number, required: true },
    voided: { type: Boolean, default: false },
    example: { type: Boolean, default: false },
  },
  { timestamps: true, versionKey: false, collection: 'circuloInstallments' },
);
circuloInstallmentSchema.index({ period: 1, voided: 1 });
circuloInstallmentSchema.index({ invoiceId: 1, n: 1 }, { unique: true });

/** Token y firma del WSAA, guardados hasta su vencimiento (~12 h). */
export const arcaTokenSchema = new Schema({ _id: String, token: String, sign: String, expiresAt: Date }, { versionKey: false, collection: 'arcaTokens' });

export const INVOICING_MODELS = { Invoice: invoiceSchema, CirculoInstallment: circuloInstallmentSchema, ArcaToken: arcaTokenSchema } as const;
