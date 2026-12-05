import { describe, expect, it } from 'vitest';
import { applyPriceRule, ean13, gtinValid, normalizeSearch, priceRuleSchema, productCreateSchema, stockAdjustSchema } from './inventory';

describe('cambio de precios (6.12)', () => {
  it('aumenta y baja por porcentaje con redondeo en pesos', () => {
    expect(applyPriceRule(980_000, { type: 'pct', value: 10, rounding: 1 })).toBe(1_078_000);
    expect(applyPriceRule(980_000, { type: 'pct', value: 10, rounding: 100 })).toBe(1_080_000); // $10.780 → $10.800
    expect(applyPriceRule(980_000, { type: 'pct', value: 10, rounding: 500 })).toBe(1_100_000); // $10.780 → $11.000
    expect(applyPriceRule(290_000, { type: 'pctDown', value: 7.5, rounding: 10 })).toBe(268_000); // $2.682,50 → $2.680
    expect(applyPriceRule(123_456, { type: 'pct', value: 0.5, rounding: 1 })).toBe(124_100); // $1.240,73 → $1.241
  });

  it('suma un monto fijo', () => {
    expect(applyPriceRule(430_000, { type: 'amount', value: 50_000, rounding: 1 })).toBe(480_000);
  });

  it('nunca deja un precio menor a $1 y siempre en centavos enteros', () => {
    expect(applyPriceRule(150, { type: 'pctDown', value: 99, rounding: 1 })).toBe(100);
    for (const v of [1, 3.3, 7.77, 33.3]) expect(Number.isInteger(applyPriceRule(99_999, { type: 'pct', value: v, rounding: 1 }))).toBe(true);
  });

  it('valida la regla', () => {
    expect(priceRuleSchema.safeParse({ type: 'pctDown', value: 100, rounding: 1 }).success).toBe(false);
    expect(priceRuleSchema.safeParse({ type: 'pct', value: 0, rounding: 1 }).success).toBe(false);
    expect(priceRuleSchema.safeParse({ type: 'pct', value: 10, rounding: 50 }).success).toBe(false);
    expect(priceRuleSchema.safeParse({ type: 'amount', value: 10.5, rounding: 1 }).success).toBe(false);
  });
});

describe('códigos de barras', () => {
  it('valida el dígito verificador GTIN', () => {
    expect(ean13('779123456789')).toBe('7791234567898');
    expect(gtinValid('7791234567898')).toBe(true);
    expect(gtinValid('4006381333931')).toBe(true);
    expect(gtinValid('4006381333932')).toBe(false);
    expect(gtinValid('12345')).toBe(false);
  });
});

describe('productos', () => {
  const base = { sku: 'gua-nit-100', name: 'Guantes', category: 'descartables', priceCents: 980_000, variants: [{ name: 'M', minStock: 5, stock: 10 }] };

  it('normaliza el SKU y acepta un producto válido', () => {
    const p = productCreateSchema.parse(base);
    expect(p.sku).toBe('GUA-NIT-100');
    expect(p.vatRate).toBe(2100);
  });

  it('rechaza precios con decimales, variantes repetidas y códigos inválidos', () => {
    expect(productCreateSchema.safeParse({ ...base, priceCents: 9800.5 }).success).toBe(false);
    expect(productCreateSchema.safeParse({ ...base, variants: [{ name: 'M', minStock: 0 }, { name: 'm', minStock: 0 }] }).success).toBe(false);
    expect(productCreateSchema.safeParse({ ...base, variants: [{ name: 'M', minStock: 0, barcode: '123' }] }).success).toBe(false);
    expect(productCreateSchema.safeParse({ ...base, extra: 1 }).success).toBe(false);
  });

  it('busca sin tildes ni mayúsculas', () => {
    expect(normalizeSearch('Carticaína ANESTESIA')).toBe('carticaina anestesia');
  });

  it('valida los ajustes de stock', () => {
    const id = 'a'.repeat(24);
    expect(stockAdjustSchema.safeParse({ variantId: id, mode: 'set', value: -1, reason: 'conteo' }).success).toBe(false);
    expect(stockAdjustSchema.safeParse({ variantId: id, mode: 'delta', value: 0, reason: 'nada' }).success).toBe(false);
    expect(stockAdjustSchema.safeParse({ variantId: id, mode: 'delta', value: -2, reason: 'rotura' }).success).toBe(true);
  });
});
