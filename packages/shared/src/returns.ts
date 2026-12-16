import { z } from 'zod';
import { objectIdSchema } from './inventory';
import { lineInputSchema } from './sales';

// 6.13 Devoluciones de clientes. Importes en centavos enteros.

export const RETURN_REASONS = [
  ['falla', 'Falla'],
  ['vencido', 'Vencido'],
  ['error_pedido', 'Error en el pedido'],
  ['cambio', 'Cambio'],
  ['otro', 'Otro'],
] as const;
export type ReturnReason = (typeof RETURN_REASONS)[number][0];

export const RETURN_SETTLEMENTS = [
  ['nota_credito', 'Nota de crédito'],
  ['credito_cc', 'Crédito en cuenta corriente'],
  ['efectivo', 'Devolución en efectivo'],
  ['cambio', 'Cambio por otro producto'],
] as const;
export type ReturnSettlement = (typeof RETURN_SETTLEMENTS)[number][0];
export const returnSettlementLabel = (k: string) => RETURN_SETTLEMENTS.find(([s]) => s === k)?.[1] ?? k;
export const returnReasonLabel = (k: string) => RETURN_REASONS.find(([s]) => s === k)?.[1] ?? k;

export const returnCreateSchema = z
  .object({
    remitoId: objectIdSchema,
    items: z
      .array(z.object({ variantId: objectIdSchema, qty: z.number().int('La cantidad es un entero').min(1).max(100_000), restock: z.boolean() }).strict())
      .min(1, 'Elegí al menos un renglón')
      .max(200),
    reason: z.enum(RETURN_REASONS.map(([k]) => k) as [ReturnReason, ...ReturnReason[]]),
    notes: z.string().trim().max(300).optional(),
    settlement: z.enum(RETURN_SETTLEMENTS.map(([k]) => k) as [ReturnSettlement, ...ReturnSettlement[]]),
    /** Cambio: lo que se lleva en su lugar (pedido nuevo). */
    exchangeItems: z.array(lineInputSchema).max(100).optional(),
    /** Solo calcular (vista previa): no guarda nada. */
    preview: z.boolean().optional(),
  })
  .strict()
  .refine((r) => r.settlement !== 'cambio' || (r.exchangeItems?.length ?? 0) > 0, { message: 'Elegí qué se lleva en el cambio', path: ['exchangeItems'] })
  .refine((r) => new Set(r.items.map((i) => i.variantId)).size === r.items.length, { message: 'Hay renglones repetidos', path: ['items'] });

export const returnVoidSchema = z.object({ reason: z.string().trim().min(3, 'Escribí el motivo').max(200) }).strict();
