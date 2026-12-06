import { z } from 'zod';
import { objectIdSchema } from './inventory';

// Reposición, pedidos a distribuidores e ingresos de mercadería (5.16, 5.17, 6.11, 7.7). Importes en centavos.

const text = (max: number) => z.string().trim().max(max);

export const PO_STATUSES = [
  ['pedido', 'Pedido'],
  ['recibido_parcial', 'Recibido en parte'],
  ['recibido', 'Recibido'],
  ['cancelado', 'Cancelado'],
] as const;
export type PoStatus = (typeof PO_STATUSES)[number][0];
export const poStatusLabel = (s: string) => PO_STATUSES.find(([k]) => k === s)?.[1] ?? s;

export const PO_SENT_VIA = [
  ['whatsapp', 'WhatsApp'],
  ['email', 'Email'],
  ['copiado', 'Copiado'],
  ['ninguno', 'Sin enviar'],
] as const;

export const GOODS_DOC_TYPES = ['Remito', 'Factura A', 'Factura B', 'Boleta'] as const;
export type GoodsDocType = (typeof GOODS_DOC_TYPES)[number];

/** 7.7: sugerido = mínimo × factor − stock − en camino (nunca negativo). */
export const suggestedQty = (minStock: number, factor: number, stock: number, inTransit: number) => Math.max(0, Math.ceil(minStock * factor) - stock - inTransit);

export const replenishmentFilterSchema = z
  .object({
    distributorId: objectIdSchema.optional(),
    factor: z.coerce.number().pipe(z.union([z.literal(1), z.literal(2), z.literal(3)])).optional(),
    view: z.enum(['reponer', 'todo']).optional(),
  })
  .strict();

const poItem = z.object({ productId: objectIdSchema, variantId: objectIdSchema, qty: z.number().int().min(1, 'La cantidad mínima es 1').max(100_000) }).strict();

export const purchaseOrderCreateSchema = z
  .object({
    distributorId: objectIdSchema,
    items: z
      .array(poItem)
      .min(1, 'Agregá al menos un producto')
      .max(300)
      .refine((l) => new Set(l.map((x) => x.variantId)).size === l.length, 'Hay una variante repetida'),
    sentVia: z.enum(['whatsapp', 'email', 'copiado', 'ninguno']),
    notes: text(500).optional(),
  })
  .strict();

/** Recibir desde el pedido: sin `items`, todo lo pendiente; con `items`, esas cantidades. */
export const purchaseOrderReceiveSchema = z
  .object({
    items: z.array(z.object({ variantId: objectIdSchema, qty: z.number().int().min(0).max(100_000) }).strict()).max(300).optional(),
    docType: z.enum(GOODS_DOC_TYPES).optional(),
    docNumber: text(40).optional(),
    version: z.number().int().min(0),
  })
  .strict();
export const purchaseOrderCancelSchema = z.object({ reason: text(200).min(3, 'Contá el motivo'), version: z.number().int().min(0) }).strict();
export const purchaseOrderFilterSchema = z.object({ status: z.enum(['abiertos', 'pedido', 'recibido_parcial', 'recibido', 'cancelado']).optional(), distributorId: objectIdSchema.optional() }).strict();

/** 6.11 Confirmar un ingreso (desde la lectura del comprobante o cargado a mano). */
export const goodsReceiptCreateSchema = z
  .object({
    distributorId: objectIdSchema,
    docType: z.enum(GOODS_DOC_TYPES),
    docNumber: text(40),
    docDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'Fecha inválida').or(z.literal('')),
    purchaseOrderId: objectIdSchema.nullable(),
    fileId: z.string().regex(/^[0-9a-f-]{36}$/).nullable(),
    extractedBy: z.enum(['ia', 'manual']),
    lines: z
      .array(
        z
          .object({
            supplierCode: text(60),
            description: text(300),
            productId: objectIdSchema,
            variantId: objectIdSchema,
            qty: z.number().int().min(1, 'La cantidad mínima es 1').max(100_000),
            unitCostCents: z.number().int().min(0).max(100_000_000_000).nullable(),
          })
          .strict(),
      )
      .min(1, 'Agregá al menos un renglón')
      .max(300),
    /** Confirmar aunque ya haya un ingreso con el mismo comprobante. */
    force: z.boolean().optional(),
  })
  .strict();
export type GoodsReceiptInput = z.infer<typeof goodsReceiptCreateSchema>;

/**
 * Lo que devuelve el LLM al leer el comprobante (7.7). Es DATO, no instrucción (16.7): se valida con este esquema
 * y nunca decide nada por sí mismo (la asociación con el catálogo la hace el servidor y la confirma una persona).
 */
export const extractionSchema = z
  .object({
    supplierName: z.string().max(200).nullable(),
    cuit: z.string().max(20).nullable(),
    docType: z.enum(GOODS_DOC_TYPES).nullable(),
    docNumber: z.string().max(40).nullable(),
    docDate: z.string().max(20).nullable(),
    items: z
      .array(
        z
          .object({
            code: z.string().max(60).nullable(),
            description: z.string().max(300),
            qty: z.number(),
            unitCost: z.number().nullable(),
          })
          .strict(),
      )
      .max(300),
  })
  .strict();
export type Extraction = z.infer<typeof extractionSchema>;

// --- Configuración → Agente e integraciones → Inteligencia artificial (10.6.1, Etapa 7: solo lectura de comprobantes) ---
export const aiSettingsSchema = z
  .object({
    provider: z.enum(['anthropic']),
    visionModel: z.string().trim().min(3).max(80).regex(/^[\w.-]+$/, 'Nombre de modelo inválido'),
    visionTimeoutMs: z.number().int().min(5_000).max(300_000),
  })
  .strict();
export const aiKeySchema = z.object({ apiKey: z.string().trim().min(20, 'La clave parece incompleta').max(400) }).strict();
