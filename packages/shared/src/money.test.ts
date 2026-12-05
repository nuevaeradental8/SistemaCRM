import { describe, expect, it } from 'vitest';
import { applyDiscount, computeTotals, divRound, formatARS, lineNet, parseARS, vatOf } from './money';

describe('money', () => {
  it('redondea half-up alejándose de cero', () => {
    expect(divRound(5, 10)).toBe(1);
    expect(divRound(4, 10)).toBe(0);
    expect(divRound(-5, 10)).toBe(-1);
    expect(divRound(15, 10)).toBe(2);
  });

  it('calcula neto de renglón con descuento', () => {
    expect(lineNet(1999, 3)).toBe(5997);
    expect(lineNet(1999, 3, 10)).toBe(5397); // 5997 - 599,7 → 600
    expect(lineNet(100, 1, 7.5)).toBe(92); // descuento 7,5 → 8
    expect(() => lineNet(10.5, 1)).toThrow();
    expect(() => lineNet(100, 0)).toThrow();
  });

  it('calcula IVA en bps', () => {
    expect(vatOf(10000, 2100)).toBe(2100);
    expect(vatOf(333, 2100)).toBe(70); // 69,93 → 70
    expect(vatOf(1050, 1050)).toBe(110); // 110,25 → 110
  });

  it('redondea por renglón antes de sumar', () => {
    const t = computeTotals(
      [
        { unitPriceCents: 333, qty: 1, vatRate: 2100 },
        { unitPriceCents: 333, qty: 1, vatRate: 2100 },
        { unitPriceCents: 333, qty: 1, vatRate: 2100 },
      ],
      0,
    );
    expect(t).toEqual({ grossCents: 999, discountCents: 0, netCents: 999, vatCents: 210, totalCents: 1209 });
    const t2 = computeTotals(
      [
        { unitPriceCents: 5, qty: 1, vatRate: 1000 },
        { unitPriceCents: 5, qty: 1, vatRate: 1000 },
      ],
      0,
    );
    expect(t2.vatCents).toBe(2); // 0,5 → 1 por renglón; sumado sería vatOf(10) = 1
  });

  it('aplica descuento general por renglón', () => {
    const t = computeTotals([{ unitPriceCents: 1000, qty: 2, discountPct: 10, vatRate: 2100 }], 5);
    expect(t.netCents).toBe(1710);
    expect(t.discountCents).toBe(290);
    expect(applyDiscount(1000, 0)).toBe(1000);
  });

  it('formatea en pesos argentinos', () => {
    expect(formatARS(123456)).toBe('$ 1.234,56');
    expect(formatARS(5)).toBe('$ 0,05');
    expect(formatARS(100659800)).toBe('$ 1.006.598,00');
    expect(formatARS(-1500)).toBe('-$ 15,00');
  });

  it('interpreta importes escritos', () => {
    expect(parseARS('1.234,56')).toBe(123456);
    expect(parseARS('$ 1234,5')).toBe(123450);
    expect(parseARS('1234.50')).toBe(123450);
    expect(parseARS('15')).toBe(1500);
    expect(parseARS('abc')).toBeNull();
  });
});
