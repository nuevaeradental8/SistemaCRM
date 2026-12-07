import { Types } from 'mongoose';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { bearer, createTestApp, loginAs, reauth, type TestApp } from './helpers';

// Etapa 4: presupuestos. Criterios: un cambio de precio de lista no altera presupuestos existentes; un presupuesto
// vencido se actualiza a precios de hoy.

let t: TestApp;
type U = Awaited<ReturnType<typeof loginAs>>;
let admin: U, ventas: U, deposito: U;
const api = (token: string) => ({
  get: (url: string) => t.http().get(`/api/v1${url}`).set(bearer(token)),
  post: (url: string, body?: object) => t.http().post(`/api/v1${url}`).set(bearer(token)).send(body),
  patch: (url: string, body?: object) => t.http().patch(`/api/v1${url}`).set(bearer(token)).send(body),
});
const audit = () => t.conn.useDb(`${t.conn.name}_audit`).collection('auditLog');

beforeAll(async () => {
  t = await createTestApp();
  admin = await loginAs(t, 'admin');
  ventas = await loginAs(t, 'ventas');
  deposito = await loginAs(t, 'deposito');
});
afterAll(() => t.close());

let seq = 0;
type Product = { id: string; version: number; variants: { id: string }[] };
async function product(priceCents = 100_000): Promise<Product> {
  const n = ++seq;
  const r = await api(admin.token).post('/products', { sku: `PRE-${n}`, name: `Producto ${n}`, brand: 'Marca', category: 'descartables', priceCents, variants: [{ name: 'U', minStock: 0, stock: 10 }] });
  expect(r.status, JSON.stringify(r.body)).toBe(201);
  return r.body;
}
async function setPrice(p: Product, priceCents: number) {
  const cur = (await api(admin.token).get(`/products/${p.id}`)).body as Product;
  const r = await api(admin.token).patch(`/products/${p.id}/price`, { priceCents, version: cur.version });
  expect(r.status, JSON.stringify(r.body)).toBe(200);
}
async function customer() {
  const r = await api(admin.token).post('/customers', { name: `Cliente ${++seq}`, ivaCondition: 'Monotributo', preferredPayment: 'transferencia', phone: `+549223555${String(seq).padStart(4, '0')}` });
  return r.body.id as string;
}
const line = (p: Product, qty = 1, extra: object = {}) => ({ productId: p.id, variantId: p.variants[0]!.id, qty, ...extra });
type Quote = { id: string; number: string; status: string; version: number; validUntil: string; totals: { totalCents: number }; items: { unitPriceCents: number; listPriceCentsAtEntry: number; qty: number }[]; stale: { currentTotalCents: number; diffPct: number } | null; orderId: string | null; events: { type: string }[]; sends: unknown[] };
async function quote(items: object[], extra: object = {}): Promise<Quote> {
  const r = await api(ventas.token).post('/quotes', { customerId: await customer(), items, ...extra });
  expect(r.status, JSON.stringify(r.body)).toBe(201);
  return r.body;
}
const get = async (id: string) => (await api(ventas.token).get(`/quotes/${id}`)).body as Quote;
async function expire(id: string) {
  await t.conn.collection('quotes').updateOne({ _id: new Types.ObjectId(id) }, { $set: { validUntil: new Date(Date.now() - 86_400_000) } });
}

describe('presupuestos', () => {
  it('alta en borrador con validez por defecto; deposito no tiene acceso', async () => {
    const p = await product();
    const q = await quote([line(p, 2)]);
    expect(q).toMatchObject({ status: 'borrador', stale: null, totals: { totalCents: 242_000 } });
    expect(q.number).toMatch(/^PR-\d{4}$/);
    const days = (new Date(q.validUntil).getTime() - Date.now()) / 86_400_000;
    expect(days).toBeGreaterThan(6);
    expect(days).toBeLessThan(8.1);
    expect((await api(deposito.token).get('/quotes')).status).toBe(403);
  });

  it('un cambio de precio de lista no altera el presupuesto y lo marca con "precios viejos"', async () => {
    const p = await product();
    const q = await quote([line(p, 2)]);
    await setPrice(p, 110_000);
    const after = await get(q.id);
    expect(after.items[0]).toMatchObject({ unitPriceCents: 100_000, listPriceCentsAtEntry: 100_000 });
    expect(after.totals.totalCents).toBe(242_000);
    expect(after.stale).toEqual({ currentTotalCents: 266_200, diffPct: 10 });
    // Editar la cantidad conserva el precio viejo.
    const ed = await api(ventas.token).patch(`/quotes/${q.id}`, { items: [line(p, 3, { unitPriceCents: 100_000 })], version: after.version });
    expect(ed.status, JSON.stringify(ed.body)).toBe(200);
    expect(ed.body.items[0]).toMatchObject({ qty: 3, unitPriceCents: 100_000 });
  });

  it('vence al leer; un vencido se actualiza a precios de hoy, se renueva y vuelve a borrador', async () => {
    const p = await product(50_000);
    const q = await quote([line(p, 2, { discountPct: 5 })]);
    await setPrice(p, 60_000);
    await expire(q.id);
    const vencido = await get(q.id);
    expect(vencido.status).toBe('vencido');
    expect((await api(ventas.token).post(`/quotes/${q.id}/accept`, { version: vencido.version })).body.code).toBe('INVALID_STATE_TRANSITION');
    const conv = await api(ventas.token).post(`/quotes/${q.id}/convert`, { items: [line(p, 2)], payment: { method: 'transferencia' }, quoteVersion: vencido.version });
    expect(conv.body.code).toBe('INVALID_STATE_TRANSITION');

    const r = await api(ventas.token).post(`/quotes/${q.id}/refresh-prices`, { version: vencido.version });
    expect(r.status, JSON.stringify(r.body)).toBe(201);
    expect(r.body).toMatchObject({ status: 'borrador', stale: null });
    expect(r.body.items[0]).toMatchObject({ unitPriceCents: 60_000, listPriceCentsAtEntry: 60_000, discountPct: 5 });
    expect(r.body.totals.totalCents).toBe(137_940); // 120.000 − 5% = 114.000 + IVA
    expect(new Date(r.body.validUntil).getTime()).toBeGreaterThan(Date.now() + 6 * 86_400_000);
    expect(r.body.events.map((e: { type: string }) => e.type)).toEqual(['created', 'expired', 'prices_refreshed']);
    expect(await audit().countDocuments({ action: 'quote.refresh_prices', entityId: q.id })).toBe(1);
  });

  it('enviar, aceptar y rechazar siguen los estados', async () => {
    const p = await product();
    const q = await quote([line(p)]);
    // El cliente nunca escribió: fuera de la ventana de 24 h va con la plantilla aprobada (y el PDF como encabezado).
    await reauth(t, admin.token);
    const templates = { orderConfirmed: null, orderDispatched: null, documentSent: { name: 'envio_documento', language: 'es_AR' }, quoteSent: { name: 'envio_presupuesto', language: 'es_AR' }, restockAvailable: null };
    expect((await api(admin.token).patch('/settings/whatsapp', { phoneNumberId: '', wabaId: '', templates })).status).toBe(200);
    const s = await api(ventas.token).post(`/quotes/${q.id}/send`, { channel: 'whatsapp', version: q.version });
    expect(s.body).toMatchObject({ status: 'enviado', sends: [expect.objectContaining({ channel: 'whatsapp', status: 'en_cola' })] });
    // La cola lo manda por la Cloud API con el PDF y el registro pasa a "enviado".
    await expect.poll(async () => (await api(ventas.token).get(`/quotes/${q.id}`)).body.sends[0].status, { timeout: 5_000 }).toBe('enviado');
    expect(t.meta.sent.at(-1)).toMatchObject({ type: 'template', template: { name: 'envio_presupuesto', language: { code: 'es_AR' } } });
    const a = await api(ventas.token).post(`/quotes/${q.id}/accept`, { version: s.body.version });
    expect(a.body.status).toBe('aceptado');
    const rj = await api(ventas.token).post(`/quotes/${q.id}/reject`, { version: a.body.version });
    expect(rj.body.status).toBe('rechazado');
    expect((await api(ventas.token).post(`/quotes/${q.id}/accept`, { version: rj.body.version })).status).toBe(409);
  });

  it('duplicar crea uno nuevo con precios de hoy', async () => {
    const p = await product(10_000);
    const q = await quote([line(p, 4)]);
    await setPrice(p, 12_000);
    const d = await api(ventas.token).post(`/quotes/${q.id}/duplicate`);
    expect(d.status).toBe(201);
    expect(d.body.number).not.toBe(q.number);
    expect(d.body).toMatchObject({ status: 'borrador', items: [expect.objectContaining({ qty: 4, unitPriceCents: 12_000 })] });
    expect((await get(q.id)).items[0]!.unitPriceCents).toBe(10_000);
  });

  it('convertir en pedido: hereda los precios del presupuesto, permite quitar renglones y se hace una sola vez', async () => {
    const p = await product(10_000);
    const p2 = await product(20_000);
    const q = await quote([line(p, 2), line(p2, 1)]);
    await setPrice(p, 15_000);
    const r = await api(ventas.token).post(`/quotes/${q.id}/convert`, { items: [line(p, 2, { unitPriceCents: 10_000 })], payment: { method: 'transferencia' }, quoteVersion: q.version });
    expect(r.status, JSON.stringify(r.body)).toBe(201);
    expect(r.body).toMatchObject({ status: 'nuevo', quoteId: q.id, items: [expect.objectContaining({ unitPriceCents: 10_000, listPriceCentsAtEntry: 10_000 })] });
    const after = await get(q.id);
    expect(after).toMatchObject({ status: 'convertido', orderId: r.body.id, stale: null });
    expect((await api(ventas.token).post(`/quotes/${q.id}/convert`, { items: [line(p)], payment: { method: 'transferencia' }, quoteVersion: after.version })).status).toBe(409);
    expect((await api(ventas.token).patch(`/quotes/${q.id}`, { items: [line(p)], version: after.version })).body.code).toBe('INVALID_STATE_TRANSITION');
    expect(await t.conn.collection('orders').countDocuments({ quoteId: new Types.ObjectId(q.id) })).toBe(1);
  });

  it('dos conversiones simultáneas crean un solo pedido', async () => {
    const p = await product();
    const q = await quote([line(p)]);
    const body = { items: [line(p)], payment: { method: 'transferencia' }, quoteVersion: q.version };
    const rs = await Promise.all([api(ventas.token).post(`/quotes/${q.id}/convert`, body), api(admin.token).post(`/quotes/${q.id}/convert`, body)]);
    expect(rs.map((r) => r.status).sort()).toEqual([201, 409]);
    expect(await t.conn.collection('orders').countDocuments({ quoteId: new Types.ObjectId(q.id) })).toBe(1);
  });

  it('la lista filtra y resume', async () => {
    const r = await api(ventas.token).get('/quotes?status=abiertos');
    expect(r.status).toBe(200);
    expect(r.body.items.every((q: Quote) => ['borrador', 'enviado'].includes(q.status))).toBe(true);
    expect(r.body.summary).toEqual(expect.objectContaining({ open: expect.any(Number), conversionPct: expect.any(Number) }));
  });
});

describe('tablero de pedidos', () => {
  it('lista lo abierto y no las ventas de mostrador', async () => {
    const p = await product();
    const r = await api(ventas.token).post('/orders', { customerId: await customer(), items: [line(p)], payment: { method: 'transferencia' } });
    const board = await api(deposito.token).get('/orders');
    expect(board.status).toBe(200);
    expect(board.body.map((o: { id: string }) => o.id)).toContain(r.body.id);
    expect(board.body.every((o: { source: string }) => o.source !== 'pos')).toBe(true);
  });
});

describe('datos de ejemplo', () => {
  it('el seed carga pedidos en todos los estados, tandas y presupuestos (uno vencido con precios viejos); el stock cuadra con los movimientos', async () => {
    const { seedCustomers, seedInventory, seedOrders } = await import('../src/cli/example-data');
    await seedInventory(t.conn);
    await seedCustomers(t.conn);
    expect((await seedOrders(t.conn)).created).toBe(true);
    expect((await seedOrders(t.conn)).created).toBe(false);
    const orders = await t.conn.collection('orders').find({ example: true }).toArray();
    expect(new Set(orders.map((o) => o.status))).toEqual(new Set(['nuevo', 'preparando', 'en_tanda', 'entregado']));
    expect(await t.conn.collection('deliveryRuns').countDocuments({ example: true })).toBe(5);
    expect(orders.filter((o) => o.status === 'entregado').every((o) => o.createdAt < new Date(Date.now() - 86_400_000))).toBe(true);
    const quotes = (await api(ventas.token).get('/quotes')).body.items as Quote[];
    const ex = quotes.filter((q) => ['borrador', 'enviado', 'aceptado', 'rechazado', 'vencido', 'convertido'].includes(q.status));
    expect(new Set(ex.map((q) => q.status)).size).toBe(6);
    const vencido = ex.find((q) => q.status === 'vencido' && q.stale)!;
    expect(vencido.stale!.diffPct).toBeGreaterThan(10);
    // Stock = suma de movimientos por variante.
    const movs = await t.conn.collection('stockMovements').aggregate([{ $group: { _id: '$variantId', sum: { $sum: '$qty' } } }]).toArray();
    const sums = new Map(movs.map((m) => [String(m._id), m.sum]));
    const products = await t.conn.collection('products').find({ example: true }).toArray();
    for (const p of products) for (const v of p.variants) expect(v.stock, `${p.sku} ${v.name}`).toBe(sums.get(String(v._id)) ?? 0);
  });
});
