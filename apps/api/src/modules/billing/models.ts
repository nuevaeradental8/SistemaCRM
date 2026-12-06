import { Schema, Types } from 'mongoose';
import type { LineItemDoc, TotalsDoc } from '../orders/models';

/** Datos del emisor congelados al emitir (7.11: los cambios de Configuración no son retroactivos). */
export interface IssuerSnapshot {
  business: { name: string; legalName: string; cuit: string; ivaCondition: string; iibb: string; activityStart: string; address: string; phone: string; email: string };
  bank: { alias: string; cbu: string; bankName: string; holder: string };
  footer: string;
  copies: string[];
  showCcBox: boolean;
  remitoMode: { mode: 'interno' | 'cai'; cai: string; caiExpiry: string } | null;
  logoFileId: string | null;
}

/** Datos del cliente congelados al emitir (12.3). */
export interface PartySnapshot {
  name: string;
  code: string;
  cuit: string;
  ivaCondition: string;
  address: string;
  phone: string;
  circulo: string;
}

// 5.11 [CRÍTICO]
export interface RemitoDoc {
  _id: Types.ObjectId;
  pointOfSale: number;
  number: number;
  formatted: string;
  letter: 'R';
  customerId: Types.ObjectId;
  orderIds: Types.ObjectId[];
  orderNumber: string;
  issuedAt: Date;
  items: LineItemDoc[];
  discountPct: number;
  totals: TotalsDoc;
  /** Solo cuenta corriente: saldo anterior, compra y saldo nuevo al emitir. */
  accountSnapshot: { previousBalanceCents: number; purchaseCents: number; newBalanceCents: number } | null;
  payment: { method: string; label: string; termDays: number | null; installments: number | null };
  delivery: string;
  issuer: IssuerSnapshot;
  customer: PartySnapshot;
  ledgerEntryId: Types.ObjectId | null;
  invoiceId: Types.ObjectId | null;
  invoiceDecision: 'pendiente' | 'facturar' | 'solo_remito';
  sends: { channel: string; to: string; at: Date; userId: Types.ObjectId | null; status: 'enviado' | 'manual' }[];
  voided: { at: Date; userId: Types.ObjectId | null; reason: string } | null;
  userId: Types.ObjectId | null;
  version: number;
  example: boolean;
  createdAt: Date;
}

const mixed = { type: Schema.Types.Mixed, required: true };

export const remitoSchema = new Schema<RemitoDoc>(
  {
    pointOfSale: { type: Number, required: true },
    number: { type: Number, required: true },
    formatted: { type: String, required: true },
    letter: { type: String, default: 'R' },
    customerId: { type: Schema.Types.ObjectId, required: true },
    orderIds: { type: [Schema.Types.ObjectId], required: true },
    orderNumber: { type: String, default: '' },
    issuedAt: { type: Date, required: true },
    // Renglones y totales copiados del pedido, con el precio fijado (ya validados al armarlos).
    items: { type: Schema.Types.Mixed, required: true },
    discountPct: { type: Number, default: 0 },
    totals: mixed,
    accountSnapshot: { type: Schema.Types.Mixed, default: null },
    payment: mixed,
    delivery: { type: String, default: '' },
    issuer: mixed,
    customer: mixed,
    ledgerEntryId: { type: Schema.Types.ObjectId, default: null },
    invoiceId: { type: Schema.Types.ObjectId, default: null },
    invoiceDecision: { type: String, default: 'pendiente' },
    sends: { type: Schema.Types.Mixed, default: () => [] },
    voided: { type: new Schema({ at: Date, userId: Schema.Types.ObjectId, reason: String }, { _id: false }), default: null },
    userId: { type: Schema.Types.ObjectId, default: null },
    version: { type: Number, default: 0 },
    example: { type: Boolean, default: false },
  },
  { timestamps: true, versionKey: false },
);
remitoSchema.index({ pointOfSale: 1, number: 1 }, { unique: true });
remitoSchema.index({ customerId: 1, issuedAt: -1 });
remitoSchema.index({ issuedAt: -1 });

// 5.18: venta en curso (una por usuario, `paused: false`) y ventas en pausa.
export interface PosDraftDoc {
  _id: Types.ObjectId;
  userId: Types.ObjectId;
  customerId: Types.ObjectId | null;
  items: { productId: string; variantId: string; qty: number; unitPriceCents?: number; discountPct?: number }[];
  discountPct: number;
  posMethod: string;
  buyerName: string;
  buyerDocument: string;
  docChoice?: string;
  paused: boolean;
  pausedAt: Date | null;
  updatedAt: Date;
}

export const posDraftSchema = new Schema<PosDraftDoc>(
  {
    userId: { type: Schema.Types.ObjectId, required: true },
    customerId: { type: Schema.Types.ObjectId, default: null },
    items: { type: Schema.Types.Mixed, default: () => [] },
    discountPct: { type: Number, default: 0 },
    posMethod: { type: String, default: 'efectivo' },
    buyerName: { type: String, default: '' },
    buyerDocument: { type: String, default: '' },
    docChoice: { type: String, default: 'remito' },
    paused: { type: Boolean, default: false },
    pausedAt: { type: Date, default: null },
  },
  { timestamps: true, versionKey: false, collection: 'posDrafts' },
);
// Una sola venta en curso por usuario.
posDraftSchema.index({ userId: 1 }, { unique: true, partialFilterExpression: { paused: false } });
posDraftSchema.index({ paused: 1, pausedAt: -1 });

export const BILLING_MODELS = { Remito: remitoSchema, PosDraft: posDraftSchema } as const;
