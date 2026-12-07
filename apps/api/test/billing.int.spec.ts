import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { Types } from 'mongoose';
import { bearer, createTestApp, loginAs, reauth, type TestApp } from './helpers';

// Etapa 5: remitos y mostrador. Criterios: cada venta de mostrador genera remito y descuenta stock; la caja separa
// local y pedidos; una venta en pausa se retoma intacta (la venta en curso vive en el servidor).

let t: TestApp;
type U = Awaited<ReturnType<typeof loginAs>>;
let admin: U, ventas: U, deposito: U, cajero: U;
const api = (token: string) => ({
  get: (url: string) => t.http().get(`/api/v1${url}`).set(bearer(token)),
  pdf: (url: string) => t.http().get(`/api/v1${url}`).set(bearer(token)).responseType('blob'),
  post: (url: string, body?: object, headers: Record<string, string> = {}) => t.http().post(`/api/v1${url}`).set(bearer(token)).set(headers).send(body),
  put: (url: string, body?: object) => t.http().put(`/api/v1${url}`).set(bearer(token)).send(body),
  patch: (url: string, body?: object) => t.http().patch(`/api/v1${url}`).set(bearer(token)).send(body),
  delete: (url: string) => t.http().delete(`/api/v1${url}`).set(bearer(token)),
});

beforeAll(async () => {
  t = await createTestApp();
  admin = await loginAs(t, 'admin');
  ventas = await loginAs(t, 'ventas');
  deposito = await loginAs(t, 'deposito');
  cajero = await loginAs(t, 'ventas', { name: 'Cajero' });
});
afterAll(() => t.close());

let seq = 0;
type Product = { id: string; variants: { id: string; stock: number }[] };
async function product(stocks: number[] = [10], priceCents = 10_000): Promise<Product> {
  const n = ++seq;
  const r = await api(admin.token).post('/products', { sku: `POS-${n}`, name: `Producto ${n}`, brand: 'Marca', category: 'descartables', priceCents, variants: stocks.map((stock, i) => ({ name: `V${i}`, minStock: 0, stock })) });
  expect(r.status, JSON.stringify(r.body)).toBe(201);
  return r.body;
}
async function customer(extra: Record<string, unknown> = {}) {
  const r = await api(admin.token).post('/customers', { name: `Cliente ${++seq}`, ivaCondition: 'Monotributo', preferredPayment: 'transferencia', email: `c${seq}@ejemplo.test`, ...extra });
  expect(r.status, JSON.stringify(r.body)).toBe(201);
  return r.body as { id: string };
}
const cfId = async () => String((await t.conn.model('Customer').findOne({ code: 'CF' }).lean<{ _id: Types.ObjectId }>())!._id);
const line = (p: Product, qty = 1, i = 0) => ({ productId: p.id, variantId: p.variants[i]!.id, qty });
const sale = (customerId: string, items: object[], extra: object = {}) => ({ customerId, items, discountPct: 0, posMethod: 'efectivo', buyerName: '', buyerDocument: '', cashReceivedCents: null, ...extra });
const stockOf = async (p: Product, i = 0) => ((await api(admin.token).get(`/products/${p.id}`)).body as Product).variants[i]!.stock;
const balanceOf = async (id: string) => (await api(admin.token).get(`/customers/${id}`)).body.balanceCents as number;
const key = () => `k-${new Types.ObjectId().toHexString()}`;

describe('venta de mostrador', () => {
  it('cada venta genera remito, descuenta stock, cobra en caja y borra la venta en curso', async () => {
    const p = await product([5], 10_000);
    const c = await customer();
    await api(ventas.token).put('/pos/draft', { customerId: c.id, items: [line(p, 2)], discountPct: 0, posMethod: 'efectivo', buyerName: '', buyerDocument: '' });
    const r = await api(ventas.token).post('/pos/checkout', sale(c.id, [line(p, 2)], { cashReceivedCents: 30_000 }), { 'Idempotency-Key': key() });
    expect(r.status, JSON.stringify(r.body)).toBe(201);
    expect(r.body).toMatchObject({ totalCents: 24_200, changeCents: 5_800, remitoNumber: expect.stringMatching(/^0003-\d{8}$/), orderNumber: expect.stringMatching(/^P-\d{4}$/) });
    expect(await stockOf(p)).toBe(3);
    const mov = await t.conn.collection('stockMovements').findOne({ productId: new Types.ObjectId(p.id), reason: 'pos_sale' });
    expect(mov).toMatchObject({ qty: -2, balanceAfter: 3, refId: r.body.orderId });
    const order = await t.conn.collection('orders').findOne({ _id: new Types.ObjectId(r.body.orderId) });
    expect(order).toMatchObject({ source: 'pos', status: 'entregado', stockCommitted: true, remitoId: new Types.ObjectId(r.body.remitoId), payment: { method: 'contado', posMethod: 'efectivo' } });
    const remito = (await api(ventas.token).get(`/remitos/${r.body.remitoId}`)).body;
    expect(remito).toMatchObject({ formatted: r.body.remitoNumber, orderNumber: r.body.orderNumber, state: 'pendiente', delivery: 'Retira en el local', accountSnapshot: null, totals: { totalCents: 24_200 } });
    const pay = await t.conn.collection('payments').findOne({ number: r.body.paymentNumber });
    expect(pay).toMatchObject({ kind: 'cobro', method: 'efectivo', origin: 'local', cashRegister: true, amountCents: 24_200 });
    // En el libro: la venta del remito y el cobro, saldo 0.
    const entries = await t.conn.collection('ledgerEntries').find({ customerId: new Types.ObjectId(c.id) }).sort({ at: 1, _id: 1 }).toArray();
    expect(entries.map((e) => [e.type, e.debitCents, e.creditCents, e.balanceAfterCents])).toEqual([
      ['venta', 24_200, 0, 24_200],
      ['cobro', 0, 24_200, 0],
    ]);
    expect((await api(ventas.token).get('/pos/draft')).body.items).toEqual([]);
  });

  it('sin stock suficiente no vende nada (ni remito ni movimientos)', async () => {
    const p = await product([1]);
    const q = await product([5]);
    const c = await customer();
    const remitosBefore = await t.conn.collection('remitos').countDocuments();
    const r = await api(ventas.token).post('/pos/checkout', sale(c.id, [line(q, 2), line(p, 3)]));
    expect(r.status).toBe(409);
    expect(r.body.code).toBe('INSUFFICIENT_STOCK');
    expect(r.body.details).toEqual([expect.objectContaining({ requested: 3, available: 1 })]);
    expect([await stockOf(p), await stockOf(q)]).toEqual([1, 5]);
    expect(await t.conn.collection('remitos').countDocuments()).toBe(remitosBefore);
  });

  it('dos cobros con la misma Idempotency-Key hacen una sola venta; dos ventas por la última unidad, una sola', async () => {
    const p = await product([5]);
    const c = await customer();
    const k = key();
    const [a, b] = await Promise.all([api(ventas.token).post('/pos/checkout', sale(c.id, [line(p)]), { 'Idempotency-Key': k }), api(ventas.token).post('/pos/checkout', sale(c.id, [line(p)]), { 'Idempotency-Key': k })]);
    expect([a.status, b.status]).toEqual([201, 201]);
    expect(a.body.orderId).toBe(b.body.orderId);
    expect(await stockOf(p)).toBe(4);

    const last = await product([1]);
    const rs = await Promise.all([api(ventas.token).post('/pos/checkout', sale(c.id, [line(last)])), api(cajero.token).post('/pos/checkout', sale(c.id, [line(last)]))]);
    expect(rs.map((r) => r.status).sort()).toEqual([201, 409]);
    expect(await stockOf(last)).toBe(0);
  });

  it('la numeración de remitos no tiene huecos entre mostrador y tandas en paralelo', async () => {
    const p = await product([50], 1_000);
    const c = await customer();
    const tomorrow = new Date(Date.now() + 86_400_000).toISOString().slice(0, 10);
    const run = (await api(admin.token).post('/delivery-runs', { date: tomorrow, windowFrom: '09:00', windowTo: '12:00', capacity: 50 })).body;
    const orders = [];
    for (let i = 0; i < 4; i++) {
      const o = (await api(ventas.token).post('/orders', { customerId: c.id, items: [line(p)], payment: { method: 'transferencia' } })).body;
      orders.push((await api(ventas.token).post(`/orders/${o.id}/confirm`, { version: o.version })).body);
    }
    const before = (await t.conn.collection('counters').findOne({ _id: 'remito:0003' as never }))?.seq ?? 0;
    const rs = await Promise.all([
      ...orders.map((o) => api(deposito.token).post(`/orders/${o.id}/dispatch`, { version: o.version, runId: run.id })),
      ...[1, 2, 3, 4].map(() => api(ventas.token).post('/pos/checkout', sale(c.id, [line(p)]))),
    ]);
    expect(rs.map((r) => r.status)).toEqual(Array(8).fill(201));
    const nums = (await t.conn.collection('remitos').find({ number: { $gt: before } }).toArray()).map((r) => r.number as number).sort((x, y) => x - y);
    expect(nums).toEqual([1, 2, 3, 4, 5, 6, 7, 8].map((n) => before + n));
  });

  it('cuenta corriente: respeta el tope, el admin autoriza y el remito congela el saldo', async () => {
    const p = await product([10], 100_000);
    const c = await customer({ phone: `+549223666${String(seq + 1).padStart(4, '0')}` });
    await reauth(t, admin.token);
    await api(admin.token).patch(`/customers/${c.id}/credit-limit`, { creditLimitCents: 200_000 });
    const ok = await api(ventas.token).post('/pos/checkout', sale(c.id, [line(p)], { posMethod: 'cuenta_corriente' }));
    expect(ok.status, JSON.stringify(ok.body)).toBe(201);
    expect(ok.body.paymentNumber).toBeNull();
    const r1 = (await api(ventas.token).get(`/remitos/${ok.body.remitoId}`)).body;
    expect(r1.accountSnapshot).toEqual({ previousBalanceCents: 0, purchaseCents: 121_000, newBalanceCents: 121_000 });
    expect(r1.payment.label).toContain('Cuenta corriente');

    const over = await api(ventas.token).post('/pos/checkout', sale(c.id, [line(p)], { posMethod: 'cuenta_corriente' }));
    expect(over.status).toBe(409);
    expect(over.body).toMatchObject({ code: 'CREDIT_LIMIT_EXCEEDED', details: { excess: 42_000 } });
    expect((await api(ventas.token).post('/pos/checkout', sale(c.id, [line(p)], { posMethod: 'cuenta_corriente', override: true }))).status).toBe(403);
    const auth = await api(admin.token).post('/pos/checkout', sale(c.id, [line(p)], { posMethod: 'cuenta_corriente', override: true }));
    expect(auth.status, JSON.stringify(auth.body)).toBe(201);
    expect(await balanceOf(c.id)).toBe(242_000);
    expect(await stockOf(p)).toBe(8);
  });

  it('consumidor final: sin cuenta corriente, sin libro y con nombre y DNI sobre el umbral', async () => {
    const p = await product([10], 100_000);
    const cf = await cfId();
    expect((await api(ventas.token).post('/pos/checkout', sale(cf, [line(p)], { posMethod: 'cuenta_corriente' }))).status).toBe(400);
    const r = await api(ventas.token).post('/pos/checkout', sale(cf, [line(p)], { posMethod: 'debito' }));
    expect(r.status, JSON.stringify(r.body)).toBe(201);
    expect(await t.conn.collection('ledgerEntries').countDocuments({ customerId: new Types.ObjectId(cf) })).toBe(0);
    expect(await t.conn.collection('payments').findOne({ number: r.body.paymentNumber })).toMatchObject({ method: 'debito', cashRegister: true, ledgerEntryId: null });

    await reauth(t, admin.token);
    const arcaNow = (await api(admin.token).get('/settings')).body.arca;
    expect((await api(admin.token).patch('/settings/arca', { ...arcaNow, cfIdentificationThresholdCents: 100_000 })).status).toBe(200);
    const anon = await api(ventas.token).post('/pos/checkout', sale(cf, [line(p)]));
    expect(anon.status).toBe(400);
    expect(anon.body.details).toEqual({ field: 'buyer' });
    const named = await api(ventas.token).post('/pos/checkout', sale(cf, [line(p)], { buyerName: 'Juan Pérez', buyerDocument: '30111222' }));
    expect(named.status, JSON.stringify(named.body)).toBe(201);
    expect((await api(ventas.token).get(`/remitos/${named.body.remitoId}`)).body.customer).toMatchObject({ name: 'Juan Pérez', cuit: '30111222' });
    await api(admin.token).patch('/settings/arca', { ...arcaNow, cfIdentificationThresholdCents: null });
  });

  it('depósito y reparto no venden en mostrador', async () => {
    expect((await api(deposito.token).get('/pos/draft')).status).toBe(403);
    expect((await api(deposito.token).post('/pos/checkout', sale(await cfId(), []))).status).toBe(403);
  });
});

describe('ventas en curso y en pausa', () => {
  it('la venta en curso se guarda en el servidor; pausar, retomar (otro usuario del puesto) y descartar', async () => {
    const p = await product([10]);
    const q = await product([10]);
    const c = await customer();
    const draft = { customerId: c.id, items: [{ ...line(p, 3), unitPriceCents: 9_000, discountPct: 5 }], discountPct: 2, posMethod: 'debito', buyerName: '', buyerDocument: '' };
    expect((await api(ventas.token).put('/pos/draft', draft)).status).toBe(200);
    // "Recargar la página": se lee de nuevo y está intacta.
    const read = (await api(ventas.token).get('/pos/draft')).body;
    expect(read).toMatchObject({ customerId: c.id, discountPct: 2, posMethod: 'debito', items: [expect.objectContaining({ productId: p.id, qty: 3, unitPriceCents: 9_000, discountPct: 5, stock: 10 })] });

    const paused = await api(ventas.token).post('/pos/pause');
    expect(paused.status).toBe(201);
    expect(paused.body.items).toEqual([]);
    const list = (await api(cajero.token).get('/pos/paused')).body as { id: string; customerName: string; units: number; pausedBy: string }[];
    const mine = list.find((x) => x.units === 3 && x.customerName?.startsWith('Cliente '))!;
    expect(mine).toMatchObject({ units: 3, pausedBy: expect.any(String) });

    // El cajero tenía otra venta en curso: al retomar, la suya queda en pausa.
    await api(cajero.token).put('/pos/draft', { ...draft, customerId: null, items: [line(q, 1)] });
    const resumed = await api(cajero.token).post(`/pos/resume/${mine.id}`);
    expect(resumed.status).toBe(201);
    expect(resumed.body).toMatchObject({ customerId: c.id, discountPct: 2, posMethod: 'debito', items: [expect.objectContaining({ qty: 3, unitPriceCents: 9_000, discountPct: 5 })] });
    const after = (await api(cajero.token).get('/pos/paused')).body as { id: string; units: number }[];
    expect(after.some((x) => x.id === mine.id)).toBe(false);
    const swapped = after.find((x) => x.units === 1)!;
    expect((await api(cajero.token).delete(`/pos/paused/${swapped.id}`)).status).toBe(200);
    expect((await api(cajero.token).delete(`/pos/paused/${swapped.id}`)).status).toBe(404);
    expect((await api(ventas.token).post('/pos/pause')).status).toBe(400);
  });
});

describe('caja del día', () => {
  it('separa local y pedidos, filtra por usuario y no suma lo vendido a cuenta corriente', async () => {
    // Usuario propio: los otros tests venden con `cajero` (la venta por la última unidad la gana cualquiera de los dos).
    const cajero = await loginAs(t, 'ventas', { name: 'Caja' });
    const p = await product([20], 10_000);
    const c = await customer({ phone: `+549223666${String(seq + 1).padStart(4, '0')}` });
    await reauth(t, admin.token);
    await api(admin.token).patch(`/customers/${c.id}/credit-limit`, { creditLimitCents: 1_000_000 });
    expect((await api(cajero.token).post('/pos/checkout', sale(c.id, [line(p)]))).status).toBe(201); // 12.100 efectivo
    expect((await api(cajero.token).post('/pos/checkout', sale(c.id, [line(p, 2)], { posMethod: 'qr' }))).status).toBe(201); // 24.200
    expect((await api(cajero.token).post('/pos/checkout', sale(c.id, [line(p, 3)], { posMethod: 'cuenta_corriente' }))).status).toBe(201); // 36.300
    const cobro = await api(cajero.token).post('/payments', { customerId: c.id, amountCents: 5_000, method: 'transferencia' }, { 'Idempotency-Key': key() });
    expect(cobro.status, JSON.stringify(cobro.body)).toBe(201);

    const all = (await api(cajero.token).get(`/cash-register?userId=${cajero.id}`)).body;
    expect(all.totals).toMatchObject({ inRegisterCents: 41_300, localCents: 36_300, ordersCents: 5_000, onAccountCents: 36_300, byMethod: { efectivo: 12_100, mercado_pago: 24_200, transferencia: 5_000 } });
    expect(all.rows).toHaveLength(4);
    expect(all.rows.find((r: { method: string }) => r.method === 'cuenta_corriente')).toMatchObject({ inRegister: false, origin: 'local' });
    const local = (await api(cajero.token).get(`/cash-register?userId=${cajero.id}&origin=local`)).body;
    expect(local.rows).toHaveLength(3);
    expect(local.totals.inRegisterCents).toBe(36_300);
    const pedidos = (await api(cajero.token).get(`/cash-register?userId=${cajero.id}&origin=pedidos`)).body;
    expect(pedidos.totals.inRegisterCents).toBe(5_000);
    expect(all.users).toEqual(expect.arrayContaining([{ id: cajero.id, name: 'Caja' }]));
    expect((await api(deposito.token).get('/cash-register')).status).toBe(403);
    // Otro día: vacía.
    expect((await api(cajero.token).get('/cash-register?date=2020-01-01')).body.rows).toEqual([]);
  });
});

describe('remitos', () => {
  async function dispatched(method = 'cuenta_corriente') {
    const p = await product([10], 10_000);
    const c = await customer({ phone: `+549223666${String(seq + 1).padStart(4, '0')}` });
    await reauth(t, admin.token);
    await api(admin.token).patch(`/customers/${c.id}/credit-limit`, { creditLimitCents: 1_000_000 });
    const o = (await api(ventas.token).post('/orders', { customerId: c.id, items: [line(p, 2)], payment: { method } })).body;
    const conf = (await api(ventas.token).post(`/orders/${o.id}/confirm`, { version: o.version })).body;
    const tomorrow = new Date(Date.now() + 86_400_000).toISOString().slice(0, 10);
    const run = (await api(admin.token).post('/delivery-runs', { date: tomorrow, windowFrom: '09:00', windowTo: '12:00', capacity: 10 })).body;
    const d = await api(deposito.token).post(`/orders/${conf.id}/dispatch`, { version: conf.version, runId: run.id });
    expect(d.status, JSON.stringify(d.body)).toBe(201);
    return { p, c, order: d.body as { id: string; remitoId: string; version: number } };
  }

  it('pasar a tanda emite el remito con la venta asentada y el recuadro de cuenta corriente', async () => {
    const { c, order } = await dispatched();
    expect(order.remitoId).toBeTruthy();
    const r = (await api(deposito.token).get(`/remitos/${order.remitoId}`)).body;
    expect(r).toMatchObject({ accountSnapshot: { previousBalanceCents: 0, purchaseCents: 24_200, newBalanceCents: 24_200 }, delivery: expect.stringMatching(/^Tanda \d{2}\/\d{2}\/\d{4} 09:00–12:00$/) });
    expect(await balanceOf(c.id)).toBe(24_200);
    const list = (await api(ventas.token).get(`/remitos?customerId=${c.id}`)).body;
    expect(list).toEqual([expect.objectContaining({ id: order.remitoId, state: 'pendiente', totalCents: 24_200 })]);
  });

  it('PDF con original y duplicado; presupuesto en PDF; vista previa solo admin', async () => {
    const { order } = await dispatched('transferencia');
    const res = await api(deposito.token).pdf(`/remitos/${order.remitoId}/pdf`);
    expect(res.status).toBe(200);
    expect(res.headers['content-type']).toBe('application/pdf');
    const pdf = (res.body as Buffer).toString('latin1');
    expect(pdf.startsWith('%PDF-')).toBe(true);
    expect(pdf.match(/\/Type \/Page\b(?!s)/g)).toHaveLength(2);
    const r = (await api(admin.token).get(`/remitos/${order.remitoId}`)).body;
    expect(pdf).toContain(`REMITO ${r.formatted}`);

    const preview = await t.http().post('/api/v1/settings/documents/preview').set(bearer(admin.token)).send({ kind: 'presupuesto' }).responseType('blob');
    expect(preview.status).toBe(201);
    expect((preview.body as Buffer).toString('latin1')).toContain('PRESUPUESTO PR-0000');
    expect((await api(ventas.token).post('/settings/documents/preview', { kind: 'remito' })).status).toBe(403);
  });

  it('envío por email con el PDF adjunto, registro de WhatsApp y "dejar como remito"', async () => {
    const { order } = await dispatched('transferencia');
    const before = t.outbox.length;
    const e = await api(ventas.token).post(`/remitos/${order.remitoId}/send`, { channel: 'email' });
    expect(e.status, JSON.stringify(e.body)).toBe(201);
    const mail = t.outbox[before] as { to: string; subject: string; attachments?: { filename: string; content: Buffer }[] };
    expect(mail.subject).toContain('Remito R 0003-');
    expect(mail.attachments![0]!.filename).toMatch(/^Remito-R-0003-\d{8}\.pdf$/);
    expect(mail.attachments![0]!.content.subarray(0, 5).toString()).toBe('%PDF-');
    await reauth(t, admin.token);
    const templates = { orderConfirmed: null, orderDispatched: null, documentSent: { name: 'envio_documento', language: 'es_AR' }, quoteSent: { name: 'envio_presupuesto', language: 'es_AR' }, restockAvailable: null };
    expect((await api(admin.token).patch('/settings/whatsapp', { phoneNumberId: '', wabaId: '', templates })).status).toBe(200);
    const w = await api(ventas.token).post(`/remitos/${order.remitoId}/send`, { channel: 'whatsapp' });
    expect(w.body.sends.map((s: { channel: string; status: string }) => [s.channel, s.status])).toEqual([
      ['email', 'enviado'],
      ['whatsapp', 'en_cola'],
    ]);
    await expect.poll(async () => (await api(ventas.token).get(`/remitos/${order.remitoId}`)).body.sends[1].status, { timeout: 5_000 }).toBe('enviado');
    expect(t.meta.sent.at(-1)).toMatchObject({ type: 'template', template: { name: 'envio_documento', components: [{ type: 'header', parameters: [{ type: 'document', document: { filename: expect.stringMatching(/^Remito-R-0003-\d{8}\.pdf$/) } }] }, expect.anything()] } });
    expect((await api(deposito.token).post(`/remitos/${order.remitoId}/send`, { channel: 'whatsapp' })).status).toBe(403);
    const d = await api(ventas.token).post(`/remitos/${order.remitoId}/decision`, { decision: 'solo_remito', version: w.body.version });
    expect(d.body.state).toBe('solo_remito');
    expect((await api(ventas.token).post(`/remitos/${order.remitoId}/decision`, { decision: 'pendiente', version: w.body.version })).status).toBe(409);
    expect((await t.conn.collection('orders').findOne({ _id: new Types.ObjectId(order.id) }))!.invoiceDecision).toBe('solo_remito');
  });

  it('anular (admin con contraseña reciente): repone stock, contraasiento y el pedido vuelve a nuevo', async () => {
    const { p, c, order } = await dispatched();
    expect(await stockOf(p)).toBe(8);
    const r = (await api(admin.token).get(`/remitos/${order.remitoId}`)).body;
    expect((await api(ventas.token).post(`/remitos/${order.remitoId}/void`, { reason: 'Error de carga', version: r.version })).status).toBe(403);
    await reauth(t, admin.token);
    const v = await api(admin.token).post(`/remitos/${order.remitoId}/void`, { reason: 'Error de carga', version: r.version });
    expect(v.status, JSON.stringify(v.body)).toBe(201);
    expect(v.body).toMatchObject({ state: 'anulado', voided: expect.objectContaining({ reason: 'Error de carga' }) });
    expect(await stockOf(p)).toBe(10);
    expect(await balanceOf(c.id)).toBe(0);
    const o = (await api(admin.token).get(`/orders/${order.id}`)).body;
    expect(o).toMatchObject({ status: 'nuevo', stockCommitted: false, remitoId: null, run: null });
    expect((await api(admin.token).post(`/remitos/${order.remitoId}/void`, { reason: 'Otra vez', version: v.body.version })).status).toBe(409);
    // La deuda del remito anulado no queda vencida (asiento y contraasiento se descartan).
    expect((await api(admin.token).get(`/customers/${c.id}`)).body.credit.overdueCents).toBe(0);

    // Venta de mostrador: queda anulada.
    const s = await api(ventas.token).post('/pos/checkout', sale(c.id, [line(p)]));
    const rs = (await api(admin.token).get(`/remitos/${s.body.remitoId}`)).body;
    await api(admin.token).post(`/remitos/${s.body.remitoId}/void`, { reason: 'Cliente arrepentido', version: rs.version });
    expect((await t.conn.collection('orders').findOne({ _id: new Types.ObjectId(s.body.orderId) }))!.status).toBe('anulado');
    expect(await stockOf(p)).toBe(10);
  });

  it('presupuesto: PDF y envío por email', async () => {
    const p = await product([10]);
    const c = await customer();
    const q = (await api(ventas.token).post('/quotes', { customerId: c.id, items: [line(p)] })).body;
    const pdf = await api(ventas.token).pdf(`/quotes/${q.id}/pdf`);
    expect(pdf.status).toBe(200);
    expect((pdf.body as Buffer).toString('latin1')).toContain(`PRESUPUESTO ${q.number}`);
    const before = t.outbox.length;
    const s = await api(ventas.token).post(`/quotes/${q.id}/send`, { channel: 'email', version: q.version });
    expect(s.status, JSON.stringify(s.body)).toBe(201);
    expect(s.body.status).toBe('enviado');
    expect(s.body.sends[0]).toMatchObject({ channel: 'email', status: 'enviado' });
    expect(t.outbox[before]!.subject).toContain(q.number);
  });
});

describe('datos de ejemplo', () => {
  it('el seed suma remitos a lo despachado, ventas de mostrador del día, 3 remitos sin facturar de un cliente y una venta en pausa', async () => {
    const { seedCustomers, seedInventory, seedInvoices, seedOrders, seedSales } = await import('../src/cli/example-data');
    await t.conn.collection('users').updateOne({ _id: new Types.ObjectId(ventas.id) }, { $set: { email: 'julian@ejemplo.test' } });
    await t.conn.collection('users').updateOne({ _id: new Types.ObjectId(cajero.id) }, { $set: { email: 'sofia@ejemplo.test' } });
    await seedInventory(t.conn);
    await seedCustomers(t.conn);
    await seedOrders(t.conn);
    expect((await seedSales(t.conn)).created).toBe(true);
    expect((await seedSales(t.conn)).created).toBe(false);
    const dispatched = await t.conn.collection('orders').find({ example: true, status: { $in: ['en_tanda', 'entregado'] } }).toArray();
    expect(dispatched.every((o) => o.remitoId)).toBe(true);
    const sonrisas = await t.conn.collection('customers').findOne({ example: true, name: 'Consultorio Sonrisas (Dr. Gómez)' });
    expect(await t.conn.collection('remitos').countDocuments({ customerId: sonrisas!._id, invoiceId: null, voided: null })).toBeGreaterThanOrEqual(3);
    const caja = (await api(admin.token).get('/cash-register')).body;
    expect(caja.totals.localCents).toBeGreaterThan(0);
    expect(caja.totals.onAccountCents).toBeGreaterThan(0);
    expect(await t.conn.collection('posDrafts').countDocuments({ paused: true })).toBeGreaterThanOrEqual(1);
    // Etapa 6: facturas de ejemplo y cuotas del Círculo; Consultorio Sonrisas sigue con sus remitos sin facturar.
    expect((await seedInvoices(t.conn)).created).toBe(true);
    expect((await seedInvoices(t.conn)).created).toBe(false);
    const invs = await t.conn.collection('invoices').find({ example: true }).toArray();
    expect(invs.map((i) => [i.letter, i.arca.status, i.payment.method]).sort()).toEqual(
      [
        ['A', 'autorizado', 'cuenta_corriente'],
        ['B', 'autorizado', 'circulo'],
        ['B', 'autorizado', 'circulo'],
        ['B', 'pendiente_manual', 'cobrado'],
      ].sort(),
    );
    expect(await t.conn.collection('circuloInstallments').countDocuments({ example: true })).toBe(9);
    expect(await t.conn.collection('remitos').countDocuments({ customerId: sonrisas!._id, invoiceId: null, voided: null })).toBeGreaterThanOrEqual(3);
    // El saldo cacheado coincide con el libro para todos los clientes de ejemplo.
    for (const c of await t.conn.collection('customers').find({ example: true }).toArray()) {
      const last = await t.conn.collection('ledgerEntries').find({ customerId: c._id }).sort({ _id: -1 }).limit(1).next();
      const sum = await t.conn.collection('ledgerEntries').aggregate([{ $match: { customerId: c._id } }, { $group: { _id: null, d: { $sum: '$debitCents' }, h: { $sum: '$creditCents' } } }]).next();
      expect(c.balanceCents, c.name).toBe(sum ? sum.d - sum.h : 0);
      if (last) expect(last.balanceAfterCents).toBe(c.balanceCents);
    }
  });
});
