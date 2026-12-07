import type { AddressInfo } from 'node:net';
import { Types } from 'mongoose';
import { io, type Socket } from 'socket.io-client';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { bearer, createTestApp, loginAs, reauth, type TestApp } from './helpers';

// Etapa 9: Inicio ("Para atender", indicadores, avisos en la app), tiempo real con presencia e historial de consumo.

let t: TestApp;
type U = Awaited<ReturnType<typeof loginAs>>;
let admin: U, ventas: U, deposito: U, reparto: U;
const api = (token: string) => ({
  get: (url: string) => t.http().get(`/api/v1${url}`).set(bearer(token)),
  post: (url: string, body?: object, headers: Record<string, string> = {}) => t.http().post(`/api/v1${url}`).set(bearer(token)).set(headers).send(body),
  patch: (url: string, body?: object) => t.http().patch(`/api/v1${url}`).set(bearer(token)).send(body),
});
const key = () => ({ 'Idempotency-Key': `k-${new Types.ObjectId().toHexString()}` });

beforeAll(async () => {
  t = await createTestApp();
  admin = await loginAs(t, 'admin', { name: 'Marina' });
  ventas = await loginAs(t, 'ventas', { name: 'Julián' });
  deposito = await loginAs(t, 'deposito', { name: 'Hernán' });
  reparto = await loginAs(t, 'reparto', { name: 'Cristian' });
});
afterAll(async () => {
  await t?.close();
});

let seq = 0;
async function customer(limitCents = 0) {
  const r = await api(admin.token).post('/customers', { name: `Cliente H ${++seq}`, ivaCondition: 'Monotributo', preferredPayment: 'cuenta_corriente' });
  if (limitCents) {
    await reauth(t, admin.token);
    await api(admin.token).patch(`/customers/${r.body.id}/credit-limit`, { creditLimitCents: limitCents });
  }
  return r.body.id as string;
}
async function product(stock: number[], min = 0) {
  const r = await api(admin.token).post('/products', { sku: `HOM-${++seq}`, name: `Producto ${seq}`, brand: 'Marca', category: 'descartables', priceCents: 10_000, variants: stock.map((s, i) => ({ name: `V${i}`, minStock: min, stock: s })) });
  return r.body as { id: string; variants: { id: string }[] };
}

describe('Inicio (7.10)', () => {
  it('"Para atender" ordenado por gravedad y filtrado por rol', async () => {
    const c = await customer(1_000); // tope $10
    const p = await product([0, 3], 5); // una variante sin stock y otra bajo el mínimo
    expect((await api(ventas.token).post('/orders', { customerId: c, items: [{ productId: p.id, variantId: p.variants[1]!.id, qty: 1 }], payment: { method: 'cuenta_corriente' } })).status).toBe(201);
    const d = (await api(admin.token).get('/dashboard')).body;
    expect(d.indicators).toMatchObject({ toConfirm: expect.any(Number), toDeliver: expect.any(Number), receivableCents: expect.any(Number), belowMin: expect.any(Number) });
    expect(d.indicators.belowMin).toBeGreaterThanOrEqual(2);
    const keys = d.attention.map((a: { key: string }) => a.key);
    expect(keys).toEqual(expect.arrayContaining(['over_limit', 'out_of_stock', 'below_min', 'to_confirm']));
    // Ordenado por gravedad: lo grave primero.
    const rank = { bad: 0, warn: 1, info: 2 } as Record<string, number>;
    const sevs = d.attention.map((a: { severity: string }) => rank[a.severity]!);
    expect([...sevs].sort((x: number, y: number) => x - y)).toEqual(sevs);
    expect(d.attention.find((a: { key: string }) => a.key === 'over_limit')).toMatchObject({ severity: 'bad', link: '/pedidos' });
    // Depósito ve stock y tandas, no plata.
    const dep = (await api(deposito.token).get('/dashboard')).body;
    expect(dep.indicators.receivableCents).toBeNull();
    expect(dep.attention.map((a: { key: string }) => a.key)).not.toContain('overdue');
    expect(dep.attention.map((a: { key: string }) => a.key)).toContain('out_of_stock');
    // El repartidor no ve nada de esto.
    const rep = (await api(reparto.token).get('/dashboard')).body;
    expect(rep.indicators).toEqual({ toConfirm: null, toDeliver: null, receivableCents: null, belowMin: null });
    expect(rep.cash).toBeNull();
  });

  it('caja de hoy y próximas tandas', async () => {
    const tomorrow = new Date(Date.now() + 86_400_000).toISOString().slice(0, 10);
    await api(admin.token).post('/delivery-runs', { date: tomorrow, windowFrom: '09:00', windowTo: '12:00', capacity: 8 });
    const c = await customer();
    const p = await product([10]);
    const sale = await api(ventas.token).post('/pos/checkout', { customerId: c, items: [{ productId: p.id, variantId: p.variants[0]!.id, qty: 1 }], discountPct: 0, posMethod: 'efectivo', buyerName: '', buyerDocument: '', cashReceivedCents: 20_000 }, key());
    expect(sale.status, JSON.stringify(sale.body)).toBe(201);
    const d = (await api(admin.token).get('/dashboard')).body;
    expect(d.cash.totalCents).toBeGreaterThanOrEqual(12_100);
    expect(d.runs[0]).toMatchObject({ date: tomorrow, windowFrom: '09:00', capacity: 8 });
  });

  it('avisos en la app: según Configuración → Avisos, por rol, y cada usuario los descarta', async () => {
    const { notify } = await import('../src/modules/invoicing/arca.service');
    const { SettingsService } = await import('../src/modules/settings/settings.service');
    const { MailService } = await import('../src/modules/mail/mail.service');
    await notify(t.conn, await t.app.get(SettingsService).get(), t.app.get(MailService), 'ai.key_error', 'La clave de IA falló', 'Revisala');
    const mine = (await api(admin.token).get('/dashboard')).body.attention.find((a: { text: string }) => a.text === 'La clave de IA falló');
    expect(mine).toMatchObject({ severity: 'bad', link: '/configuracion/agente', notificationId: expect.any(String) });
    // ai.key_error va a admin: ventas no lo ve.
    expect((await api(ventas.token).get('/dashboard')).body.attention.some((a: { text: string }) => a.text === 'La clave de IA falló')).toBe(false);
    expect((await api(admin.token).post(`/notifications/${mine.notificationId}/dismiss`)).status).toBe(201);
    expect((await api(admin.token).get('/dashboard')).body.attention.some((a: { text: string }) => a.text === 'La clave de IA falló')).toBe(false);
    expect((await api(ventas.token).post(`/notifications/${mine.notificationId}/dismiss`)).status).toBe(404);
  });

  it('una cuenta bloqueada por intentos fallidos avisa al admin en Inicio', async () => {
    const u = await loginAs(t, 'ventas', { name: 'Sofía' });
    const { resetAllLimits } = await import('../src/common/rate-limit');
    for (let i = 0; i < 10; i++) {
      resetAllLimits();
      await t.http().post('/api/v1/auth/login').send({ email: u.email, password: 'no-es-la-contraseña' });
    }
    await expect.poll(async () => (await api(admin.token).get('/dashboard')).body.attention.some((a: { text: string }) => a.text === 'Se bloqueó la cuenta de Sofía')).toBe(true);
  });
});

describe('tiempo real y presencia (11)', () => {
  let url: string;
  const sockets: Socket[] = [];
  beforeAll(async () => {
    await t.app.listen(0);
    url = `http://127.0.0.1:${(t.app.getHttpServer().address() as AddressInfo).port}`;
  });
  afterAll(() => sockets.forEach((s) => s.close()));
  const connect = async (token: string) => {
    const s = io(url, { auth: { token }, transports: ['websocket'], reconnection: false });
    sockets.push(s);
    await new Promise<void>((res, rej) => {
      s.on('connect', () => res());
      s.on('connect_error', rej);
    });
    return s;
  };

  it('quiénes están conectados: llega al conectarse y al desconectarse otro usuario', async () => {
    const a = await connect(admin.token);
    const seen: { name: string }[][] = [];
    a.on('presence', (p: { name: string }[]) => seen.push(p));
    const b = await connect(ventas.token);
    await expect.poll(() => seen.at(-1)?.map((x) => x.name)).toEqual(expect.arrayContaining(['Marina', 'Julián']));
    b.close();
    await expect.poll(() => seen.at(-1)?.map((x) => x.name)).toEqual(['Marina']);
  });

  it('confirmar un pedido llega a otra computadora en menos de 2 segundos', async () => {
    const s = await connect(deposito.token);
    const c = await customer();
    const p = await product([10]);
    const o = (await api(ventas.token).post('/orders', { customerId: c, items: [{ productId: p.id, variantId: p.variants[0]!.id, qty: 1 }], payment: { method: 'transferencia' } })).body;
    const got = new Promise<{ entity: string; id: string }>((res) => s.on('entity:changed', (e: { entity: string; id: string }) => e.entity === 'order' && e.id === o.id && res(e)));
    const t0 = Date.now();
    expect((await api(ventas.token).post(`/orders/${o.id}/confirm`, { version: o.version }, key())).status).toBe(201);
    await got;
    expect(Date.now() - t0).toBeLessThan(2_000);
  });
});

describe('historial de consumo (7.8)', () => {
  it('totales, barras por mes, productos más comprados y lo devuelto descontado', async () => {
    const c = await customer(100_000_000);
    const p = await product([100, 100]);
    const sell = async (variant: number, qty: number) => {
      const r = await api(ventas.token).post('/pos/checkout', { customerId: c, items: [{ productId: p.id, variantId: p.variants[variant]!.id, qty }], discountPct: 0, posMethod: 'cuenta_corriente', buyerName: '', buyerDocument: '', cashReceivedCents: null }, key());
      expect(r.status, JSON.stringify(r.body)).toBe(201);
      return r.body.remitoId as string;
    };
    // Una compra vieja (hace 4 meses) cuenta para el período anterior.
    await sell(0, 2);
    const old = await t.conn.collection('orders').findOne({ customerId: new Types.ObjectId(c), source: 'pos' });
    await t.conn.collection('orders').updateOne({ _id: old!._id }, { $set: { createdAt: new Date(Date.now() - 120 * 86_400_000), 'delivery.deliveredAt': null } });
    const r1 = await sell(0, 3); // 3 × $121
    await sell(1, 1); // 1 × $121
    // Devuelve 1 de la primera venta.
    const ret = await api(ventas.token).post('/returns', { remitoId: r1, items: [{ variantId: p.variants[0]!.id, qty: 1, restock: true }], reason: 'otro', settlement: 'credito_cc' }, key());
    expect(ret.status, JSON.stringify(ret.body)).toBe(201);

    const h = (await api(ventas.token).get(`/customers/${c}/consumption?months=3`)).body;
    expect(h).toMatchObject({ months: 3, purchases: 2, totalCents: 36_300, previousTotalCents: 24_200, changePct: 50, avgTicketCents: 18_150 });
    expect(h.byMonth).toHaveLength(3);
    expect(h.byMonth.reduce((x: number, m: { totalCents: number }) => x + m.totalCents, 0)).toBe(36_300);
    expect(h.topProducts[0]).toMatchObject({ variantName: 'V0', units: 2, totalCents: 24_200 });
    expect(h.list.map((x: { channel: string }) => x.channel)).toEqual(['local', 'local']);
    const twelve = (await api(ventas.token).get(`/customers/${c}/consumption?months=12`)).body;
    expect(twelve.purchases).toBe(3);
    expect((await api(ventas.token).get(`/customers/${c}/consumption?months=5`)).status).toBe(400);
    expect((await api(deposito.token).get(`/customers/${c}/consumption?months=3`)).status).toBe(403);
  });
});
