import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { bearer, createTestApp, loginAs, reauth, type TestApp } from './helpers';

// Etapa 3: clientes y cuenta corriente. Criterios: cobro, nota de crédito y monto pendiente se reflejan en el libro
// con saldo acumulado correcto; el tope se respeta.

let t: TestApp;
let admin: Awaited<ReturnType<typeof loginAs>>;
let ventas: Awaited<ReturnType<typeof loginAs>>;
const api = (token: string) => ({
  get: (url: string) => t.http().get(`/api/v1${url}`).set(bearer(token)),
  post: (url: string, body?: object, headers: Record<string, string> = {}) => t.http().post(`/api/v1${url}`).set(bearer(token)).set(headers).send(body),
  patch: (url: string, body?: object) => t.http().patch(`/api/v1${url}`).set(bearer(token)).send(body),
  delete: (url: string) => t.http().delete(`/api/v1${url}`).set(bearer(token)),
});
const audit = () => t.conn.useDb(`${t.conn.name}_audit`).collection('auditLog');

beforeAll(async () => {
  t = await createTestApp();
  admin = await loginAs(t, 'admin');
  ventas = await loginAs(t, 'ventas');
});
afterAll(() => t.close());

let seq = 0;
async function customer(limitCents = 0, extra: Record<string, unknown> = {}) {
  const r = await api(admin.token).post('/customers', {
    name: `Cliente ${++seq}`,
    ivaCondition: 'Monotributo',
    preferredPayment: 'cuenta_corriente',
    creditLimitCents: limitCents,
    ...extra,
  });
  expect(r.status, JSON.stringify(r.body)).toBe(201);
  return r.body as { id: string; code: string; version: number };
}
const charge = (token: string, customerId: string, amountCents: number, extra: object = {}) =>
  api(token).post('/account-adjustments', { customerId, kind: 'monto_pendiente', amountCents, concept: 'Saldo anterior', ...extra });
const ledger = async (id: string) => (await api(admin.token).get(`/customers/${id}/ledger`)).body.items as { type: string; debitCents: number; creditCents: number; balanceAfterCents: number; refNumber: string }[];

describe('clientes', () => {
  it('alta con código correlativo, CUIT validado y teléfono en E.164', async () => {
    const r = await api(ventas.token).post('/customers', {
      name: 'Dra. Prueba',
      cuit: '20-12345678-6',
      ivaCondition: 'Monotributo',
      phone: '0223 512-3344',
      preferredPayment: 'transferencia',
    });
    expect(r.status, JSON.stringify(r.body)).toBe(201);
    expect(r.body.code).toMatch(/^C\d{4}$/);
    expect(r.body.cuit).toBe('20123456786');
    expect(r.body.phone).toBe('+542235123344');
    expect((await api(ventas.token).post('/customers', { name: 'X', cuit: '20123456780', ivaCondition: 'Exento', preferredPayment: 'transferencia' })).status).toBe(400);
    // WhatsApp único; CUIT repetido solo avisa.
    const dupPhone = await api(ventas.token).post('/customers', { name: 'Otro', ivaCondition: 'Exento', phone: '+54 223 512 3344', preferredPayment: 'transferencia' });
    expect(dupPhone.status).toBe(409);
    expect(dupPhone.body.code).toBe('DUPLICATE');
    const dupCuit = await api(ventas.token).post('/customers', { name: 'Sucursal', cuit: '20123456786', ivaCondition: 'Monotributo', preferredPayment: 'transferencia' });
    expect(dupCuit.status).toBe(201);
    expect(dupCuit.body.warnings[0]).toContain('Dra. Prueba');
    const found = await api(ventas.token).get('/customers?q=20-12345678');
    expect(found.body.items.map((c: { name: string }) => c.name).sort()).toEqual(['Dra. Prueba', 'Sucursal']);
  });

  it('el tope: ventas no puede cargar uno distinto del de por defecto ni cambiarlo; admin sí, auditado', async () => {
    expect((await api(ventas.token).post('/customers', { name: 'Con tope', ivaCondition: 'Exento', preferredPayment: 'transferencia', creditLimitCents: 500_000 })).status).toBe(403);
    const c = await customer();
    expect((await api(ventas.token).patch(`/customers/${c.id}/credit-limit`, { creditLimitCents: 100 })).status).toBe(403);
    const r = await api(admin.token).patch(`/customers/${c.id}/credit-limit`, { creditLimitCents: 300_000 });
    expect(r.body.credit.limitCents).toBe(300_000);
    expect(await audit().countDocuments({ action: 'customer.credit_limit', entityId: c.id })).toBe(1);
  });

  it('edición con control de versión', async () => {
    const c = await customer();
    const body = { name: 'Nuevo nombre', ivaCondition: 'Exento', preferredPayment: 'transferencia', active: true, version: c.version };
    const ok = await api(ventas.token).patch(`/customers/${c.id}`, body);
    expect(ok.status, JSON.stringify(ok.body)).toBe(200);
    const stale = await api(ventas.token).patch(`/customers/${c.id}`, { ...body, name: 'Pisado' });
    expect(stale.status).toBe(409);
    expect(stale.body.code).toBe('VERSION_CONFLICT');
  });

  it('solo se borra sin movimientos', async () => {
    const empty = await customer();
    expect((await api(admin.token).delete(`/customers/${empty.id}`)).status).toBe(200);
    const used = await customer(100_000);
    await charge(admin.token, used.id, 1000);
    const r = await api(admin.token).delete(`/customers/${used.id}`);
    expect(r.status).toBe(409);
    expect(r.body.code).toBe('IN_USE');
  });

  it('Consumidor final existe, no se lista ni admite cuenta corriente', async () => {
    const cf = await t.conn.collection('customers').findOne({ code: 'CF' });
    expect(cf?.system).toBe(true);
    const list = await api(admin.token).get('/customers?limit=500');
    expect(list.body.items.some((c: { code: string }) => c.code === 'CF')).toBe(false);
    const id = String(cf!._id);
    expect((await api(admin.token).get(`/customers/${id}`)).status).toBe(404);
    expect((await api(admin.token).post('/payments', { customerId: id, amountCents: 100, method: 'efectivo' })).status).toBe(400);
  });

  it('depósito y reparto no ven clientes', async () => {
    for (const role of ['deposito', 'reparto'] as const) {
      const u = await loginAs(t, role);
      expect((await api(u.token).get('/customers')).status).toBe(403);
      expect((await api(u.token).post('/payments', {})).status).toBe(403);
    }
  });
});

describe('cuenta corriente (criterio de aceptación)', () => {
  it('cobro, nota de crédito y monto pendiente quedan en el libro con saldo acumulado correcto', async () => {
    const c = await customer(1_000_000);
    expect((await charge(ventas.token, c.id, 500_000)).status).toBe(201);
    const pay = await api(ventas.token).post('/payments', { customerId: c.id, amountCents: 200_000, method: 'transferencia', reference: 'Op 123' });
    expect(pay.status, JSON.stringify(pay.body)).toBe(201);
    expect(pay.body.number).toMatch(/^RC-\d{5}$/);
    const nc = await api(ventas.token).post('/account-adjustments', { customerId: c.id, kind: 'acreditacion', amountCents: 50_000, concept: 'Bonificación' });
    expect(nc.status).toBe(201);
    expect(nc.body.number).toMatch(/^NCI-\d{4}$/);
    const desc = await api(ventas.token).post('/account-adjustments', { customerId: c.id, kind: 'descuento', amountCents: 10_000, concept: 'Por volumen' });
    expect(desc.body.balanceAfterCents).toBe(240_000);

    const rows = (await ledger(c.id)).reverse();
    expect(rows.map((r) => [r.type, r.debitCents, r.creditCents, r.balanceAfterCents])).toEqual([
      ['nota_debito', 500_000, 0, 500_000],
      ['cobro', 0, 200_000, 300_000],
      ['nota_credito', 0, 50_000, 250_000],
      ['descuento', 0, 10_000, 240_000],
    ]);
    // El saldo cacheado coincide con la suma del libro.
    const view = await api(ventas.token).get(`/customers/${c.id}`);
    expect(view.body.balanceCents).toBe(240_000);
    expect(view.body.credit.availableCents).toBe(760_000);
    // Los créditos internos no entran a la caja; el cobro sí.
    const payments = await t.conn.collection('payments').find({}).toArray();
    expect(payments.filter((p) => p.kind !== 'cobro').every((p) => p.cashRegister === false)).toBe(true);
    expect((await t.conn.collection('payments').findOne({ number: pay.body.number }))?.cashRegister).toBe(true);
  });

  it('el saldo cacheado de todos los clientes coincide con el libro', async () => {
    const sums = await t.conn
      .collection('ledgerEntries')
      .aggregate<{ _id: unknown; s: number }>([{ $group: { _id: '$customerId', s: { $sum: { $subtract: ['$debitCents', '$creditCents'] } } } }])
      .toArray();
    for (const s of sums) expect((await t.conn.collection('customers').findOne({ _id: s._id as never }))?.balanceCents).toBe(s.s);
  });

  it('un cobro con fecha futura se rechaza; con fecha pasada queda informada', async () => {
    const c = await customer(100_000);
    expect((await api(ventas.token).post('/payments', { customerId: c.id, amountCents: 100, method: 'efectivo', date: '2999-01-01' })).status).toBe(400);
    const r = await api(ventas.token).post('/payments', { customerId: c.id, amountCents: 100, method: 'efectivo', date: '2026-01-15' });
    expect(r.status).toBe(201);
    const entry = (await api(admin.token).get(`/customers/${c.id}/ledger`)).body.items[0];
    expect(entry.docDate).toBe('2026-01-15T15:00:00.000Z');
  });
});

describe('tope de cuenta corriente', () => {
  it('con política "autorizar": rechaza con los datos del exceso; autoriza solo quien tiene credit.override', async () => {
    const c = await customer(100_000);
    await charge(admin.token, c.id, 80_000);
    const r = await charge(ventas.token, c.id, 30_000);
    expect(r.status).toBe(409);
    expect(r.body.code).toBe('CREDIT_LIMIT_EXCEEDED');
    expect(r.body.details).toEqual({ balance: 80_000, total: 30_000, limit: 100_000, excess: 10_000 });
    expect((await charge(ventas.token, c.id, 30_000, { override: true })).status).toBe(403);
    const ok = await charge(admin.token, c.id, 30_000, { override: true });
    expect(ok.status).toBe(201);
    expect(await audit().countDocuments({ action: 'credit.override', entityId: c.id })).toBe(1);
    expect((await api(admin.token).get(`/customers/${c.id}`)).body.credit.overLimit).toBe(true);
    expect((await api(admin.token).get('/customers?state=sobre_tope')).body.items.some((x: { id: string }) => x.id === c.id)).toBe(true);
  });

  it('sin cuenta corriente habilitada (tope 0) no se carga deuda', async () => {
    const c = await customer(0);
    const r = await charge(ventas.token, c.id, 100);
    expect(r.status).toBe(409);
    expect(r.body.message).toContain('no tiene cuenta corriente habilitada');
  });

  it('con política "bloquear" ni el admin puede superarlo', async () => {
    await reauth(t, admin.token);
    const set = await api(admin.token).patch('/settings/credit', { defaultTermDays: 30, defaultLimitCents: 0, overLimitPolicy: 'bloquear', overdueGraceDays: 0 });
    expect(set.status, JSON.stringify(set.body)).toBe(200);
    try {
      const c = await customer(10_000);
      const r = await charge(admin.token, c.id, 20_000, { override: true });
      expect(r.status).toBe(409);
      expect(r.body.code).toBe('CREDIT_LIMIT_EXCEEDED');
    } finally {
      await api(admin.token).patch('/settings/credit', { defaultTermDays: 30, defaultLimitCents: 0, overLimitPolicy: 'autorizar', overdueGraceDays: 0 });
    }
  });

  it('dos débitos simultáneos que juntos superan el tope: pasa uno solo', async () => {
    const c = await customer(100_000);
    const results = await Promise.all([charge(admin.token, c.id, 60_000), charge(ventas.token, c.id, 60_000)]);
    expect(results.map((r) => r.status).sort()).toEqual([201, 409]);
    expect((await api(admin.token).get(`/customers/${c.id}`)).body.balanceCents).toBe(60_000);
    expect(await ledger(c.id)).toHaveLength(1);
  });
});

describe('idempotencia y anulación', () => {
  it('la misma Idempotency-Key no registra dos cobros', async () => {
    const c = await customer(100_000);
    const key = { 'Idempotency-Key': 'cobro-prueba-0001' };
    const body = { customerId: c.id, amountCents: 5_000, method: 'efectivo' };
    const [a, b] = await Promise.all([api(ventas.token).post('/payments', body, key), api(ventas.token).post('/payments', body, key)]);
    const c2 = await api(ventas.token).post('/payments', body, key);
    expect([a.status, b.status, c2.status]).toEqual([201, 201, 201]);
    expect(new Set([a.body.number, b.body.number, c2.body.number]).size).toBe(1);
    expect(await ledger(c.id)).toHaveLength(1);
  });

  it('anular un cobro pide contraseña, agrega el contraasiento y no se anula dos veces', async () => {
    const c = await customer(100_000);
    await charge(admin.token, c.id, 50_000);
    const pay = await api(ventas.token).post('/payments', { customerId: c.id, amountCents: 20_000, method: 'efectivo' });
    expect((await api(ventas.token).post(`/payments/${pay.body.id}/void`, { reason: 'Cargado dos veces' })).status).toBe(403);
    const fresh = await loginAs(t, 'admin');
    const noReauth = await api(fresh.token).post(`/payments/${pay.body.id}/void`, { reason: 'Cargado dos veces' });
    expect(noReauth.body.code).toBe('REAUTH_REQUIRED');
    await reauth(t, fresh.token);
    const r = await api(fresh.token).post(`/payments/${pay.body.id}/void`, { reason: 'Cargado dos veces' });
    expect(r.status, JSON.stringify(r.body)).toBe(201);
    expect(r.body.balanceAfterCents).toBe(50_000);
    expect((await api(fresh.token).post(`/payments/${pay.body.id}/void`, { reason: 'De nuevo' })).status).toBe(409);
    const rows = await ledger(c.id);
    expect(rows[0]).toMatchObject({ type: 'ajuste', debitCents: 20_000, balanceAfterCents: 50_000, refNumber: pay.body.number });
    expect(await audit().countDocuments({ action: 'payment.void', entityId: pay.body.id })).toBe(1);

    // Anular un monto pendiente lo compensa con un crédito.
    const ch = await charge(admin.token, c.id, 10_000);
    const v = await api(fresh.token).post(`/account-adjustments/${ch.body.id}/void`, { reason: 'Error de carga' });
    expect(v.body.balanceAfterCents).toBe(50_000);
    const adj = await api(admin.token).get(`/account-adjustments?customerId=${c.id}`);
    expect(adj.body.find((x: { id: string }) => x.id === ch.body.id).voided.reason).toBe('Error de carga');
  });
});

describe('vencidos', () => {
  it('una deuda más vieja que el plazo aparece como vencida', async () => {
    const c = await customer(100_000);
    await charge(admin.token, c.id, 30_000);
    // Simula que el asiento tiene 40 días (el plazo por defecto es 30).
    await t.conn.collection('ledgerEntries').updateMany({ customerId: new (await import('mongoose')).Types.ObjectId(c.id) }, { $set: { at: new Date(Date.now() - 40 * 86_400_000) } });
    const view = await api(admin.token).get(`/customers/${c.id}`);
    expect(view.body.credit.overdueCents).toBe(30_000);
    expect((await api(admin.token).get('/customers?state=vencidos')).body.items.some((x: { id: string }) => x.id === c.id)).toBe(true);
    await api(ventas.token).post('/payments', { customerId: c.id, amountCents: 30_000, method: 'transferencia' });
    expect((await api(admin.token).get(`/customers/${c.id}`)).body.credit.overdueCents).toBe(0);
  });
});

describe('datos de ejemplo', () => {
  it('el seed carga 6 clientes con uno sobre el tope y uno con deuda vencida, y el libro cuadra', async () => {
    const { seedCustomers } = await import('../src/cli/example-data');
    expect((await seedCustomers(t.conn)).created).toBe(true);
    expect((await seedCustomers(t.conn)).created).toBe(false);
    const list = (await api(admin.token).get('/customers?limit=500')).body.items as { name: string; credit: { overLimit: boolean; overdueCents: number }; balanceCents: number }[];
    const by = (n: string) => list.find((c) => c.name.startsWith(n))!;
    expect(by('Clínica Dental Atlántica').credit.overLimit).toBe(true);
    expect(by('Clínica Dental Atlántica').balanceCents).toBe(154_000_000);
    expect(by('Od. Lucía Ferreyra').credit.overdueCents).toBe(7_500_000);
    expect(by('Dr. Esteban Ruiz').balanceCents).toBe(0);
  });
});
