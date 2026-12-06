import { z } from 'zod';
import { objectIdSchema } from './inventory';
import { lineInputSchema } from './sales';

// Mostrador, caja del día y remitos (5.11, 5.18, 6.5, 6.6, 7.5). Importes en centavos enteros.

/** Medios de pago del mostrador: las claves de Configuración → Ventas y cobros con el canal "mostrador". */
export const POS_METHODS = [
  ['efectivo', 'Efectivo'],
  ['debito', 'Débito'],
  ['credito', 'Crédito'],
  ['transferencia', 'Transferencia'],
  ['qr', 'QR / Mercado Pago'],
  ['cuenta_corriente', 'Cuenta corriente'],
] as const;
export type PosMethod = (typeof POS_METHODS)[number][0];
const posKeys = POS_METHODS.map(([k]) => k) as [PosMethod, ...PosMethod[]];

/** Medio del cobro (5.13) que genera cada medio del mostrador. Cuenta corriente no genera cobro. */
export const POS_TO_PAYMENT = { efectivo: 'efectivo', debito: 'debito', credito: 'credito', transferencia: 'transferencia', qr: 'mercado_pago' } as const;

const text = (max: number) => z.string().trim().max(max);
const pct = z.number().min(0, 'El descuento va de 0 a 100').max(100, 'El descuento va de 0 a 100');
const noRepeats = (l: { variantId: string }[]) => new Set(l.map((x) => x.variantId)).size === l.length;
const REPEATED = 'Hay un producto repetido: sumá la cantidad en un solo renglón';

/** Venta en curso (se guarda sola con cada cambio). Puede estar vacía. */
export const posDraftSchema = z
  .object({
    customerId: objectIdSchema.nullable(),
    items: z.array(lineInputSchema).max(200).refine(noRepeats, REPEATED),
    discountPct: pct,
    posMethod: z.enum(posKeys),
    buyerName: text(120),
    buyerDocument: text(13),
    /** Comprobante (7.5): solo remito, o remito + factura A/B (Etapa 6). */
    docChoice: z.enum(['remito', 'remito_factura_a', 'remito_factura_b']).optional(),
  })
  .strict();
export type PosDraftInput = z.infer<typeof posDraftSchema>;

/** 6.5: cobrar. `override` autoriza superar el tope de cuenta corriente (credit.override). */
export const posCheckoutSchema = posDraftSchema
  .extend({
    customerId: objectIdSchema,
    items: z.array(lineInputSchema).min(1, 'Agregá al menos un producto').max(200).refine(noRepeats, REPEATED),
    buyerDocument: z
      .string()
      .trim()
      .refine((v) => v === '' || /^\d{7,8}$/.test(v) || /^\d{11}$/.test(v), 'El DNI tiene 7 u 8 dígitos y el CUIT 11, sin puntos ni guiones'),
    cashReceivedCents: z.number().int().min(0).max(100_000_000_000).nullable(),
    override: z.boolean().optional(),
  })
  .strict();
export type PosCheckoutInput = z.infer<typeof posCheckoutSchema>;

export const cashRegisterFilterSchema = z
  .object({
    date: z
      .string()
      .regex(/^\d{4}-\d{2}-\d{2}$/)
      .optional(),
    origin: z.enum(['local', 'pedidos']).optional(),
    userId: objectIdSchema.optional(),
  })
  .strict();

// --- Remitos ---
export const REMITO_STATES = [
  ['pendiente', 'Sin decidir'],
  ['solo_remito', 'Solo remito'],
  ['facturado', 'Facturado'],
  ['anulado', 'Anulado'],
] as const;
export type RemitoState = (typeof REMITO_STATES)[number][0];

export const remitoFilterSchema = z
  .object({
    customerId: objectIdSchema.optional(),
    state: z.enum(REMITO_STATES.map(([k]) => k) as [RemitoState, ...RemitoState[]]).optional(),
    q: text(60).optional(),
    limit: z.coerce.number().int().min(1).max(500).optional(),
  })
  .strict();

/** Decisión de factura (7.9). En la Etapa 5: dejar como remito o volver a "sin decidir". "facturar" llega con ARCA (Etapa 6). */
export const remitoDecisionSchema = z.object({ decision: z.enum(['solo_remito', 'pendiente']), version: z.number().int().min(0) }).strict();
export const remitoVoidSchema = z.object({ reason: text(200).min(3, 'Contá el motivo'), version: z.number().int().min(0) }).strict();

/** Envío de un comprobante. Email: con el PDF adjunto. WhatsApp: se registra a mano hasta la Etapa 8. */
export const docSendSchema = z
  .object({
    channel: z.enum(['whatsapp', 'email']),
    to: z.string().trim().toLowerCase().email('Email inválido').max(254).optional(),
  })
  .strict();

export const docPreviewSchema = z.object({ kind: z.enum(['remito', 'presupuesto']) }).strict();

/** Número de remito con punto de venta: 0003-00001187. */
export const formatRemitoNumber = (pointOfSale: number, number: number) => `${String(pointOfSale).padStart(4, '0')}-${String(number).padStart(8, '0')}`;
