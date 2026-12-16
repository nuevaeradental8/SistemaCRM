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

// 5.3
export interface DistributorDoc extends Audited {
  _id: Types.ObjectId;
  name: string;
  cuit: string;
  contactName: string;
  phone: string;
  email: string;
  paymentTerms: string | null;
  leadTimeDays: number | null;
  notes: string;
  priceListUpdatedAt: Date | null;
  active: boolean;
  example: boolean;
  createdAt: Date;
  updatedAt: Date;
}

export const distributorSchema = new Schema<DistributorDoc>(
  {
    name: { type: String, required: true, trim: true },
    cuit: { type: String, default: '' },
    contactName: { type: String, default: '' },
    phone: { type: String, default: '' },
    email: { type: String, default: '' },
    paymentTerms: { type: String, default: null },
    leadTimeDays: { type: Number, default: null },
    notes: { type: String, default: '' },
    priceListUpdatedAt: { type: Date, default: null },
    active: { type: Boolean, default: true },
    example: { type: Boolean, default: false },
    ...audit,
  },
  { timestamps: true, optimisticConcurrency: true },
);
distributorSchema.index({ name: 1 });

// 5.4 — el stock vive en la variante.
export interface VariantDoc {
  _id: Types.ObjectId;
  name: string;
  barcode?: string;
  stock: number;
  minStock: number;
}

export interface ProductDoc extends Audited {
  _id: Types.ObjectId;
  sku: string;
  name: string;
  brand: string;
  category: string;
  distributorId: Types.ObjectId | null;
  unit: string;
  priceCents: number;
  vatRate: number;
  lastCostCents: number | null;
  photoFileId: string | null;
  thumbFileId: string | null;
  active: boolean;
  searchText: string;
  /** Concurrencia optimista de los datos editables (3.4). El stock no la cambia. */
  version: number;
  variants: VariantDoc[];
  example: boolean;
  createdAt: Date;
  updatedAt: Date;
}

const variantSchema = new Schema<VariantDoc>({
  name: { type: String, required: true },
  barcode: { type: String },
  stock: { type: Number, required: true, min: 0, validate: Number.isInteger },
  minStock: { type: Number, required: true, min: 0, default: 0 },
});

export const productSchema = new Schema<ProductDoc>(
  {
    sku: { type: String, required: true, unique: true, uppercase: true, trim: true },
    name: { type: String, required: true, trim: true },
    brand: { type: String, default: '' },
    category: { type: String, required: true },
    distributorId: { type: Schema.Types.ObjectId, default: null },
    unit: { type: String, default: '' },
    priceCents: { type: Number, required: true, min: 1, validate: Number.isInteger },
    vatRate: { type: Number, default: 2100 },
    lastCostCents: { type: Number, default: null },
    photoFileId: { type: String, default: null },
    thumbFileId: { type: String, default: null },
    active: { type: Boolean, default: true },
    searchText: { type: String, default: '' },
    version: { type: Number, default: 0 },
    variants: { type: [variantSchema], required: true },
    example: { type: Boolean, default: false },
    ...audit,
  },
  { timestamps: true, versionKey: false },
);
productSchema.index({ distributorId: 1 });
productSchema.index({ category: 1 });
productSchema.index({ brand: 1 });
productSchema.index({ active: 1, name: 1 });

/**
 * Unicidad de códigos de barras entre variantes de distintos productos.
 * ponytail: un índice único multikey sobre variants.barcode choca con las variantes sin código (todas indexan null),
 * así que cada código reserva un documento propio con _id = código, dentro de la misma transacción.
 */
export const barcodeSchema = new Schema(
  {
    _id: { type: String, required: true },
    productId: { type: Schema.Types.ObjectId, required: true },
    variantId: { type: Schema.Types.ObjectId, required: true },
  },
  { versionKey: false },
);

// 5.5 — libro de movimientos, solo inserción [CRÍTICO].
export const STOCK_REASONS = ['order_confirmed', 'order_reverted', 'pos_sale', 'remito_voided', 'purchase_receipt', 'po_received', 'adjustment', 'return', 'return_voided'] as const;
export type StockReason = (typeof STOCK_REASONS)[number];

export const stockMovementSchema = new Schema(
  {
    productId: { type: Schema.Types.ObjectId, required: true },
    variantId: { type: Schema.Types.ObjectId, required: true },
    sku: { type: String, required: true },
    variantName: { type: String, required: true },
    qty: { type: Number, required: true, validate: Number.isInteger },
    balanceAfter: { type: Number, required: true },
    reason: { type: String, enum: STOCK_REASONS, required: true },
    refType: { type: String, default: null },
    refId: { type: String, default: null },
    note: { type: String, default: '' },
    userId: { type: Schema.Types.ObjectId, default: null },
    at: { type: Date, required: true, default: () => new Date() },
  },
  { versionKey: false, collection: 'stockMovements' },
);
stockMovementSchema.index({ productId: 1, at: -1 });
stockMovementSchema.index({ at: -1 });

// 5.6
export const priceChangeSchema = new Schema(
  {
    userId: { type: Schema.Types.ObjectId, default: null },
    at: { type: Date, required: true, default: () => new Date() },
    scope: { type: String, enum: ['manual', 'bulk', 'pricelist_import'], required: true },
    filter: { type: Schema.Types.Mixed, default: null },
    rule: { type: Schema.Types.Mixed, default: null },
    description: { type: String, default: '' },
    items: [
      new Schema(
        { productId: Schema.Types.ObjectId, sku: String, name: String, fromCents: Number, toCents: Number },
        { _id: false },
      ),
    ],
  },
  { versionKey: false, minimize: false, collection: 'priceChanges' },
);
priceChangeSchema.index({ at: -1 });
priceChangeSchema.index({ 'items.productId': 1, at: -1 });

export const INVENTORY_MODELS = {
  Distributor: distributorSchema,
  Product: productSchema,
  Barcode: barcodeSchema,
  StockMovement: stockMovementSchema,
  PriceChange: priceChangeSchema,
} as const;
