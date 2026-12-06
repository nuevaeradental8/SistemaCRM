import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { Types } from 'mongoose';
import { bearer, createTestApp, loginAs, reauth, type TestApp } from './helpers';

// Etapa 4: pedidos y tandas. Criterios: dos confirmaciones simultáneas sobre la última unidad → solo una se
// confirma; un cambio de precio de lista no altera los pedidos existentes.

let t: TestApp;
type U = Awaited<ReturnType<typeof loginAs>>;
let admin: U, ventas: U, deposito: U, cristian: U, otro: U;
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
  cristian = await loginAs(t, 'reparto', { name: 'Cristian' });
  otro = await loginAs(t, 'reparto', { name: 'Otro repartidor' });
});
afterAll(() => t.close());

let seq = 0;
type Product = { id: string; brand: string; version: number; priceCents: number; variants: { id: string; name: string; stock: number }[] };
async function product(stocks: number[] = [10, 3], priceCents = 100_000): Promise<Product> {
  const n = ++seq;
  const r = await api(admin.token).post('/products', {
    sku: `PED-${n}`,
    name: `Producto ${n}`,
    brand: `Marca ${n}`,
    category: 'descartables',
    priceCents,
    variants: stocks.map((stock, i) => ({ name: `V${i}`, minStock: 0, stock })),
  });
  expect(r.status, JSON.stringify(r.body)).toBe(201);
  return r.body;
}
async function customer(extra: Record<string, unknown> = {}) {
  const r = await api(admin.token).post('/customers', { name: `Cliente ${++seq}`, ivaCondition: 'Monotributo', preferredPayment: 'transferencia', ...extra });
  expect(r.status, JSON.stringify(r.body)).toBe(201);
  return r.body as { id: string };
}
const line = (p: Product, i = 0, qty = 1, extra: object = {}) => ({ productId: p.id, variantId: p.variants[i]!.id, qty, ...extra });
async function order(token: string, customerId: string, items: object[], extra: object = {}) {
  const r = await api(token).post('/orders', { customerId, items, payment: { method: 'transferencia' }, ...extra });
  expect(r.status, JSON.stringify(r.body)).toBe(201);
  return r.body as { id: string; number: string; version: number; status: string; totals: { totalCents: number }; items: { unitPriceCents: number; listPriceCentsAtEntry: number }[] };
}
const stockOf = async (p: Product, i = 0) => ((await api(admin.token).get(`/products/${p.id}`)).body as Product).variants[i]!.stock;
const getOrder = async (id: string) => (await api(admin.token).get(`/orders/${id}`)).body;
async function run(extra: object = {}) {
  const tomorrow = new Date(Date.now() + 86_400_000).toISOString().slice(0, 10);
  const r = await api(admin.token).post('/delivery-runs', { date: tomorrow, windowFrom: '09:00', windowTo: '12:00', capacity: 10, ...extra });
  expect(r.status, JSON.stringify(r.body)).toBe(201);
  return r.body as { id: string; version: number };
}

describe('alta y edición', () => {
  it('fija el precio al cargar; un cambio de precio de lista no altera el pedido', async () => {
    const p = await product();
    const c = await customer();
    const o = await order(ventas.token, c.id, [line(p, 0, 2)]);
    expect(o.number).toMatch(/^P-\d{4}$/);
    expect(o.status).toBe('nuevo');
    expect(o.items[0]).toMatchObject({ unitPriceCents: 100_000, listPriceCentsAtEntry: 100_000 });
    expect(o.totals.totalCents).toBe(242_000);

    await reauth(t, admin.token);
    const bulk = await api(admin.token).post('/products/bulk-price', { mode: 'apply', filter: { brand: p.brand }, rule: { type: 'pct', value: 10, rounding: 1 } });
    expect(bulk.status, JSON.stringify(bulk.body)).toBe(201);
    expect(((await api(admin.token).get(`/products/${p.id}`)).body as Product).priceCents).toBe(110_000);

    const after = await getOrder(o.id);
    expect(after.items[0].unitPriceCents).toBe(100_000);
    expect(after.totals.totalCents).toBe(242_000);
    // Editar la cantidad conserva el precio fijado; un renglón nuevo toma la lista vigente.
    const p2 = await product([5], 50_000);
    const ed = await api(ventas.token).patch(`/orders/${o.id}`, { items: [{ ...line(p, 0, 3), unitPriceCents: 100_000 }, line(p2)], payment: { method: 'transferencia' }, version: o.version });
    expect(ed.status, JSON.stringify(ed.body)).toBe(200);
    expect(ed.body.items.map((i: { unitPriceCents: number }) => i.unitPriceCents)).toEqual([100_000, 50_000]);
  });

  it('no acepta consumidor final ni medios de pago deshabilitados; Círculo solo para socios', async () => {
    const p = await product();
    const cf = await t.conn.model('Customer').findOne({ code: 'CF' }).lean<{ _id: unknown }>();
    expect((await api(ventas.token).post('/orders', { customerId: String(cf!._id), items: [line(p)], payment: { method: 'transferencia' } })).status).toBe(400);
    const c = await customer();
    expect((await api(ventas.token).post('/orders', { customerId: c.id, items: [line(p)], payment: { method: 'circulo', installments: 3 } })).status).toBe(400);
    const socio = await customer({ circulo: { member: true, license: 'MP 1' } });
    const ok = await api(ventas.token).post('/orders', { customerId: socio.id, items: [line(p)], payment: { method: 'circulo', installments: 3 } });
    expect(ok.status).toBe(201);
    expect(ok.body.payment).toMatchObject({ method: 'circulo', installments: 3 });
  });

  it('descuentos: ventas hasta el umbral; más arriba solo admin', async () => {
    const p = await product();
    const c = await customer();
    expect((await api(ventas.token).post('/orders', { customerId: c.id, items: [line(p, 0, 1, { discountPct: 5 })], payment: { method: 'transferencia' } })).status).toBe(201);
    const over = await api(ventas.token).post('/orders', { customerId: c.id, items: [line(p, 0, 1, { discountPct: 15 })], payment: { method: 'transferencia' } });
    expect(over.status).toBe(403);
    expect(over.body.message).toContain('10%');
    // Precio bajado + descuento general también cuentan.
    expect((await api(ventas.token).post('/orders', { customerId: c.id, items: [line(p, 0, 1, { unitPriceCents: 95_000 })], discountPct: 6, payment: { method: 'transferencia' } })).status).toBe(403);
    expect((await api(admin.token).post('/orders', { customerId: c.id, items: [line(p, 0, 1, { discountPct: 15 })], payment: { method: 'transferencia' } })).status).toBe(201);
  });

  it('solo se editan pedidos nuevos y con la versión vigente', async () => {
    const p = await product();
    const o = await order(ventas.token, (await customer()).id, [line(p)]);
    const body = { items: [line(p, 0, 2)], payment: { method: 'transferencia' }, version: o.version };
    expect((await api(ventas.token).patch(`/orders/${o.id}`, body)).status).toBe(200);
    const stale = await api(ventas.token).patch(`/orders/${o.id}`, body);
    expect(stale.body.code).toBe('VERSION_CONFLICT');
    const cur = await getOrder(o.id);
    expect((await api(ventas.token).post(`/orders/${o.id}/confirm`, { version: cur.version })).status).toBe(201);
    const after = await getOrder(o.id);
    const r = await api(ventas.token).patch(`/orders/${o.id}`, { ...body, version: after.version });
    expect(r.body.code).toBe('INVALID_STATE_TRANSITION');
  });
});

describe('confirmar [CRÍTICO]', () => {
  it('dos confirmaciones simultáneas sobre la última unidad: solo una se confirma', async () => {
    const p = await product([1]);
    const c = await customer();
    const a = await order(ventas.token, c.id, [line(p)]);
    const b = await order(ventas.token, c.id, [line(p)]);
    const [ra, rb] = await Promise.all([
      api(ventas.token).post(`/orders/${a.id}/confirm`, { version: a.version }),
      api(deposito.token).post(`/orders/${b.id}/confirm`, { version: b.version }),
    ]);
    const statuses = [ra.status, rb.status].sort();
    expect(statuses).toEqual([201, 409]);
    expect([ra, rb].find((r) => r.status === 409)!.body.code).toBe('INSUFFICIENT_STOCK');
    expect(await stockOf(p)).toBe(0);
    expect(await t.conn.collection('stockMovements').countDocuments({ variantId: new Types.ObjectId(p.variants[0]!.id), reason: 'order_confirmed' })).toBe(1);
    const states = [(await getOrder(a.id)).status, (await getOrder(b.id)).status].sort();
    expect(states).toEqual(['nuevo', 'preparando']);
  });

  it('no confirma parcialmente: informa todos los faltantes y no toca el stock', async () => {
    const p = await product([5, 1]);
    const o = await order(ventas.token, (await customer()).id, [line(p, 0, 2), line(p, 1, 3)]);
    const r = await api(ventas.token).post(`/orders/${o.id}/confirm`, { version: o.version });
    expect(r.status).toBe(409);
    expect(r.body.code).toBe('INSUFFICIENT_STOCK');
    expect(r.body.details).toEqual([expect.objectContaining({ variant: 'V1', requested: 3, available: 1 })]);
    expect(await stockOf(p, 0)).toBe(5);
    expect((await getOrder(o.id)).status).toBe('nuevo');
  });

  it('descuenta stock con movimiento, y al volver a nuevo lo repone', async () => {
    const p = await product([10]);
    const o = await order(ventas.token, (await customer()).id, [line(p, 0, 4)]);
    const r = await api(deposito.token).post(`/orders/${o.id}/confirm`, { version: o.version });
    expect(r.status, JSON.stringify(r.body)).toBe(201);
    expect(r.body).toMatchObject({ status: 'preparando', stockCommitted: true });
    expect(await stockOf(p)).toBe(6);
    const back = await api(ventas.token).post(`/orders/${o.id}/revert`, { version: r.body.version });
    expect(back.body).toMatchObject({ status: 'nuevo', stockCommitted: false });
    expect(await stockOf(p)).toBe(10);
    const reasons = (await t.conn.collection('stockMovements').find({ refId: o.id }).toArray()).map((m) => [m.reason, m.qty]);
    expect(reasons).toEqual([
      ['order_confirmed', -4],
      ['order_reverted', 4],
    ]);
  });

  it('cuenta corriente sobre el tope: pide autorización, ventas puede pasarlo a transferencia, admin lo autoriza', async () => {
    const p = await product([10]);
    const c = await customer({ preferredPayment: 'cuenta_corriente', creditLimitCents: 0 });
    await api(admin.token).patch(`/customers/${c.id}/credit-limit`, { creditLimitCents: 150_000 });
    const o = await order(ventas.token, c.id, [line(p)], { payment: { method: 'cuenta_corriente' } });
    expect((await getOrder(o.id)).credit).toMatchObject({ balance: 0, total: 121_000, limit: 150_000, excess: 0 });

    const big = await order(ventas.token, c.id, [line(p, 0, 2)], { payment: { method: 'cuenta_corriente' } });
    expect((await getOrder(big.id)).credit.excess).toBe(92_000);
    const r = await api(ventas.token).post(`/orders/${big.id}/confirm`, { version: big.version });
    expect(r.body.code).toBe('CREDIT_LIMIT_EXCEEDED');
    expect(r.body.details).toEqual({ balance: 0, total: 242_000, limit: 150_000, excess: 92_000 });
    expect((await api(ventas.token).post(`/orders/${big.id}/confirm`, { version: big.version, override: true })).status).toBe(403);
    const ok = await api(admin.token).post(`/orders/${big.id}/confirm`, { version: big.version, override: true, reason: 'Cliente de siempre' });
    expect(ok.status, JSON.stringify(ok.body)).toBe(201);
    expect(ok.body.creditOverride).toMatchObject({ reason: 'Cliente de siempre' });
    expect(await audit().countDocuments({ action: 'credit.override', entityId: big.id })).toBe(1);

    const other = await order(ventas.token, c.id, [line(p, 0, 2)], { payment: { method: 'cuenta_corriente' } });
    const tr = await api(ventas.token).post(`/orders/${other.id}/confirm`, { version: other.version, switchToTransfer: true });
    expect(tr.status).toBe(201);
    expect(tr.body.payment.method).toBe('transferencia');
  });

  it('con la política "bloquear" ni admin puede superar el tope', async () => {
    await api(admin.token).patch('/settings/credit', { defaultTermDays: 30, defaultLimitCents: 0, overLimitPolicy: 'bloquear', overdueGraceDays: 0 });
    try {
      const p = await product([10]);
      const c = await customer({ preferredPayment: 'cuenta_corriente' });
      const o = await order(admin.token, c.id, [line(p)], { payment: { method: 'cuenta_corriente' } });
      expect((await api(admin.token).post(`/orders/${o.id}/confirm`, { version: o.version, override: true })).body.code).toBe('CREDIT_LIMIT_EXCEEDED');
    } finally {
      await api(admin.token).patch('/settings/credit', { defaultTermDays: 30, defaultLimitCents: 0, overLimitPolicy: 'autorizar', overdueGraceDays: 0 });
    }
  });

  it('anular un pedido confirmado repone el stock y queda el motivo', async () => {
    const p = await product([10]);
    const o = await order(ventas.token, (await customer()).id, [line(p, 0, 3)]);
    const conf = await api(ventas.token).post(`/orders/${o.id}/confirm`, { version: o.version });
    expect(await stockOf(p)).toBe(7);
    const r = await api(ventas.token).post(`/orders/${o.id}/cancel`, { version: conf.body.version, reason: 'El cliente lo canceló' });
    expect(r.body).toMatchObject({ status: 'anulado', cancelled: expect.objectContaining({ reason: 'El cliente lo canceló' }) });
    expect(await stockOf(p)).toBe(10);
    expect((await api(deposito.token).post(`/orders/${o.id}/cancel`, { version: r.body.version, reason: 'x' })).status).toBe(403);
  });
});

describe('tandas y entregas', () => {
  async function prepared(extra: object = {}) {
    const p = await product([10], 10_000);
    const o = await order(ventas.token, (await customer()).id, [line(p)], extra);
    const r = await api(ventas.token).post(`/orders/${o.id}/confirm`, { version: o.version });
    expect(r.status, JSON.stringify(r.body)).toBe(201);
    return r.body as { id: string; version: number };
  }

  it('pasa a la primera tanda con cupo, se mueve de tanda y vuelve a preparación', async () => {
    await t.conn.collection('deliveryRuns').deleteMany({});
    const full = await run({ capacity: 1, windowFrom: '08:00', windowTo: '09:00' });
    const second = await run({ windowFrom: '15:00', windowTo: '18:00', driverUserId: cristian.id });
    const a = await prepared();
    const ra = await api(deposito.token).post(`/orders/${a.id}/dispatch`, { version: a.version });
    expect(ra.status, JSON.stringify(ra.body)).toBe(201);
    expect(ra.body.run.id).toBe(full.id);
    const b = await prepared();
    const rb = await api(deposito.token).post(`/orders/${b.id}/dispatch`, { version: b.version });
    expect(rb.body).toMatchObject({ status: 'en_tanda', run: expect.objectContaining({ id: second.id, windowFrom: '15:00' }) });
    const moved = await api(ventas.token).post(`/orders/${a.id}/dispatch`, { version: ra.body.version, runId: second.id });
    expect(moved.body.run.id).toBe(second.id);
    // Mover de tanda conserva el remito; volver a preparación pide anular el remito (6.2, decisión 103).
    expect(moved.body.remitoId).toBe(ra.body.remitoId);
    expect(await t.conn.collection('remitos').countDocuments({ orderIds: new Types.ObjectId(a.id) })).toBe(1);
    const back = await api(ventas.token).post(`/orders/${a.id}/revert`, { version: moved.body.version });
    expect(back.status).toBe(409);
    expect(back.body.code).toBe('INVALID_STATE_TRANSITION');
  });

  it('salida, entrega con cumplimiento y cobro contra reembolso que entra a caja y cancela la venta del remito', async () => {
    const r = await run({ driverUserId: cristian.id });
    const o = await prepared({ payment: { method: 'contra_reembolso' } });
    await api(ventas.token).post(`/orders/${o.id}/dispatch`, { version: o.version, runId: r.id });
    const listed = (await api(cristian.token).get(`/delivery-runs/${r.id}`)).body;
    expect(listed).toMatchObject({ pending: 1, codPendingCents: 12_100, driverName: 'Cristian' });
    const dep = await api(cristian.token).post(`/delivery-runs/${r.id}/depart`, { version: listed.version });
    expect(dep.status, JSON.stringify(dep.body)).toBe(201);
    expect(dep.body.departedAt).toBeTruthy();
    const cur = await getOrder(o.id);
    expect(cur.delivery.departedAt).toBeTruthy();

    const noMethod = await api(cristian.token).post(`/orders/${o.id}/deliver`, { version: cur.version, time: '12:40' });
    expect(noMethod.status).toBe(400);
    const del = await api(cristian.token).post(`/orders/${o.id}/deliver`, { version: cur.version, time: '12:40', receivedBy: 'Recepción', collectedWith: 'efectivo' });
    expect(del.status, JSON.stringify(del.body)).toBe(201);
    expect(del.body).toMatchObject({ status: 'entregado', delivery: expect.objectContaining({ compliance: 'tarde', lateMinutes: 40, onTime: false, receivedBy: 'Recepción' }) });
    // Se registra con el día real, no con el de la tanda (que es mañana).
    const dayAR = (d: Date) => new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Argentina/Buenos_Aires' }).format(d);
    expect(dayAR(new Date(del.body.delivery.deliveredAt))).toBe(dayAR(new Date()));
    const pay = await t.conn.collection('payments').findOne({ _id: new Types.ObjectId(del.body.delivery.paymentId) });
    expect(pay).toMatchObject({ kind: 'cobro', method: 'efectivo', amountCents: 12_100, origin: 'pedidos', cashRegister: true, ledgerEntryId: expect.any(Types.ObjectId) });
    // Etapa 5: el remito asentó la venta al pasar a tanda y el cobro la cancela.
    const entries = await t.conn.collection('ledgerEntries').find({ customerId: pay!.customerId }).sort({ at: 1, _id: 1 }).toArray();
    expect(entries.map((e) => [e.type, e.debitCents, e.creditCents, e.balanceAfterCents])).toEqual([
      ['venta', 12_100, 0, 12_100],
      ['cobro', 0, 12_100, 0],
    ]);
    // Doble clic: ya está entregado.
    expect((await api(cristian.token).post(`/orders/${o.id}/deliver`, { version: cur.version, collectedWith: 'efectivo' })).status).toBe(409);
  });

  it('el repartidor no ve ni opera tandas ajenas', async () => {
    const mine = await run({ driverUserId: cristian.id });
    const theirs = await run({ driverUserId: otro.id });
    const o = await prepared();
    const d = await api(ventas.token).post(`/orders/${o.id}/dispatch`, { version: o.version, runId: theirs.id });
    const lr = await api(cristian.token).get('/delivery-runs');
    expect(lr.status, JSON.stringify(lr.body)).toBe(200);
    const ids = (lr.body as { id: string }[]).map((x) => x.id);
    expect(ids).toContain(mine.id);
    expect(ids).not.toContain(theirs.id);
    expect((await api(cristian.token).get(`/delivery-runs/${theirs.id}`)).status).toBe(404);
    expect((await api(cristian.token).post(`/delivery-runs/${theirs.id}/depart`, { version: 0 })).status).toBe(404);
    expect((await api(cristian.token).post(`/orders/${o.id}/deliver`, { version: d.body.version })).status).toBe(404);
    expect((await api(cristian.token).post('/delivery-runs', { date: '2030-01-01', windowFrom: '09:00', windowTo: '12:00', capacity: 5 })).status).toBe(403);
    // Ventas ve todas las tandas.
    expect(((await api(ventas.token).get('/delivery-runs')).body as { id: string }[]).map((x) => x.id)).toEqual(expect.arrayContaining([mine.id, theirs.id]));
    expect((await api(otro.token).post(`/orders/${o.id}/deliver`, { version: d.body.version })).status).toBe(201);
  });

  it('una tanda con pedidos no se borra; sin pedidos sí', async () => {
    const r = await run();
    const o = await prepared();
    await api(ventas.token).post(`/orders/${o.id}/dispatch`, { version: o.version, runId: r.id });
    expect((await t.http().delete(`/api/v1/delivery-runs/${r.id}`).set(bearer(ventas.token))).body.code).toBe('IN_USE');
    const empty = await run();
    expect((await t.http().delete(`/api/v1/delivery-runs/${empty.id}`).set(bearer(ventas.token))).status).toBe(200);
  });
});

describe('repetir pedido', () => {
  it('devuelve los mismos productos y cantidades a precios vigentes', async () => {
    const p = await product([10], 20_000);
    const o = await order(ventas.token, (await customer()).id, [line(p, 0, 3)]);
    await api(admin.token).patch(`/products/${p.id}/price`, { priceCents: 25_000, version: p.version });
    const r = await api(ventas.token).post(`/orders/${o.id}/repeat`);
    expect(r.body).toMatchObject({ repeatOfOrderId: o.id, missing: [], items: [expect.objectContaining({ qty: 3, unitPriceCents: 25_000 })] });
    const n = await order(ventas.token, r.body.customerId, r.body.items.map(({ productId, variantId, qty }: { productId: string; variantId: string; qty: number }) => ({ productId, variantId, qty })), { repeatOfOrderId: o.id });
    expect(n.items[0]!.unitPriceCents).toBe(25_000);
    expect((await getOrder(n.id)).repeatOfOrderId).toBe(o.id);
  });
});
