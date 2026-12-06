import { describe, expect, it } from 'vitest';
import { addMonths, circuloSurchargeNet, defaultLetter, firstPeriod, installmentsOf, invoiceTotals, receptorDoc } from './invoices';

describe('facturas', () => {
  it('totales con descuento por renglón, recargo sin descuento e IVA por alícuota', () => {
    const t = invoiceTotals(
      [
        { netCents: 10_000, vatRate: 2100, kind: 'item' },
        { netCents: 5_000, vatRate: 1050, kind: 'item' },
        { netCents: 600, vatRate: 2100, kind: 'surcharge' },
      ],
      10,
    );
    expect(t).toEqual({
      grossCents: 15_600,
      discountCents: 1_500,
      netCents: 14_100,
      vatCents: 1_890 + 126 + 473,
      totalCents: 14_100 + 1_890 + 126 + 473,
      vat: [
        { rate: 1050, baseCents: 4_500, vatCents: 473 },
        { rate: 2100, baseCents: 9_600, vatCents: 2_016 },
      ],
    });
    expect(t.vat.reduce((a, v) => a + v.vatCents, 0)).toBe(t.vatCents);
  });

  it('cuotas, períodos y recargo', () => {
    expect(installmentsOf(10_000, 3)).toEqual([3_334, 3_333, 3_333]);
    expect(firstPeriod('2026-11-20', 25)).toBe('2026-11');
    expect(firstPeriod('2026-12-26', 25)).toBe('2027-01');
    expect(addMonths('2026-11', 5)).toBe('2027-04');
    expect(circuloSurchargeNet(100_000, 600)).toBe(6_000);
  });

  it('letra y documento del receptor', () => {
    expect(defaultLetter('Responsable Inscripto')).toBe('A');
    expect(defaultLetter('Monotributo')).toBe('B');
    expect(receptorDoc('20-30112874-7')).toEqual({ docTipo: 80, docNro: '20301128747' });
    expect(receptorDoc('30111222')).toEqual({ docTipo: 96, docNro: '30111222' });
    expect(receptorDoc('')).toEqual({ docTipo: 99, docNro: '0' });
  });
});

import { suggestedQty } from './purchasing';
describe('reposición', () => {
  it('sugerido = mínimo × factor − stock − en camino, sin negativos', () => {
    expect(suggestedQty(20, 2, 12, 0)).toBe(28);
    expect(suggestedQty(20, 1, 12, 5)).toBe(3);
    expect(suggestedQty(20, 1, 30, 0)).toBe(0);
    expect(suggestedQty(5, 1.5, 0, 0)).toBe(8);
  });
});
