import { z } from 'zod';
import { objectIdSchema } from './inventory';
import { applyDiscount, divRound, vatOf } from './money';

// Facturación electrónica ARCA y Círculo (5.12, 6.7, 6.8, 7.9, 9). Importes en centavos enteros.

export type Letter = 'A' | 'B';
export type InvoiceType = 'factura' | 'nota_credito' | 'nota_debito';

/** 9.2: códigos de comprobante de ARCA. */
export const CBTE_TIPO: Record<InvoiceType, Record<Letter, number>> = {
  factura: { A: 1, B: 6 },
  nota_debito: { A: 2, B: 7 },
  nota_credito: { A: 3, B: 8 },
};
export const invoiceTypeLabel = (t: InvoiceType) => (t === 'factura' ? 'Factura' : t === 'nota_credito' ? 'Nota de crédito' : 'Nota de débito');

/** 9.2: A para Responsable Inscripto, B para el resto. Se puede cambiar antes de emitir. TODO(confirmar) 15.3 con el contador. */
export const defaultLetter = (ivaCondition: string): Letter => (ivaCondition === 'Responsable Inscripto' ? 'A' : 'B');

/** Condición frente al IVA del receptor (RG 5616, `CondicionIVAReceptorId`). */
export const IVA_CONDITION_ID: Record<string, number> = { 'Responsable Inscripto': 1, Exento: 4, 'Consumidor Final': 5, Monotributo: 6 };

/** Alícuotas de IVA de ARCA (`AlicIva.Id`) por alícuota en bps. */
export const ARCA_VAT_ID: Record<number, number> = { 0: 3, 1050: 4, 2100: 5, 2700: 6 };

/** Documento del receptor: CUIT (80), DNI (96) o consumidor final sin identificar (99). */
export function receptorDoc(document: string): { docTipo: number; docNro: string } {
  const d = document.replace(/\D/g, '');
  if (d.length === 11) return { docTipo: 80, docNro: d };
  if (d.length === 7 || d.length === 8) return { docTipo: 96, docNro: d };
  return { docTipo: 99, docNro: '0' };
}

export const formatInvoiceNumber = (pointOfSale: number, number: number | null) =>
  `${String(pointOfSale).padStart(4, '0')}-${number === null ? 'pendiente' : String(number).padStart(8, '0')}`;

/** Renglón de factura: el neto ya trae los descuentos del remito (o del renglón manual). */
export interface InvoiceLine {
  description: string;
  sku: string;
  qty: number;
  unitPriceCents: number;
  netCents: number;
  vatRate: number;
  kind: 'item' | 'surcharge';
}

export interface InvoiceTotals {
  grossCents: number;
  discountCents: number;
  netCents: number;
  vatCents: number;
  totalCents: number;
  /** Por alícuota, como lo pide ARCA. */
  vat: { rate: number; baseCents: number; vatCents: number }[];
}

/**
 * Totales de la factura: el descuento general se aplica renglón por renglón (como en pedidos) y el IVA por renglón.
 * Los renglones de recargo no se descuentan.
 */
export function invoiceTotals(lines: Pick<InvoiceLine, 'netCents' | 'vatRate' | 'kind'>[], discountPct = 0): InvoiceTotals {
  let grossCents = 0;
  let netCents = 0;
  let vatCents = 0;
  let discountCents = 0;
  const byRate = new Map<number, { baseCents: number; vatCents: number }>();
  for (const l of lines) {
    grossCents += l.netCents;
    const net = l.kind === 'surcharge' ? l.netCents : applyDiscount(l.netCents, discountPct);
    discountCents += l.netCents - net;
    const vat = vatOf(net, l.vatRate);
    netCents += net;
    vatCents += vat;
    const r = byRate.get(l.vatRate) ?? { baseCents: 0, vatCents: 0 };
    byRate.set(l.vatRate, { baseCents: r.baseCents + net, vatCents: r.vatCents + vat });
  }
  return {
    grossCents,
    discountCents,
    netCents,
    vatCents,
    totalCents: netCents + vatCents,
    vat: [...byRate.entries()].sort(([a], [b]) => a - b).map(([rate, v]) => ({ rate, ...v })),
  };
}

/** Recargo del Círculo sobre el neto (con el descuento aplicado), como renglón aparte. */
export const circuloSurchargeNet = (netAfterDiscountCents: number, bps: number) => divRound(netAfterDiscountCents * bps, 10_000);

/** Cuotas: el resto de la división va en la primera. */
export function installmentsOf(totalCents: number, n: number): number[] {
  const base = Math.floor(totalCents / n);
  return Array.from({ length: n }, (_, i) => (i === 0 ? totalCents - base * (n - 1) : base));
}

/** Período 'YYYY-MM' de la cuota 1: el del día de la factura, o el siguiente si se emitió después del día de cierre. */
export function firstPeriod(dateAR: string, closingDay: number): string {
  const [y, m, d] = dateAR.split('-').map(Number) as [number, number, number];
  return d > closingDay ? addMonths(`${y}-${String(m).padStart(2, '0')}`, 1) : `${y}-${String(m).padStart(2, '0')}`;
}
export function addMonths(period: string, n: number): string {
  const [y, m] = period.split('-').map(Number) as [number, number];
  const t = y * 12 + (m - 1) + n;
  return `${Math.floor(t / 12)}-${String((t % 12) + 1).padStart(2, '0')}`;
}

// --- Esquemas ---
const letter = z.enum(['A', 'B']);
const text = (max: number) => z.string().trim().max(max);
const pct = z.number().min(0).max(100);
export const INVOICE_PAYMENTS = [
  ['cuenta_corriente', 'Cuenta corriente'],
  ['cobrado', 'Ya cobrado'],
  ['circulo', 'Círculo Odontológico'],
] as const;
export type InvoicePayment = (typeof INVOICE_PAYMENTS)[number][0];

export const invoicePaymentSchema = z
  .object({
    method: z.enum(['cuenta_corriente', 'cobrado', 'circulo']),
    installments: z.union([z.literal(1), z.literal(3), z.literal(6)]).optional(),
  })
  .strict()
  .refine((p) => p.method !== 'circulo' || p.installments, { message: 'Elegí la cantidad de cuotas del Círculo', path: ['installments'] });

/** 6.7 Facturar uno o varios remitos del mismo cliente. `manual`: cargarla a mano en ARCA (9.4) aunque el modo sea webservice. */
export const invoiceFromRemitosSchema = z
  .object({
    customerId: objectIdSchema,
    remitoIds: z.array(objectIdSchema).min(1, 'Elegí al menos un remito').max(100),
    letter,
    discountPct: pct,
    payment: invoicePaymentSchema,
    manual: z.boolean().optional(),
  })
  .strict();

/** 6.8 Factura manual: renglones libres. */
export const invoiceManualSchema = z
  .object({
    customerId: objectIdSchema,
    letter,
    lines: z
      .array(
        z
          .object({
            description: text(200).min(1, 'Escribí la descripción'),
            qty: z.number().int().min(1).max(100_000),
            unitPriceCents: z.number().int().min(1, 'El precio tiene que ser mayor a 0').max(100_000_000_000),
            vatRate: z.union([z.literal(0), z.literal(1050), z.literal(2100), z.literal(2700)]),
          })
          .strict(),
      )
      .min(1, 'Agregá al menos un renglón')
      .max(100),
    payment: invoicePaymentSchema,
    manual: z.boolean().optional(),
  })
  .strict();

/** 9.4.3 Carga de lo que emitió ARCA en "Comprobantes en línea". */
export const manualAuthorizationSchema = z
  .object({
    number: z.number().int().min(1).max(99_999_999),
    cae: z.string().regex(/^\d{14}$/, 'El CAE tiene 14 dígitos'),
    caeExpiry: z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'Fecha inválida'),
    totalCents: z.number().int().min(0),
    /** Guardar aunque el número no sea correlativo (se avisa antes). */
    force: z.boolean().optional(),
  })
  .strict();

export const invoiceVoidSchema = z.object({ reason: text(200).min(3, 'Contá el motivo') }).strict();

export const INVOICE_STATES = [
  ['pendiente', 'Solicitando CAE'],
  ['pendiente_manual', 'Pendiente de cargar en ARCA'],
  ['autorizado', 'Autorizada'],
  ['rechazado', 'Rechazada'],
  ['error', 'Error de conexión'],
] as const;
export type InvoiceState = (typeof INVOICE_STATES)[number][0];

export const invoiceFilterSchema = z
  .object({
    state: z.enum(INVOICE_STATES.map(([k]) => k) as [InvoiceState, ...InvoiceState[]]).optional(),
    customerId: objectIdSchema.optional(),
    q: text(60).optional(),
    limit: z.coerce.number().int().min(1).max(500).optional(),
  })
  .strict();

export const circuloPeriodSchema = z.object({ period: z.string().regex(/^\d{4}-(0[1-9]|1[0-2])$/, 'Período inválido (AAAA-MM)') }).strict();

// --- Configuración (7.11.2 ARCA y 7.11.3 Círculo) ---
export const arcaSettingsSchema = z
  .object({
    mode: z.enum(['webservice', 'manual']),
    env: z.enum(['homologacion', 'produccion']),
    cuit: z.string().regex(/^\d{11}$/, 'El CUIT tiene 11 dígitos, sin guiones').or(z.literal('')),
    /** Punto de venta de facturas por webservice. */
    pointOfSale: z.number().int().min(1).max(99_999),
    /** Punto de venta de "Comprobantes en línea" (modo manual). ARCA no permite el mismo en los dos sistemas. */
    manualPointOfSale: z.number().int().min(1).max(99_999),
    /** 5.7: desde este total se identifica al consumidor final. null = sin definir (no se exige). */
    cfIdentificationThresholdCents: z.number().int().min(0).max(100_000_000_000).nullable(),
  })
  .strict()
  .refine((a) => a.pointOfSale !== a.manualPointOfSale, { message: 'El punto de venta manual tiene que ser distinto del de webservice', path: ['manualPointOfSale'] });

export const circuloSettingsSchema = z
  .object({
    /** Recargo por cuotas en bps (600 = 6%). */
    surcharges: z.object({ '1': z.number().int().min(0).max(10_000), '3': z.number().int().min(0).max(10_000), '6': z.number().int().min(0).max(10_000) }).strict(),
    /** Día de cierre del período: lo facturado después va al mes siguiente. */
    closingDay: z.number().int().min(1).max(28),
    fileFormat: z.enum(['v1']),
  })
  .strict();

export const arcaCertificateSchema = z
  .object({
    certPem: z.string().trim().max(20_000).regex(/-----BEGIN CERTIFICATE-----/, 'Pegá el certificado en formato PEM'),
    /** Opcional si la clave se generó en el sistema con el CSR. */
    keyPem: z.string().trim().max(20_000).regex(/-----BEGIN (RSA )?PRIVATE KEY-----/, 'Pegá la clave privada en formato PEM').optional(),
  })
  .strict();
export const arcaCsrSchema = z.object({ organization: text(100).min(1), commonName: text(60).regex(/^[\w.-]+$/, 'Solo letras, números, guiones y puntos') }).strict();
