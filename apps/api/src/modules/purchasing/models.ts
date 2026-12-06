import { Schema, Types } from 'mongoose';

// 5.16 Pedidos a distribuidores.
export interface PurchaseOrderDoc {
  _id: Types.ObjectId;
  number: string;
  distributorId: Types.ObjectId;
  status: 'pedido' | 'recibido_parcial' | 'recibido' | 'cancelado';
  items: { productId: Types.ObjectId; variantId: Types.ObjectId; sku: string; name: string; variantName: string; qtyOrdered: number; qtyReceived: number }[];
  sentVia: 'whatsapp' | 'email' | 'copiado' | 'ninguno';
  notes: string;
  receiptIds: Types.ObjectId[];
  cancelled: { at: Date; userId: Types.ObjectId | null; reason: string } | null;
  userId: Types.ObjectId | null;
  version: number;
  example: boolean;
  createdAt: Date;
  updatedAt: Date;
}

export const purchaseOrderSchema = new Schema<PurchaseOrderDoc>(
  {
    number: { type: String, required: true },
    distributorId: { type: Schema.Types.ObjectId, required: true },
    status: { type: String, enum: ['pedido', 'recibido_parcial', 'recibido', 'cancelado'], required: true },
    items: { type: Schema.Types.Mixed, required: true },
    sentVia: { type: String, default: 'ninguno' },
    notes: { type: String, default: '' },
    receiptIds: { type: [Schema.Types.ObjectId], default: [] },
    cancelled: { type: Schema.Types.Mixed, default: null },
    userId: { type: Schema.Types.ObjectId, default: null },
    version: { type: Number, default: 0 },
    example: { type: Boolean, default: false },
  },
  { timestamps: true, versionKey: false, collection: 'purchaseOrders' },
);
purchaseOrderSchema.index({ number: 1 }, { unique: true });
purchaseOrderSchema.index({ distributorId: 1, status: 1 });

// 5.17 Ingresos de mercadería.
export interface GoodsReceiptLineDoc {
  supplierCode: string;
  description: string;
  productId: Types.ObjectId;
  variantId: Types.ObjectId;
  sku: string;
  name: string;
  variantName: string;
  qty: number;
  unitCostCents: number | null;
}
export interface GoodsReceiptDoc {
  _id: Types.ObjectId;
  number: string;
  distributorId: Types.ObjectId;
  docType: string;
  docNumber: string;
  docDate: string;
  purchaseOrderId: Types.ObjectId | null;
  fileId: string | null;
  extractedBy: 'ia' | 'manual';
  lines: GoodsReceiptLineDoc[];
  userId: Types.ObjectId | null;
  at: Date;
  example: boolean;
}

export const goodsReceiptSchema = new Schema<GoodsReceiptDoc>(
  {
    number: { type: String, required: true },
    distributorId: { type: Schema.Types.ObjectId, required: true },
    docType: { type: String, required: true },
    docNumber: { type: String, default: '' },
    docDate: { type: String, default: '' },
    purchaseOrderId: { type: Schema.Types.ObjectId, default: null },
    fileId: { type: String, default: null },
    extractedBy: { type: String, required: true },
    lines: { type: Schema.Types.Mixed, required: true },
    userId: { type: Schema.Types.ObjectId, default: null },
    at: { type: Date, required: true },
    example: { type: Boolean, default: false },
  },
  { versionKey: false, collection: 'goodsReceipts' },
);
goodsReceiptSchema.index({ number: 1 }, { unique: true });
goodsReceiptSchema.index({ distributorId: 1, docType: 1, docNumber: 1 });
goodsReceiptSchema.index({ at: -1 });

/** Códigos del proveedor ya asociados a una variante: el próximo comprobante los reconoce solo. */
export const supplierCodeSchema = new Schema(
  { distributorId: { type: Schema.Types.ObjectId, required: true }, code: { type: String, required: true }, productId: Schema.Types.ObjectId, variantId: Schema.Types.ObjectId },
  { versionKey: false, timestamps: true, collection: 'supplierCodes' },
);
supplierCodeSchema.index({ distributorId: 1, code: 1 }, { unique: true });

/** 16.7 / 10.6.6: qué se le pidió al proveedor de IA (sin datos de clientes) y cuánto consumió. */
export const aiUsageSchema = new Schema(
  { at: { type: Date, required: true }, kind: String, use: String, provider: String, model: String, inputTokens: Number, outputTokens: Number, costUsd: { type: Number, default: 0 }, userId: Schema.Types.ObjectId, ok: Boolean, detail: String },
  { versionKey: false, collection: 'aiUsage' },
);
aiUsageSchema.index({ at: -1 });

export const PURCHASING_MODELS = { PurchaseOrder: purchaseOrderSchema, GoodsReceipt: goodsReceiptSchema, SupplierCode: supplierCodeSchema, AiUsage: aiUsageSchema } as const;
