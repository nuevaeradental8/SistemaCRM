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

// 5.8 LineItem: renglón embebido con el precio fijado al cargarlo.
export interface LineItemDoc {
  productId: Types.ObjectId;
  variantId: Types.ObjectId;
  sku: string;
  name: string;
  variantName: string;
  qty: number;
  unitPriceCents: number;
  listPriceCentsAtEntry: number;
  discountPct: number;
  vatRate: number;
  lineNetCents: number;
}

const int = { type: Number, required: true, validate: Number.isInteger };
const lineItemSchema = new Schema<LineItemDoc>(
  {
    productId: { type: Schema.Types.ObjectId, required: true },
    variantId: { type: Schema.Types.ObjectId, required: true },
    sku: { type: String, required: true },
    name: { type: String, required: true },
    variantName: { type: String, required: true },
    qty: { ...int, min: 1 },
    unitPriceCents: { ...int, min: 0 },
    listPriceCentsAtEntry: { ...int, min: 0 },
    discountPct: { type: Number, default: 0, min: 0, max: 100 },
    vatRate: { ...int },
    lineNetCents: { ...int },
  },
  { _id: false },
);

export interface TotalsDoc {
  grossCents: number;
  discountCents: number;
  netCents: number;
  vatCents: number;
  totalCents: number;
}
const totalsSchema = new Schema<TotalsDoc>({ grossCents: int, discountCents: int, netCents: int, vatCents: int, totalCents: int }, { _id: false });

export interface EventDoc {
  at: Date;
  userId: Types.ObjectId | null;
  type: string;
  data?: unknown;
}
const eventSchema = new Schema<EventDoc>({ at: Date, userId: Schema.Types.ObjectId, type: String, data: Schema.Types.Mixed }, { _id: false });

// 5.9
export interface OrderDoc extends Audited {
  _id: Types.ObjectId;
  number: string;
  customerId: Types.ObjectId;
  source: 'whatsapp' | 'manual' | 'pos';
  status: 'nuevo' | 'preparando' | 'en_tanda' | 'entregado' | 'anulado';
  items: LineItemDoc[];
  discountPct: number;
  totals: TotalsDoc;
  payment: { method: string; installments: number | null; posMethod: string | null };
  stockCommitted: boolean;
  creditOverride: { userId: Types.ObjectId; at: Date; reason: string } | null;
  quoteId: Types.ObjectId | null;
  repeatOfOrderId: Types.ObjectId | null;
  deliveryNote: string;
  delivery: {
    runId: Types.ObjectId | null;
    departedAt: Date | null;
    deliveredAt: Date | null;
    receivedBy: string;
    windowFrom: string | null;
    windowTo: string | null;
    onTime: boolean | null;
    compliance: 'en_franja' | 'antes' | 'tarde' | null;
    lateMinutes: number;
    paymentId: Types.ObjectId | null;
  };
  remitoId: Types.ObjectId | null;
  invoiceId: Types.ObjectId | null;
  invoiceDecision: 'pendiente' | 'facturar' | 'solo_remito';
  whatsappConversationId: Types.ObjectId | null;
  sellerUserId: Types.ObjectId | null;
  /** Consumidor final (5.7): nombre y DNI/CUIT del comprador, obligatorios sobre el umbral de ARCA. */
  buyerName: string;
  buyerDocument: string;
  events: EventDoc[];
  cancelled: { at: Date; userId: Types.ObjectId | null; reason: string } | null;
  version: number;
  example: boolean;
  createdAt: Date;
  updatedAt: Date;
}

export const orderSchema = new Schema<OrderDoc>(
  {
    number: { type: String, required: true },
    customerId: { type: Schema.Types.ObjectId, required: true },
    source: { type: String, enum: ['whatsapp', 'manual', 'pos'], required: true },
    status: { type: String, enum: ['nuevo', 'preparando', 'en_tanda', 'entregado', 'anulado'], required: true },
    items: { type: [lineItemSchema], required: true },
    discountPct: { type: Number, default: 0, min: 0, max: 100 },
    totals: { type: totalsSchema, required: true },
    payment: {
      method: { type: String, required: true },
      installments: { type: Number, default: null },
      posMethod: { type: String, default: null },
    },
    stockCommitted: { type: Boolean, default: false },
    creditOverride: { type: new Schema({ userId: Schema.Types.ObjectId, at: Date, reason: String }, { _id: false }), default: null },
    quoteId: { type: Schema.Types.ObjectId, default: null },
    repeatOfOrderId: { type: Schema.Types.ObjectId, default: null },
    deliveryNote: { type: String, default: '' },
    delivery: {
      runId: { type: Schema.Types.ObjectId, default: null },
      departedAt: { type: Date, default: null },
      deliveredAt: { type: Date, default: null },
      receivedBy: { type: String, default: '' },
      windowFrom: { type: String, default: null },
      windowTo: { type: String, default: null },
      onTime: { type: Boolean, default: null },
      compliance: { type: String, default: null },
      lateMinutes: { type: Number, default: 0 },
      paymentId: { type: Schema.Types.ObjectId, default: null },
    },
    remitoId: { type: Schema.Types.ObjectId, default: null },
    invoiceId: { type: Schema.Types.ObjectId, default: null },
    invoiceDecision: { type: String, default: 'pendiente' },
    whatsappConversationId: { type: Schema.Types.ObjectId, default: null },
    sellerUserId: { type: Schema.Types.ObjectId, default: null },
    buyerName: { type: String, default: '' },
    buyerDocument: { type: String, default: '' },
    events: { type: [eventSchema], default: [] },
    cancelled: { type: new Schema({ at: Date, userId: Schema.Types.ObjectId, reason: String }, { _id: false }), default: null },
    version: { type: Number, default: 0 },
    example: { type: Boolean, default: false },
    ...audit,
  },
  { timestamps: true, versionKey: false },
);
orderSchema.index({ number: 1 }, { unique: true });
orderSchema.index({ customerId: 1, createdAt: -1 });
orderSchema.index({ status: 1 });
orderSchema.index({ 'delivery.runId': 1 });
orderSchema.index({ source: 1, createdAt: -1 });

// 5.8
export interface QuoteDoc extends Audited {
  _id: Types.ObjectId;
  number: string;
  customerId: Types.ObjectId;
  status: 'borrador' | 'enviado' | 'aceptado' | 'rechazado' | 'vencido' | 'convertido';
  issuedAt: Date;
  validUntil: Date;
  items: LineItemDoc[];
  discountPct: number;
  totals: TotalsDoc;
  priceListDate: Date;
  orderId: Types.ObjectId | null;
  sends: { channel: string; at: Date; userId: Types.ObjectId | null; status: string; providerId: string | null }[];
  notes: string;
  /** Pedido por WhatsApp desde un número sin cliente: el presupuesto va a consumidor final con este contacto. */
  contact: { name: string; phone: string; conversationId: Types.ObjectId | null } | null;
  /** Emisor congelado al crear (7.11, no retroactivo). Los anteriores a la Etapa 5 no lo tienen: se usa la configuración actual. */
  issuer: unknown;
  events: EventDoc[];
  version: number;
  example: boolean;
  createdAt: Date;
  updatedAt: Date;
}

export const quoteSchema = new Schema<QuoteDoc>(
  {
    number: { type: String, required: true },
    customerId: { type: Schema.Types.ObjectId, required: true },
    status: { type: String, enum: ['borrador', 'enviado', 'aceptado', 'rechazado', 'vencido', 'convertido'], required: true },
    issuedAt: { type: Date, required: true },
    validUntil: { type: Date, required: true },
    items: { type: [lineItemSchema], required: true },
    discountPct: { type: Number, default: 0, min: 0, max: 100 },
    totals: { type: totalsSchema, required: true },
    priceListDate: { type: Date, required: true },
    orderId: { type: Schema.Types.ObjectId, default: null },
    sends: {
      type: [new Schema({ channel: String, at: Date, userId: Schema.Types.ObjectId, status: String, providerId: String }, { _id: false })],
      default: [],
    },
    notes: { type: String, default: '' },
    contact: { type: Schema.Types.Mixed, default: null },
    issuer: { type: Schema.Types.Mixed, default: null },
    events: { type: [eventSchema], default: [] },
    version: { type: Number, default: 0 },
    example: { type: Boolean, default: false },
    ...audit,
  },
  { timestamps: true, versionKey: false },
);
quoteSchema.index({ number: 1 }, { unique: true });
quoteSchema.index({ customerId: 1, createdAt: -1 });
quoteSchema.index({ status: 1, validUntil: 1 });

// 5.10. `date` es el día en hora Argentina ('YYYY-MM-DD'): así no se corre de día por la zona horaria.
export interface DeliveryRunDoc extends Audited {
  _id: Types.ObjectId;
  date: string;
  windowFrom: string;
  windowTo: string;
  driverUserId: Types.ObjectId | null;
  capacity: number;
  departedAt: Date | null;
  closedAt: Date | null;
  version: number;
  example: boolean;
  createdAt: Date;
}

export const deliveryRunSchema = new Schema<DeliveryRunDoc>(
  {
    date: { type: String, required: true },
    windowFrom: { type: String, required: true },
    windowTo: { type: String, required: true },
    driverUserId: { type: Schema.Types.ObjectId, default: null },
    capacity: { type: Number, required: true, min: 1 },
    departedAt: { type: Date, default: null },
    closedAt: { type: Date, default: null },
    version: { type: Number, default: 0 },
    example: { type: Boolean, default: false },
    ...audit,
  },
  { timestamps: true, versionKey: false, collection: 'deliveryRuns' },
);
deliveryRunSchema.index({ date: 1, windowFrom: 1 });
deliveryRunSchema.index({ driverUserId: 1, date: 1 });

export const ORDER_MODELS = { Order: orderSchema, Quote: quoteSchema, DeliveryRun: deliveryRunSchema } as const;
