import { describe, expect, it } from 'vitest';
import { deliveryCompliance, priceOverrideCheck, repriceLines, staleQuote, totalsOf } from './sales';

const line = { productId: 'p1', unitPriceCents: 10_000, listPriceCentsAtEntry: 10_000, qty: 2, discountPct: 0, vatRate: 2100 };

describe('priceOverrideCheck', () => {
  it('a precio de lista no pide nada', () => {
    expect(priceOverrideCheck(line, 0, 10, false)).toMatchObject({ effectivePct: 0, needsOverride: false, needsUnlimited: false });
  });
  it('precio bajado + descuento general se suman contra la lista', () => {
    // 9.500 × 2 = 19.000, −5% general = 18.050 → 9,75% contra 20.000
    const r = priceOverrideCheck({ ...line, unitPriceCents: 9_500 }, 5, 10, false);
    expect(r.effectivePct).toBe(9.75);
    expect(r).toMatchObject({ needsOverride: true, needsUnlimited: false });
    expect(priceOverrideCheck({ ...line, discountPct: 11 }, 0, 10, false).needsUnlimited).toBe(true);
  });
  it('bajo costo pide el permiso sin límite salvo que se permita', () => {
    expect(priceOverrideCheck({ ...line, unitPriceCents: 6_000, costCents: 7_000 }, 0, 50, false)).toMatchObject({ belowCost: true, needsUnlimited: true });
    expect(priceOverrideCheck({ ...line, unitPriceCents: 6_000, costCents: 7_000 }, 0, 50, true)).toMatchObject({ belowCost: false, needsUnlimited: false });
  });
  it('un precio mayor al de lista no es descuento', () => {
    expect(priceOverrideCheck({ ...line, unitPriceCents: 12_000 }, 0, 10, false).needsOverride).toBe(false);
  });
});

describe('precios viejos', () => {
  const prices = new Map([['p1', 11_000]]);
  it('detecta la lista cambiada y calcula el total de hoy con la diferencia', () => {
    const before = totalsOf([line]).totalCents; // 24.200
    const r = staleQuote([line], 0, prices)!;
    expect(r.currentTotalCents).toBe(26_620);
    expect(r.diffPct).toBe(10);
    expect(before).toBe(24_200);
    expect(staleQuote([{ ...line, listPriceCentsAtEntry: 11_000, unitPriceCents: 9_000 }], 0, prices)).toBeNull();
  });
  it('repriceLines mantiene los descuentos del renglón', () => {
    const [r] = repriceLines([{ ...line, discountPct: 10 }], prices);
    expect(r).toMatchObject({ unitPriceCents: 11_000, listPriceCentsAtEntry: 11_000, discountPct: 10, lineNetCents: 19_800 });
  });
});

describe('deliveryCompliance', () => {
  it('en franja con tolerancia, antes y tarde con minutos', () => {
    expect(deliveryCompliance('10:30', '09:00', '12:00', 15)).toEqual({ compliance: 'en_franja', lateMinutes: 0 });
    expect(deliveryCompliance('12:15', '09:00', '12:00', 15).compliance).toBe('en_franja');
    expect(deliveryCompliance('12:40', '09:00', '12:00', 15)).toEqual({ compliance: 'tarde', lateMinutes: 40 });
    expect(deliveryCompliance('08:50', '09:00', '12:00', 15).compliance).toBe('antes');
  });
});
