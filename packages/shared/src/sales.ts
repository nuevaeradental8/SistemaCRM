import { z } from 'zod';
import { objectIdSchema } from './inventory';
import { applyDiscount, computeTotals, lineNet, type Totals } from './money';

// Pedidos, presupuestos y tandas (5.8–5.10, 6.1–6.4, 7.1–7.4). Importes en centavos enteros.

const text = (max = 200) => z.string().trim().max(max);
const pct = z.number().min(0, 'El descuento va de 0 a 100').max(100, 'El descuento va de 0 a 100');
const hhmm = z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/, 'Hora inválida (HH:MM)');
const isoDate = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'Fecha inválida');

// --- Estados ---
export const ORDER_STATUSES = [
  ['nuevo', 'Nuevo'],
  ['preparando', 'En preparación'],
  ['en_tanda', 'En tanda'],
  ['entregado', 'Entregado'],
  ['anulado', 'Anulado'],
] as const;
export type OrderStatus = (typeof ORDER_STATUSES)[number][0];
export const orderStatusLabel = (s: string) => ORDER_STATUSES.find(([k]) => k === s)?.[1] ?? s;

export const QUOTE_STATUSES = [
  ['borrador', 'Borrador'],
  ['enviado', 'Enviado'],
  ['aceptado', 'Aceptado'],
  ['rechazado', 'Rechazado'],
  ['vencido', 'Vencido'],
  ['convertido', 'Convertido'],
] as const;
export type QuoteStatus = (typeof QUOTE_STATUSES)[number][0];
export const quoteStatusLabel = (s: string) => QUOTE_STATUSES.find(([k]) => k === s)?.[1] ?? s;

/** Medios de pago de un pedido (5.9). "contado" es solo de mostrador (Etapa 5). */
export const ORDER_PAYMENT_METHODS = [
  ['transferencia', 'Transferencia'],
  ['contra_reembolso', 'Contra reembolso'],
  ['cuenta_corriente', 'Cuenta corriente'],
  ['circulo', 'Círculo'],
] as const;
export type OrderPaymentMethod = (typeof ORDER_PAYMENT_METHODS)[number][0];
const orderMethodKeys = ORDER_PAYMENT_METHODS.map(([k]) => k) as [OrderPaymentMethod, ...OrderPaymentMethod[]];
export const orderPaymentLabel = (k: string) => ORDER_PAYMENT_METHODS.find(([m]) => m === k)?.[1] ?? k;
export const CIRCULO_INSTALLMENTS = [1, 3, 6] as const;

// --- Renglones ---

/** Lo que manda el editor. El servidor completa sku, nombres, IVA, precio de lista y neto. */
export const lineInputSchema = z
  .object({
    productId: objectIdSchema,
    variantId: objectIdSchema,
    qty: z.number().int('La cantidad es un entero').min(1, 'La cantidad mínima es 1').max(100_000),
    /** Sin precio: el de lista vigente (renglón nuevo) o el ya fijado (renglón existente). */
    unitPriceCents: z.number().int('El precio va en centavos enteros').min(0).max(100_000_000_000).optional(),
    discountPct: pct.optional(),
  })
  .strict();
export type LineInput = z.infer<typeof lineInputSchema>;

const lines = z
  .array(lineInputSchema)
  .min(1, 'Agregá al menos un producto')
  .max(200)
  .refine((l) => new Set(l.map((x) => x.variantId)).size === l.length, 'Hay un producto repetido: sumá la cantidad en un solo renglón');

/** Renglón guardado (5.8 LineItem). */
export interface LineItem {
  productId: string;
  variantId: string;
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

export const paymentInputSchema = z
  .object({
    method: z.enum(orderMethodKeys),
    installments: z.union([z.literal(1), z.literal(3), z.literal(6)]).optional(),
  })
  .strict()
  .refine((p) => p.method !== 'circulo' || p.installments, { message: 'Elegí la cantidad de cuotas del Círculo', path: ['installments'] });

export const orderCreateSchema = z
  .object({
    customerId: objectIdSchema,
    items: lines,
    discountPct: pct.optional(),
    payment: paymentInputSchema,
    deliveryNote: text(300).optional(),
    repeatOfOrderId: objectIdSchema.optional(),
  })
  .strict();

export const orderUpdateSchema = z
  .object({
    items: lines,
    discountPct: pct.optional(),
    payment: paymentInputSchema,
    deliveryNote: text(300).optional(),
    version: z.number().int().min(0),
  })
  .strict();

export const orderConfirmSchema = z
  .object({
    /** Autorizar aunque supere el tope (credit.override, solo con la política "autorizar"). */
    override: z.boolean().optional(),
    reason: text(200).optional(),
    /** "Pasar a transferencia" desde el aviso de tope. */
    switchToTransfer: z.boolean().optional(),
    version: z.number().int().min(0),
  })
  .strict();

export const orderVersionSchema = z.object({ version: z.number().int().min(0) }).strict();
export const orderCancelSchema = z.object({ version: z.number().int().min(0), reason: text(200).min(3, 'Contá el motivo') }).strict();
export const orderDispatchSchema = z.object({ runId: objectIdSchema.optional(), version: z.number().int().min(0) }).strict();

export const orderDeliverSchema = z
  .object({
    /** Hora de entrega del día de la tanda (hora Argentina). Sin hora: ahora. */
    time: hhmm.optional(),
    receivedBy: text(80).optional(),
    /** Contra reembolso: cómo se cobró. */
    collectedWith: z.enum(['efectivo', 'transferencia']).optional(),
    version: z.number().int().min(0),
  })
  .strict();

export const orderFilterSchema = z
  .object({
    status: z.enum(ORDER_STATUSES.map(([k]) => k) as [OrderStatus, ...OrderStatus[]]).optional(),
    customerId: objectIdSchema.optional(),
    source: z.enum(['whatsapp', 'manual', 'pos']).optional(),
    limit: z.coerce.number().int().min(1).max(500).optional(),
  })
  .strict();

// --- Presupuestos ---
export const quoteCreateSchema = z
  .object({
    customerId: objectIdSchema,
    items: lines,
    discountPct: pct.optional(),
    validityDays: z.number().int().min(1).max(365).optional(),
    notes: text(500).optional(),
  })
  .strict();

export const quoteUpdateSchema = z
  .object({
    items: lines,
    discountPct: pct.optional(),
    validityDays: z.number().int().min(1).max(365).optional(),
    notes: text(500).optional(),
    version: z.number().int().min(0),
  })
  .strict();

export const quoteSendSchema = z
  .object({
    channel: z.enum(['whatsapp', 'email']),
    /** Email: destinatario (si no, el del cliente). Sale con el PDF adjunto. */
    to: z.string().trim().toLowerCase().email('Email inválido').max(254).optional(),
    version: z.number().int().min(0),
  })
  .strict();
export const quoteRefreshSchema = z.object({ validityDays: z.number().int().min(1).max(365).optional(), version: z.number().int().min(0) }).strict();
export const quoteConvertSchema = orderUpdateSchema
  .extend({
    quoteVersion: z.number().int().min(0),
    /** Presupuesto pedido por WhatsApp desde un número sin cliente: a qué cliente va el pedido. */
    customerId: objectIdSchema.optional(),
  })
  .omit({ version: true })
  .strict();
export const quoteFilterSchema = z
  .object({
    status: z.enum(['abiertos', 'aceptado', 'convertido', 'vencido']).optional(),
    customerId: objectIdSchema.optional(),
    limit: z.coerce.number().int().min(1).max(500).optional(),
  })
  .strict();

// --- Tandas ---
export const deliveryRunCreateSchema = z
  .object({
    date: isoDate,
    windowFrom: hhmm,
    windowTo: hhmm,
    driverUserId: objectIdSchema.nullable().optional(),
    capacity: z.number().int().min(1).max(200),
  })
  .strict()
  .refine((r) => r.windowTo > r.windowFrom, { message: 'La hora de fin tiene que ser posterior a la de inicio', path: ['windowTo'] });
export const deliveryRunUpdateSchema = z
  .object({
    date: isoDate,
    windowFrom: hhmm,
    windowTo: hhmm,
    driverUserId: objectIdSchema.nullable(),
    capacity: z.number().int().min(1).max(200),
    version: z.number().int().min(0),
  })
  .strict()
  .refine((r) => r.windowTo > r.windowFrom, { message: 'La hora de fin tiene que ser posterior a la de inicio', path: ['windowTo'] });
export const deliveryRunFilterSchema = z.object({ from: isoDate.optional(), includeClosed: z.enum(['true', 'false']).optional() }).strict();

// --- Configuración → Reparto (7.11.4) ---
export const WEEKDAYS = [
  ['mon', 'Lun'],
  ['tue', 'Mar'],
  ['wed', 'Mié'],
  ['thu', 'Jue'],
  ['fri', 'Vie'],
  ['sat', 'Sáb'],
  ['sun', 'Dom'],
] as const;
const weekdayKeys = WEEKDAYS.map(([k]) => k) as [string, ...string[]];

export const deliverySettingsSchema = z
  .object({
    slots: z
      .array(
        z
          .object({ label: text(30).min(1), from: hhmm, to: hhmm })
          .strict()
          .refine((s) => s.to > s.from, { message: 'La hora de fin tiene que ser posterior a la de inicio', path: ['to'] }),
      )
      .min(1, 'Cargá al menos una franja')
      .max(10),
    weekdays: z.array(z.enum(weekdayKeys)).min(1).max(7),
    defaultCapacity: z.number().int().min(1).max(200),
    lateToleranceMin: z.number().int().min(0).max(240),
    defaultDriverUserId: objectIdSchema.nullable(),
  })
  .strict();

// --- Cálculos puros ---

/** Neto de cada renglón con su descuento y el general (redondeo por renglón, 3.1). */
export function lineNetWithGeneral(l: Pick<LineItem, 'unitPriceCents' | 'qty' | 'discountPct'>, generalDiscountPct = 0) {
  return applyDiscount(lineNet(l.unitPriceCents, l.qty, l.discountPct), generalDiscountPct);
}

export function totalsOf(items: Pick<LineItem, 'unitPriceCents' | 'qty' | 'discountPct' | 'vatRate'>[], discountPct = 0): Totals {
  return computeTotals(items, discountPct);
}

export interface OverrideLine {
  unitPriceCents: number;
  listPriceCentsAtEntry: number;
  qty: number;
  discountPct: number;
  /** Último costo del producto, si se conoce. */
  costCents?: number | null;
}

export interface OverrideResult {
  /** Descuento efectivo contra el precio de lista del renglón, en % (precio cambiado + descuentos). */
  effectivePct: number;
  belowCost: boolean;
  /** Hace falta `lines.priceOverride` (bajó el precio o hay descuento). */
  needsOverride: boolean;
  /** Hace falta `lines.priceOverrideUnlimited` (supera el umbral o queda bajo costo). */
  needsUnlimited: boolean;
}

/**
 * 7.1 y 16.3: precio por debajo de lista o con descuento pide `lines.priceOverride`; por encima de
 * `maxDiscountPct` o por debajo del costo (si no se permite vender bajo costo) pide `lines.priceOverrideUnlimited`.
 */
export function priceOverrideCheck(l: OverrideLine, generalDiscountPct: number, maxDiscountPct: number, allowBelowCost: boolean): OverrideResult {
  const list = l.listPriceCentsAtEntry * l.qty;
  const net = lineNetWithGeneral(l, generalDiscountPct);
  const effectivePct = list > 0 ? Math.max(0, Math.round(((list - net) / list) * 10_000) / 100) : 0;
  const belowCost = !allowBelowCost && l.costCents != null && l.costCents > 0 && net < l.costCents * l.qty;
  const needsUnlimited = effectivePct > maxDiscountPct || belowCost;
  return { effectivePct, belowCost, needsOverride: effectivePct > 0 || needsUnlimited, needsUnlimited };
}

/** Renglones con los precios de lista de hoy (mantiene los descuentos). `prices`: producto → precio de lista actual. */
type PricedLine = Pick<LineItem, 'unitPriceCents' | 'listPriceCentsAtEntry' | 'qty' | 'discountPct' | 'vatRate'> & { productId: string | { toString(): string } };

export function repriceLines<T extends PricedLine>(items: T[], prices: Map<string, number>): T[] {
  return items.map((i) => {
    const p = prices.get(String(i.productId)) ?? i.listPriceCentsAtEntry;
    return { ...i, unitPriceCents: p, listPriceCentsAtEntry: p, lineNetCents: lineNet(p, i.qty, i.discountPct) };
  });
}

/** 7.2 "Precios viejos": algún renglón se cargó con un precio de lista distinto del de hoy. Devuelve el total con la lista de hoy. */
export function staleQuote(items: PricedLine[], discountPct: number, prices: Map<string, number>) {
  const stale = items.some((i) => prices.has(String(i.productId)) && prices.get(String(i.productId)) !== i.listPriceCentsAtEntry);
  if (!stale) return null;
  const before = totalsOf(items, discountPct).totalCents;
  const now = totalsOf(repriceLines(items, prices), discountPct).totalCents;
  return { currentTotalCents: now, diffPct: before ? Math.round(((now - before) / before) * 1000) / 10 : 0 };
}

const minutes = (hhmmText: string) => Number(hhmmText.slice(0, 2)) * 60 + Number(hhmmText.slice(3, 5));

export type Compliance = 'en_franja' | 'antes' | 'tarde';
/** 7.4: dentro de la franja (con tolerancia), antes, o fuera de franja con los minutos de demora. */
export function deliveryCompliance(time: string, windowFrom: string, windowTo: string, toleranceMin: number): { compliance: Compliance; lateMinutes: number } {
  const t = minutes(time);
  if (t < minutes(windowFrom)) return { compliance: 'antes', lateMinutes: 0 };
  const late = t - minutes(windowTo);
  if (late > toleranceMin) return { compliance: 'tarde', lateMinutes: late };
  return { compliance: 'en_franja', lateMinutes: 0 };
}

export const complianceLabel = (c: Compliance | null | undefined, lateMinutes = 0) =>
  c === 'tarde' ? `Fuera de franja (+${lateMinutes} min)` : c === 'antes' ? 'Antes de la franja' : c === 'en_franja' ? 'En franja' : '';
