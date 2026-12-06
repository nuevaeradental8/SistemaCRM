import { describe, expect, it } from 'vitest';
import { customerCreateSchema, cuitValid, normalizePhone, overdueFromLedger } from './customers';

describe('CUIT', () => {
  it('valida el dígito verificador', () => {
    expect(cuitValid('20123456786')).toBe(true);
    expect(cuitValid('20123456780')).toBe(false);
    expect(cuitValid('2012345678')).toBe(false);
  });
  it('el esquema acepta guiones y los saca', () => {
    const r = customerCreateSchema.parse({ name: 'X', cuit: '20-12345678-6', ivaCondition: 'Monotributo', preferredPayment: 'transferencia' });
    expect(r.cuit).toBe('20123456786');
  });
});

describe('teléfono E.164', () => {
  it('normaliza con y sin código de país', () => {
    expect(normalizePhone('+54 9 223 512-3344')).toBe('+5492235123344');
    expect(normalizePhone('0223 512-3344')).toBe('+542235123344');
    expect(normalizePhone('')).toBe('');
    expect(normalizePhone('123')).toBeNull();
  });
});

describe('vencidos desde el libro (FIFO)', () => {
  const now = new Date('2026-12-05T12:00:00Z');
  const d = (days: number) => new Date(now.getTime() - days * 86_400_000);
  it('los créditos cancelan primero lo más viejo', () => {
    const lines = [
      { id: 'a', at: d(50), debitCents: 10_000, creditCents: 0 },
      { id: 'b', at: d(40), debitCents: 5_000, creditCents: 0 },
      { id: 'c', at: d(5), debitCents: 7_000, creditCents: 0 },
      { id: 'd', at: d(2), debitCents: 0, creditCents: 12_000 },
    ];
    // a queda cubierto, b queda con 3.000 impagos y vencido; c no venció.
    expect(overdueFromLedger(lines, now, 30)).toEqual({ overdueCents: 3_000, oldestOverdueAt: d(40) });
    expect(overdueFromLedger(lines, now, 30, 15).overdueCents).toBe(0);
  });
  it('un cobro anulado vuelve a dejar la deuda vencida', () => {
    const lines = [
      { id: 'a', at: d(50), debitCents: 10_000, creditCents: 0 },
      { id: 'p', at: d(10), debitCents: 0, creditCents: 10_000 },
      { id: 'r', at: d(1), debitCents: 10_000, creditCents: 0, reversalOf: 'p' },
    ];
    expect(overdueFromLedger(lines, now, 30).overdueCents).toBe(10_000);
  });
});
