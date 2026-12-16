import { Schema, Types } from 'mongoose';

const audit = {
  createdBy: { type: Schema.Types.ObjectId, default: null },
  updatedBy: { type: Schema.Types.ObjectId, default: null },
};

/** Campos de `audit` (quién creó y modificó). */
interface Audited {
  createdBy?: Types.ObjectId | null;
  updatedBy?: Types.ObjectId | null;
}

// 5.7
export interface CustomerDoc extends Audited {
  _id: Types.ObjectId;
  code: string;
  name: string;
  searchText: string;
  cuit: string;
  ivaCondition: string;
  /** E.164. Ausente si no tiene (único cuando está). */
  phone?: string;
  email: string;
  deliveryAddress: string;
  notes: string;
  circulo: { member: boolean; license: string };
  preferredPayment: string;
  creditLimitCents: number;
  /** Caché del saldo del libro (5.14): solo lo cambia LedgerService.post, en la misma transacción que el asiento. */
  balanceCents: number;
  active: boolean;
  /** Consumidor final (CF): no se edita, no se lista, no tiene cuenta corriente. */
  system: boolean;
  example: boolean;
  version: number;
  createdAt: Date;
  updatedAt: Date;
}

export const customerSchema = new Schema<CustomerDoc>(
  {
    code: { type: String, required: true },
    name: { type: String, required: true, trim: true },
    searchText: { type: String, default: '' },
    cuit: { type: String, default: '' },
    ivaCondition: { type: String, required: true },
    phone: { type: String },
    email: { type: String, default: '' },
    deliveryAddress: { type: String, default: '' },
    notes: { type: String, default: '' },
    circulo: { member: { type: Boolean, default: false }, license: { type: String, default: '' } },
    preferredPayment: { type: String, default: 'transferencia' },
    creditLimitCents: { type: Number, default: 0, min: 0, validate: Number.isInteger },
    balanceCents: { type: Number, default: 0, validate: Number.isInteger },
    active: { type: Boolean, default: true },
    system: { type: Boolean, default: false },
    example: { type: Boolean, default: false },
    ...audit,
  },
  { timestamps: true, optimisticConcurrency: true, versionKey: 'version' },
);
customerSchema.index({ code: 1 }, { unique: true });
customerSchema.index({ phone: 1 }, { unique: true, sparse: true });
customerSchema.index({ cuit: 1 });
customerSchema.index({ system: 1, active: 1, name: 1 });

// 5.14 [CRÍTICO] solo inserción.
export interface LedgerEntryDoc {
  _id: Types.ObjectId;
  customerId: Types.ObjectId;
  /** Momento de registro: ordena el libro y el saldo acumulado. */
  at: Date;
  /** Fecha del comprobante si es distinta (cobro informado con otra fecha). */
  docDate: Date | null;
  type: string;
  debitCents: number;
  creditCents: number;
  balanceAfterCents: number;
  refType: string | null;
  refId: Types.ObjectId | null;
  refNumber: string;
  description: string;
  /** Contraasiento de una anulación: id del asiento que compensa. */
  reversalOf: Types.ObjectId | null;
  userId: Types.ObjectId | null;
  example: boolean;
}

export const ledgerEntrySchema = new Schema<LedgerEntryDoc>(
  {
    customerId: { type: Schema.Types.ObjectId, required: true },
    at: { type: Date, required: true },
    docDate: { type: Date, default: null },
    type: { type: String, required: true },
    debitCents: { type: Number, default: 0, min: 0, validate: Number.isInteger },
    creditCents: { type: Number, default: 0, min: 0, validate: Number.isInteger },
    balanceAfterCents: { type: Number, required: true, validate: Number.isInteger },
    refType: { type: String, default: null },
    refId: { type: Schema.Types.ObjectId, default: null },
    refNumber: { type: String, default: '' },
    description: { type: String, default: '' },
    reversalOf: { type: Schema.Types.ObjectId, default: null },
    userId: { type: Schema.Types.ObjectId, default: null },
    example: { type: Boolean, default: false },
  },
  { versionKey: false, collection: 'ledgerEntries' },
);
ledgerEntrySchema.index({ customerId: 1, at: 1, _id: 1 });

const voided = new Schema({ at: Date, userId: Schema.Types.ObjectId, reason: String }, { _id: false });

// 5.13
export interface PaymentDoc {
  _id: Types.ObjectId;
  number: string;
  customerId: Types.ObjectId;
  at: Date;
  amountCents: number;
  kind: 'cobro' | 'nota_credito_interna' | 'descuento' | 'acreditacion' | 'reintegro';
  method: string | null;
  reference: string;
  allocations: { orderId?: Types.ObjectId; remitoId?: Types.ObjectId; invoiceId?: Types.ObjectId; chargeId?: Types.ObjectId; amountCents: number }[];
  origin: 'local' | 'pedidos' | 'ajuste';
  cashRegister: boolean;
  userId: Types.ObjectId | null;
  ledgerEntryId: Types.ObjectId | null;
  voided: { at: Date; userId: Types.ObjectId | null; reason: string } | null;
  example: boolean;
  createdAt: Date;
}

export const paymentSchema = new Schema<PaymentDoc>(
  {
    number: { type: String, required: true },
    customerId: { type: Schema.Types.ObjectId, required: true },
    at: { type: Date, required: true },
    amountCents: { type: Number, required: true, min: 1, validate: Number.isInteger },
    kind: { type: String, required: true },
    method: { type: String, default: null },
    reference: { type: String, default: '' },
    allocations: { type: Schema.Types.Mixed, default: [] }, // Etapa 5: imputación a remitos y pedidos
    origin: { type: String, required: true },
    cashRegister: { type: Boolean, required: true },
    userId: { type: Schema.Types.ObjectId, default: null },
    ledgerEntryId: { type: Schema.Types.ObjectId, default: null },
    voided: { type: voided, default: null },
    example: { type: Boolean, default: false },
  },
  { timestamps: true, versionKey: false },
);
paymentSchema.index({ number: 1 }, { unique: true });
paymentSchema.index({ customerId: 1, at: -1 });
paymentSchema.index({ kind: 1, at: -1 });

// 5.15
export interface ChargeDoc {
  _id: Types.ObjectId;
  number: string;
  customerId: Types.ObjectId;
  at: Date;
  amountCents: number;
  concept: string;
  kind: 'monto_pendiente' | 'factura_manual';
  invoiceId: Types.ObjectId | null;
  userId: Types.ObjectId | null;
  ledgerEntryId: Types.ObjectId | null;
  voided: { at: Date; userId: Types.ObjectId | null; reason: string } | null;
  example: boolean;
  createdAt: Date;
}

export const chargeSchema = new Schema<ChargeDoc>(
  {
    number: { type: String, required: true },
    customerId: { type: Schema.Types.ObjectId, required: true },
    at: { type: Date, required: true },
    amountCents: { type: Number, required: true, min: 1, validate: Number.isInteger },
    concept: { type: String, required: true },
    kind: { type: String, required: true },
    invoiceId: { type: Schema.Types.ObjectId, default: null },
    userId: { type: Schema.Types.ObjectId, default: null },
    ledgerEntryId: { type: Schema.Types.ObjectId, default: null },
    voided: { type: voided, default: null },
    example: { type: Boolean, default: false },
  },
  { timestamps: true, versionKey: false },
);
chargeSchema.index({ number: 1 }, { unique: true });
chargeSchema.index({ customerId: 1, at: -1 });

/** Respuestas guardadas por Idempotency-Key (24 h): un doble clic no registra dos cobros. */
export const idempotencyKeySchema = new Schema(
  { _id: String, response: Schema.Types.Mixed, createdAt: { type: Date, default: () => new Date(), expires: 86_400 } },
  { versionKey: false, collection: 'idempotencyKeys' },
);

export const CUSTOMER_MODELS = {
  Customer: customerSchema,
  LedgerEntry: ledgerEntrySchema,
  Payment: paymentSchema,
  Charge: chargeSchema,
  IdempotencyKey: idempotencyKeySchema,
};
