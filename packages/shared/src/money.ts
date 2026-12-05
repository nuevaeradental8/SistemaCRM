// Dinero en centavos enteros (3.1). Porcentajes en puntos básicos (bps): 21% = 2100.
// Se redondea por renglón (half-up, alejándose de cero) antes de sumar.

/** a/b redondeado half-up alejándose de cero. a y b enteros, b > 0. */
export function divRound(a: number, b: number): number {
  if (!Number.isSafeInteger(a) || !Number.isSafeInteger(b) || b <= 0) throw new RangeError('divRound: enteros inválidos');
  const sign = a < 0 ? -1 : 1;
  const abs = Math.abs(a);
  return sign * Math.floor((abs * 2 + b) / (b * 2));
}

/** Porcentaje (puede tener decimales, p. ej. 7.5) a puntos básicos enteros. */
export function pctToBps(pct: number): number {
  if (!Number.isFinite(pct) || pct < 0 || pct > 100) throw new RangeError('Porcentaje fuera de rango (0 a 100)');
  return Math.round(pct * 100);
}

/** Importe después de aplicar un descuento en %. */
export function applyDiscount(cents: number, discountPct = 0): number {
  return cents - divRound(cents * pctToBps(discountPct), 10_000);
}

/** Neto del renglón: precio unitario × cantidad, con descuento del renglón. */
export function lineNet(unitPriceCents: number, qty: number, discountPct = 0): number {
  if (!Number.isSafeInteger(unitPriceCents)) throw new RangeError('El precio tiene que estar en centavos enteros');
  if (!Number.isSafeInteger(qty) || qty <= 0) throw new RangeError('La cantidad tiene que ser un entero mayor a 0');
  return applyDiscount(unitPriceCents * qty, discountPct);
}

/** IVA de un neto, con la alícuota en bps (2100 = 21%). */
export function vatOf(netCents: number, vatRateBps: number): number {
  return divRound(netCents * vatRateBps, 10_000);
}

export interface TotalsLine {
  unitPriceCents: number;
  qty: number;
  discountPct?: number;
  vatRate: number;
}

export interface Totals {
  grossCents: number;
  discountCents: number;
  netCents: number;
  vatCents: number;
  totalCents: number;
}

/** Totales de un documento. El descuento general se aplica renglón por renglón (redondeo por renglón). */
export function computeTotals(lines: TotalsLine[], generalDiscountPct = 0): Totals {
  let grossCents = 0;
  let netCents = 0;
  let vatCents = 0;
  for (const l of lines) {
    grossCents += l.unitPriceCents * l.qty;
    const net = applyDiscount(lineNet(l.unitPriceCents, l.qty, l.discountPct), generalDiscountPct);
    netCents += net;
    vatCents += vatOf(net, l.vatRate);
  }
  return { grossCents, discountCents: grossCents - netCents, netCents, vatCents, totalCents: netCents + vatCents };
}

/** Formato argentino: `$ 1.234,56` (negativos: `-$ 1.234,56`). */
export function formatARS(cents: number): string {
  if (!Number.isSafeInteger(cents)) throw new RangeError('formatARS espera centavos enteros');
  const abs = Math.abs(cents);
  const int = Math.floor(abs / 100)
    .toString()
    // eslint-disable-next-line security/detect-unsafe-regex -- sobre los dígitos de un entero
    .replace(/\B(?=(\d{3})+(?!\d))/g, '.');
  const dec = (abs % 100).toString().padStart(2, '0');
  return `${cents < 0 ? '-' : ''}$ ${int},${dec}`;
}

/** Texto ingresado por el usuario ("1.234,5" o "1234.50") a centavos. Devuelve null si no es válido. */
export function parseARS(input: string): number | null {
  const s = input.replace(/[$\s]/g, '');
  if (s.length > 20) return null; // los importes reales son cortos; corta antes de las regex
  // eslint-disable-next-line security/detect-unsafe-regex -- entrada de 20 caracteres como máximo
  if (!/^-?\d{1,3}(\.\d{3})*(,\d{1,2})?$|^-?\d+([.,]\d{1,2})?$/.test(s)) return null;
  const normalized = /,\d{1,2}$/.test(s) || /\.\d{3}/.test(s) ? s.replace(/\./g, '').replace(',', '.') : s.replace(',', '.');
  const [i = '0', d = ''] = normalized.replace('-', '').split('.');
  const cents = Number(i) * 100 + Number(d.padEnd(2, '0'));
  return s.startsWith('-') ? -cents : cents;
}
