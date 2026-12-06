import { z } from 'zod';
import { objectIdSchema } from './inventory';

// Clientes y cuenta corriente (5.7, 5.13–5.15, 6.9, 6.10, 7.8). Importes en centavos enteros.

const text = (max = 200) => z.string().trim().max(max);

export const IVA_CONDITIONS = ['Responsable Inscripto', 'Monotributo', 'Exento', 'Consumidor Final'] as const;

/** CUIT/CUIL: 11 dígitos con dígito verificador (módulo 11). */
export function cuitValid(cuit: string): boolean {
  if (!/^\d{11}$/.test(cuit)) return false;
  const w = [5, 4, 3, 2, 7, 6, 5, 4, 3, 2];
  const sum = w.reduce((acc, x, i) => acc + x * Number(cuit[i]), 0);
  const check = 11 - (sum % 11);
  const expected = check === 11 ? 0 : check === 10 ? 9 : check;
  return expected === Number(cuit[10]);
}

export const formatCuit = (c: string) => (/^\d{11}$/.test(c) ? `${c.slice(0, 2)}-${c.slice(2, 10)}-${c.slice(10)}` : c);

/**
 * Teléfono a E.164 (+ y dígitos). Sin código de país se asume Argentina (+54).
 * ponytail: no valida planes de numeración; si hace falta, sumar libphonenumber.
 */
export function normalizePhone(raw: string): string | null {
  const s = raw.trim();
  if (!s) return '';
  const digits = s.replace(/\D/g, '');
  const e164 = s.startsWith('+') ? `+${digits}` : s.startsWith('00') ? `+${digits.slice(2)}` : `+54${digits.replace(/^0/, '')}`;
  return /^\+\d{10,15}$/.test(e164) ? e164 : null;
}

export const cuitSchema = z
  .string()
  .trim()
  .transform((s) => s.replace(/\D/g, ''))
  .refine((s) => s === '' || cuitValid(s), 'CUIT inválido (revisá el dígito verificador)');

export const phoneSchema = z
  .string()
  .trim()
  .max(30)
  .transform((s, ctx) => {
    const p = normalizePhone(s);
    if (p === null) {
      ctx.addIssue({ code: 'custom', message: 'Teléfono inválido. Cargalo con característica, por ejemplo +54 9 223 512-3344' });
      return z.NEVER;
    }
    return p;
  });

export const PREFERRED_PAYMENTS = [
  ['transferencia', 'Transferencia'],
  ['contra_reembolso', 'Contra reembolso'],
  ['cuenta_corriente', 'Cuenta corriente'],
  ['circulo', 'Círculo'],
] as const;
export type PreferredPayment = (typeof PREFERRED_PAYMENTS)[number][0];
const prefKeys = PREFERRED_PAYMENTS.map(([k]) => k) as [PreferredPayment, ...PreferredPayment[]];

const cents = z.number().int('El importe va en centavos enteros').min(0).max(100_000_000_000);
const amount = z.number().int('El importe va en centavos enteros').positive('El monto tiene que ser mayor a cero').max(100_000_000_000);

const customerFields = {
  name: text(150).min(1, 'Cargá el nombre o la razón social'),
  cuit: cuitSchema.optional(),
  ivaCondition: z.enum(IVA_CONDITIONS),
  phone: phoneSchema.optional(),
  email: z.string().trim().toLowerCase().email('Email inválido').max(254).or(z.literal('')).optional(),
  deliveryAddress: text(200).optional(),
  notes: text(1000).optional(),
  circulo: z.object({ member: z.boolean(), license: text(30).optional() }).strict().optional(),
  preferredPayment: z.enum(prefKeys),
};

export const customerCreateSchema = z
  .object({ ...customerFields, creditLimitCents: cents.optional() })
  .strict()
  .refine((c) => c.preferredPayment !== 'circulo' || c.circulo?.member, { message: 'Solo los socios del Círculo pagan por Círculo', path: ['preferredPayment'] });

export const customerUpdateSchema = z
  .object({ ...customerFields, active: z.boolean(), version: z.number().int().min(0) })
  .strict()
  .refine((c) => c.preferredPayment !== 'circulo' || c.circulo?.member, { message: 'Solo los socios del Círculo pagan por Círculo', path: ['preferredPayment'] });

export const creditLimitSchema = z.object({ creditLimitCents: cents }).strict();

export const CUSTOMER_STATES = ['con_saldo', 'vencidos', 'sobre_tope'] as const;
export const customerFilterSchema = z
  .object({
    q: text(100).optional(),
    state: z.enum(CUSTOMER_STATES).optional(),
    circulo: z.enum(['true', 'false']).optional(),
    includeInactive: z.enum(['true', 'false']).optional(),
    limit: z.coerce.number().int().min(1).max(500).optional(),
  })
  .strict();

// --- Cobros (6.10) ---
export const PAYMENT_METHODS = [
  ['transferencia', 'Transferencia'],
  ['efectivo', 'Efectivo'],
  ['cheque', 'Cheque'],
  ['mercado_pago', 'Mercado Pago'],
  ['debito', 'Débito'],
  ['credito', 'Crédito'],
  ['liquidacion_circulo', 'Liquidación Círculo'],
] as const;
export type PaymentMethod = (typeof PAYMENT_METHODS)[number][0];
const methodKeys = PAYMENT_METHODS.map(([k]) => k) as [PaymentMethod, ...PaymentMethod[]];
export const paymentMethodLabel = (k: string | null | undefined) => PAYMENT_METHODS.find(([m]) => m === k)?.[1] ?? k ?? '';

const isoDate = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'Fecha inválida');

export const paymentCreateSchema = z
  .object({
    customerId: objectIdSchema,
    amountCents: amount,
    method: z.enum(methodKeys),
    reference: text(120).optional(),
    /** Fecha informada del cobro (hora Argentina). No puede ser futura. */
    date: isoDate.optional(),
  })
  .strict();

// --- Movimientos manuales (6.9) ---
export const ADJUSTMENT_KINDS = [
  ['monto_pendiente', 'Monto pendiente'],
  ['descuento', 'Descuento'],
  ['acreditacion', 'Acreditación'],
] as const;
export type AdjustmentKind = (typeof ADJUSTMENT_KINDS)[number][0];
const adjKeys = ADJUSTMENT_KINDS.map(([k]) => k) as [AdjustmentKind, ...AdjustmentKind[]];

export const adjustmentCreateSchema = z
  .object({
    customerId: objectIdSchema,
    kind: z.enum(adjKeys),
    amountCents: amount,
    concept: text(200).min(1, 'Cargá el concepto'),
    /** Autorizar aunque supere el tope (permiso credit.override, solo con la política "autorizar"). */
    override: z.boolean().optional(),
  })
  .strict();

export const voidSchema = z.object({ reason: text(200).min(3, 'Contá el motivo de la anulación') }).strict();

export const LEDGER_TYPES = [
  ['venta', 'Venta'],
  ['cobro', 'Cobro'],
  ['nota_credito', 'Nota de crédito'],
  ['nota_debito', 'Nota de débito'],
  ['descuento', 'Descuento'],
  ['factura_manual', 'Factura manual'],
  ['ajuste', 'Ajuste'],
] as const;
export type LedgerType = (typeof LEDGER_TYPES)[number][0];
export const ledgerTypeLabel = (k: string) => LEDGER_TYPES.find(([t]) => t === k)?.[1] ?? k;

// --- Vencidos ---
export interface LedgerLine {
  id: string;
  at: Date | string;
  debitCents: number;
  creditCents: number;
  reversalOf?: string | null;
}

/**
 * Deuda vencida a partir del libro (7.8): los créditos cancelan primero los débitos más viejos (FIFO);
 * lo que queda impago de un débito con más de `termDays + graceDays` días está vencido.
 * Un asiento anulado y su contraasiento se descartan juntos.
 */
export function overdueFromLedger(lines: LedgerLine[], now: Date, termDays: number, graceDays = 0) {
  const reversed = new Set(lines.map((l) => l.reversalOf).filter(Boolean));
  const live = lines.filter((l) => !l.reversalOf && !reversed.has(l.id)).sort((a, b) => +new Date(a.at) - +new Date(b.at));
  let pool = live.reduce((acc, l) => acc + l.creditCents, 0);
  const limit = now.getTime() - (termDays + graceDays) * 86_400_000;
  let overdueCents = 0;
  let oldest: Date | null = null;
  for (const l of live) {
    if (!l.debitCents) continue;
    const covered = Math.min(pool, l.debitCents);
    pool -= covered;
    const open = l.debitCents - covered;
    if (open > 0 && +new Date(l.at) < limit) {
      overdueCents += open;
      oldest ??= new Date(l.at);
    }
  }
  return { overdueCents, oldestOverdueAt: oldest };
}

// --- Configuración → Ventas y cobros (7.11.3) ---
export const SALES_PAYMENT_METHODS = [
  ['efectivo', 'Efectivo'],
  ['transferencia', 'Transferencia'],
  ['debito', 'Débito'],
  ['credito', 'Crédito'],
  ['qr', 'QR / Mercado Pago'],
  ['contra_reembolso', 'Contra reembolso'],
  ['cuenta_corriente', 'Cuenta corriente'],
] as const;
const salesKeys = SALES_PAYMENT_METHODS.map(([k]) => k) as [string, ...string[]];

export const salesSettingsSchema = z
  .object({
    paymentMethods: z
      .array(
        z
          .object({
            key: z.enum(salesKeys),
            label: text(40).min(1),
            active: z.boolean(),
            channels: z.array(z.enum(['mostrador', 'pedido'])).max(2),
          })
          .strict(),
      )
      .min(1)
      .max(salesKeys.length)
      .refine((l) => new Set(l.map((m) => m.key)).size === l.length, 'Medio de pago repetido'),
    defaultVatRate: z.union([z.literal(0), z.literal(1050), z.literal(2100), z.literal(2700)]),
    priceRounding: z.union([z.literal(1), z.literal(10), z.literal(100), z.literal(500)]),
    allowBelowCost: z.boolean(),
  })
  .strict();

export const creditSettingsSchema = z
  .object({
    defaultTermDays: z.number().int().min(0).max(365),
    defaultLimitCents: cents,
    overLimitPolicy: z.enum(['autorizar', 'bloquear']),
    overdueGraceDays: z.number().int().min(0).max(90),
  })
  .strict();

export const limitsSettingsSchema = z.object({ maxDiscountPct: z.number().min(0).max(100) }).strict();
