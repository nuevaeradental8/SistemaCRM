import { z } from 'zod';
import { divRound } from './money';

// Inventario (5.3–5.6, 6.12, 7.7). Precios en centavos enteros, sin IVA.

const text = (max = 200) => z.string().trim().max(max);
export const objectIdSchema = z.string().regex(/^[a-f0-9]{24}$/, 'Identificador inválido');

/** Normaliza para buscar: minúsculas y sin tildes. */
export const normalizeSearch = (s: string) =>
  s
    .normalize('NFD')
    .replace(/[̀-ͯ]/g, '')
    .toLowerCase()
    .trim();

/** Dígito verificador GTIN (EAN-8, UPC-A, EAN-13, GTIN-14). */
export function gtinValid(code: string): boolean {
  if (!/^(\d{8}|\d{12,14})$/.test(code)) return false;
  const digits = [...code].map(Number);
  const check = digits.pop()!;
  const sum = digits.reverse().reduce((acc, d, i) => acc + d * (i % 2 === 0 ? 3 : 1), 0);
  return (10 - (sum % 10)) % 10 === check;
}

/** Completa un EAN-13 a partir de sus 12 primeros dígitos. */
export function ean13(first12: string): string {
  const digits = [...first12].map(Number);
  const sum = digits.reduce((acc, d, i) => acc + d * (i % 2 === 0 ? 1 : 3), 0);
  return first12 + ((10 - (sum % 10)) % 10);
}

const barcodeSchema = z
  .string()
  .trim()
  .refine((s) => s === '' || gtinValid(s), 'Código de barras inválido (EAN-13: 13 dígitos con verificador)');

export const VAT_RATES = [0, 1050, 2100, 2700] as const;
export const PAYMENT_TERMS = ['Contado', '15 días', '30 días', '45 días', '60 días'] as const;

export const skuSchema = z
  .string()
  .trim()
  .toUpperCase()
  .regex(/^[A-Z0-9][A-Z0-9._%/-]{1,39}$/, 'SKU: letras, números y - . _ / %, hasta 40 caracteres');

const priceCents = z.number().int('El precio va en centavos enteros').positive('El precio tiene que ser mayor a cero').max(10_000_000_000);
const qty = z.number().int().min(0).max(1_000_000);

export const variantInputSchema = z
  .object({
    _id: objectIdSchema.optional(),
    name: text(40).min(1, 'La variante necesita un nombre'),
    barcode: barcodeSchema.optional(),
    minStock: qty,
    /** Solo al crear el producto o una variante nueva: stock inicial (genera un movimiento). */
    stock: qty.optional(),
  })
  .strict();

const productBase = {
  name: text(150).min(1, 'Falta el nombre'),
  brand: text(60).optional(),
  category: text(40).min(1, 'Elegí una categoría'),
  distributorId: objectIdSchema.nullable().optional(),
  unit: text(40).optional(),
  vatRate: z
    .number()
    .int()
    .refine((v) => (VAT_RATES as readonly number[]).includes(v), 'Alícuota de IVA inválida')
    .default(2100),
  lastCostCents: z.number().int().min(0).nullable().optional(),
  active: z.boolean().optional(),
};

const uniqueVariants = <T extends { name: string; barcode?: string }[]>(vs: T, ctx: z.RefinementCtx) => {
  const names = vs.map((v) => v.name.toLowerCase());
  if (new Set(names).size !== names.length) ctx.addIssue({ code: 'custom', message: 'Hay variantes con el mismo nombre' });
  const codes = vs.map((v) => v.barcode).filter(Boolean);
  if (new Set(codes).size !== codes.length) ctx.addIssue({ code: 'custom', message: 'Hay variantes con el mismo código de barras' });
};

export const productCreateSchema = z
  .object({ ...productBase, sku: skuSchema, priceCents, variants: z.array(variantInputSchema).min(1).max(50) })
  .strict()
  .superRefine((p, ctx) => uniqueVariants(p.variants, ctx));

export const productUpdateSchema = z
  .object({ ...productBase, version: z.number().int().min(0), variants: z.array(variantInputSchema).min(1).max(50) })
  .strict()
  .superRefine((p, ctx) => uniqueVariants(p.variants, ctx));

export const pricePatchSchema = z.object({ priceCents, version: z.number().int().min(0) }).strict();
/** Sin `variantId`, el mínimo de todas las variantes del producto; con `variantId`, solo de esa (Reposición, 7.7). */
export const minStockSchema = z.object({ minStock: qty, variantId: objectIdSchema.optional() }).strict();

export const stockAdjustSchema = z
  .object({
    variantId: objectIdSchema,
    /** `set`: el conteo físico (queda en ese valor). `delta`: suma o resta. */
    mode: z.enum(['set', 'delta']),
    value: z.number().int().min(-1_000_000).max(1_000_000),
    reason: text(200).min(3, 'Escribí el motivo del ajuste'),
  })
  .strict()
  .refine((a) => a.mode === 'delta' || a.value >= 0, 'El conteo no puede ser negativo')
  .refine((a) => a.mode === 'set' || a.value !== 0, 'El ajuste no puede ser cero');

export const STOCK_STATES = ['alerta', 'sin_stock', 'bajo_minimo', 'ok'] as const;
export type StockState = (typeof STOCK_STATES)[number];

export const productFilterSchema = z
  .object({
    q: text(100).optional(),
    distributorId: objectIdSchema.optional(),
    category: text(40).optional(),
    brand: text(60).optional(),
    stockState: z.enum(STOCK_STATES).optional(),
    includeInactive: z.coerce.boolean().optional(),
  })
  .strict();
export type ProductFilter = z.infer<typeof productFilterSchema>;

// ---------- Cambio masivo de precios (6.12) ----------

export const ROUNDINGS = [1, 10, 100, 500] as const;
export const priceRuleSchema = z
  .object({
    type: z.enum(['pct', 'pctDown', 'amount']),
    /** pct/pctDown: porcentaje (puede tener decimales). amount: centavos a sumar. */
    value: z.number().positive('El valor tiene que ser mayor a cero'),
    /** En pesos: redondea el precio sin IVA al múltiplo más cercano. */
    rounding: z.union([z.literal(1), z.literal(10), z.literal(100), z.literal(500)]),
  })
  .strict()
  .refine((r) => r.type !== 'pctDown' || r.value < 100, 'No se puede bajar 100% o más')
  .refine((r) => r.type === 'amount' || r.value <= 1000, 'Porcentaje fuera de rango')
  .refine((r) => r.type !== 'amount' || Number.isInteger(r.value), 'El monto va en centavos enteros');
export type PriceRule = z.infer<typeof priceRuleSchema>;

/** Precio nuevo según la regla, redondeado a `rounding` pesos. Nunca menos de $1. */
export function applyPriceRule(priceCents: number, rule: PriceRule): number {
  let n: number;
  if (rule.type === 'amount') n = priceCents + rule.value;
  else {
    const bps = Math.round(rule.value * 100); // 7,5% → 750
    n = divRound(priceCents * (rule.type === 'pct' ? 10_000 + bps : 10_000 - bps), 10_000);
  }
  const unit = rule.rounding * 100;
  n = divRound(n, unit) * unit;
  return Math.max(100, n);
}

export const bulkPriceSchema = z
  .object({
    mode: z.enum(['preview', 'apply']),
    filter: productFilterSchema,
    rule: priceRuleSchema,
    exclude: z.array(objectIdSchema).max(5000).default([]),
  })
  .strict();

export const importModeSchema = z.enum(['actualizar', 'precio', 'omitir']);

// ---------- Distribuidores (5.3) ----------

export const distributorSchema = z
  .object({
    name: text(120).min(1, 'Falta el nombre'),
    cuit: z.string().regex(/^\d{11}$/, 'El CUIT tiene 11 dígitos, sin guiones').or(z.literal('')).optional(),
    contactName: text(80).optional(),
    phone: text(40).optional(),
    email: z.string().trim().toLowerCase().email('Email inválido').or(z.literal('')).optional(),
    paymentTerms: z.enum(PAYMENT_TERMS).optional(),
    leadTimeDays: z.number().int().min(0).max(180).nullable().optional(),
    notes: text(1000).optional(),
    active: z.boolean().optional(),
  })
  .strict();

// ---------- Configuración → Inventario (7.11) ----------

export const inventorySettingsSchema = z
  .object({
    defaultMinPerVariant: qty,
    replenishmentFactor: z.number().min(1).max(3),
    strictStock: z.boolean(),
    barcodeScanner: z.object({ suffix: z.enum(['Enter', 'Tab']), minLength: z.number().int().min(4).max(20) }).strict(),
  })
  .strict();

export const CATALOG_LISTS = ['categories', 'brands', 'units'] as const;
export type CatalogList = (typeof CATALOG_LISTS)[number];
export const CATALOG_LIST_FIELD: Record<CatalogList, 'category' | 'brand' | 'unit'> = {
  categories: 'category',
  brands: 'brand',
  units: 'unit',
};
export const catalogItemSchema = z.object({ name: text(60).min(1) }).strict();
export const catalogRenameSchema = z.object({ from: text(60).min(1), to: text(60).min(1) }).strict();
