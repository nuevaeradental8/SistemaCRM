import { Types } from 'mongoose';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { startArcaSim, selfSignedCert, type ArcaSim } from './arca-sim';
import { bearer, createTestApp, loginAs, reauth, type TestApp } from './helpers';

// Etapa 9: devoluciones (6.13). Criterio: una devolución facturada genera la nota de crédito y repone el stock de lo
// marcado. Contra el simulador de ARCA y el replica set en memoria.

let t: TestApp;
let sim: ArcaSim;
type U = Awaited<ReturnType<typeof loginAs>>;
let admin: U, ventas: U, deposito: U;
const api = (token: string) => ({
  get: (url: string) => t.http().get(`/api/v1${url}`).set(bearer(token)),
  post: (url: string, body?: object, headers: Record<string, string> = {}) => t.http().post(`/api/v1${url}`).set(bearer(token)).set(headers).send(body),
  patch: (url: string, body?: object) => t.http().patch(`/api/v1${url}`).set(bearer(token)).send(body),
  put: (url: string, body?: object) => t.http().put(`/api/v1${url}`).set(bearer(token)).send(body),
});
const key = () => ({ 'Idempotency-Key': `k-${new Types.ObjectId().toHexString()}` });

beforeAll(async () => {
  sim = await startArcaSim(0, 2_000);
  process.env.ARCA_WSAA_URL = sim.url;
  process.env.ARCA_WSFE_URL = sim.url;
  t = await createTestApp();
  admin = await loginAs(t, 'admin');
  ventas = await loginAs(t, 'ventas');
  deposito = await loginAs(t, 'deposito');
  await reauth(t, admin.token);
  expect((await api(admin.token).patch('/settings/arca', { mode: 'webservice', env: 'homologacion', cuit: '20123456786', pointOfSale: 3, manualPointOfSale: 4, cfIdentificationThresholdCents: null })).status).toBe(200);
  expect((await api(admin.token).put('/settings/arca/certificate', selfSignedCert())).status).toBe(200);
});
afterAll(async () => {
  await t?.close();
  await sim?.close();
});

let seq = 0;
async function customer() {
  const r = await api(admin.token).post('/customers', { name: `Cliente D ${++seq}`, ivaCondition: 'Responsable Inscripto', cuit: '30712345671', preferredPayment: 'cuenta_corriente' });
  await reauth(t, admin.token);
  await api(admin.token).patch(`/customers/${r.body.id}/credit-limit`, { creditLimitCents: 100_000_000 });
  return r.body.id as string;
}
async function product(stock = 100) {
  const r = await api(admin.token).post('/products', { sku: `DEV-${++seq}`, name: `Insumo ${seq}`, brand: 'Marca', category: 'descartables', priceCents: 10_000, variants: [{ name: 'A', minStock: 0, stock }, { name: 'B', minStock: 0, stock }] });
  return r.body as { id: string; variants: { id: string; name: string }[] };
}
async function remito(c: string, p: Awaited<ReturnType<typeof product>>, method = 'cuenta_corriente', cash: number | null = null) {
  const r = await api(ventas.token).post('/pos/checkout', { customerId: c, items: [{ productId: p.id, variantId: p.variants[0]!.id, qty: 5 }, { productId: p.id, variantId: p.variants[1]!.id, qty: 2 }], discountPct: 0, posMethod: method, buyerName: '', buyerDocument: '', cashReceivedCents: cash }, key());
  expect(r.status, JSON.stringify(r.body)).toBe(201);
  return r.body.remitoId as string;
}
const stockOf = async (p: { id: string }, i: number) => ((await t.conn.collection('products').findOne({ _id: new Types.ObjectId(p.id) }))!.variants as { stock: number }[])[i]!.stock;
const balance = async (c: string) => (await t.conn.collection('customers').findOne({ _id: new Types.ObjectId(c) }))!.balanceCents as number;
async function waitInvoice(id: string) {
  for (let i = 0; i < 100; i++) {
    const r = (await api(admin.token).get(`/invoices/${id}`)).body;
    if (r.arca.status !== 'pendiente') return r;
    await new Promise((res) => setTimeout(res, 100));
  }
  throw new Error('sin CAE');
}

describe('devolución facturada (criterio de aceptación)', () => {
  it('genera la nota de crédito parcial asociada y repone el stock solo de lo marcado', async () => {
    const c = await customer();
    const p = await product();
    const rid = await remito(c, p);
    const inv = await api(ventas.token).post('/invoices/from-remitos', { customerId: c, remitoIds: [rid], letter: 'A', discountPct: 0, payment: { method: 'cuenta_corriente' } }, key());
    expect(inv.status).toBe(201);
    await waitInvoice(inv.body.id);
    const src = (await api(ventas.token).get(`/returns/source/${rid}`)).body;
    expect(src.invoice).toMatchObject({ id: inv.body.id, status: 'autorizado' });
    expect(src.settlements).toEqual(['nota_credito', 'cambio']);
    expect(src.lines.map((l: { available: number }) => l.available)).toEqual([5, 2]);

    const [a0, b0, bal0] = [await stockOf(p, 0), await stockOf(p, 1), await balance(c)];
    const body = { remitoId: rid, items: [{ variantId: p.variants[0]!.id, qty: 2, restock: true }, { variantId: p.variants[1]!.id, qty: 1, restock: false }], reason: 'falla', settlement: 'nota_credito' };
    const pv = await api(ventas.token).post('/returns', { ...body, preview: true });
    expect(pv.body.totals.totalCents).toBe(36_300); // 3 u. × $100 + 21%
    expect(await stockOf(p, 0)).toBe(a0); // la vista previa no guarda nada

    const r = await api(ventas.token).post('/returns', body, key());
    expect(r.status, JSON.stringify(r.body)).toBe(201);
    expect(r.body).toMatchObject({ number: expect.stringMatching(/^D-\d{4}$/), settlement: 'nota_credito', totals: { totalCents: 36_300 }, creditNote: { label: expect.stringMatching(/^NC A /) } });
    // Stock: vuelven las 2 de A (marcadas); la de B (fallada) no.
    expect(await stockOf(p, 0)).toBe(a0 + 2);
    expect(await stockOf(p, 1)).toBe(b0);
    expect(await t.conn.collection('stockMovements').countDocuments({ refType: 'return', reason: 'return' })).toBeGreaterThanOrEqual(1);
    // Nota de crédito electrónica parcial, asociada a la factura, con CAE; acredita solo lo devuelto.
    const nc = await waitInvoice(r.body.creditNote.id);
    expect(nc).toMatchObject({ type: 'nota_credito', arca: { status: 'autorizado' }, totals: { totalCents: 36_300 } });
    expect(String((await t.conn.collection('invoices').findOne({ _id: new Types.ObjectId(nc.id) }))!.associatedInvoiceId)).toBe(inv.body.id);
    expect(await balance(c)).toBe(bal0 - 36_300);
    // La factura sigue vigente (no se anula entera).
    expect((await api(admin.token).get(`/invoices/${inv.body.id}`)).body.voided).toBeFalsy();
    expect((await api(ventas.token).get(`/returns/source/${rid}`)).body.lines.map((l: { available: number }) => l.available)).toEqual([3, 1]);
    // No se puede devolver más de lo que queda.
    const over = await api(ventas.token).post('/returns', { ...body, items: [{ variantId: p.variants[0]!.id, qty: 4, restock: true }] }, key());
    expect(over.status).toBe(409);
    // Con nota de crédito no se anula; la factura ya no se anula entera.
    await reauth(t, ventas.token);
    expect((await api(ventas.token).post(`/returns/${r.body.id}/void`, { reason: 'prueba' })).status).toBe(409);
    await reauth(t, admin.token);
    expect((await api(admin.token).post(`/invoices/${inv.body.id}/void`, { reason: 'prueba' }, key())).status).toBe(409);
    // PDF.
    const pdf = await t.http().get(`/api/v1/returns/${r.body.id}/pdf`).set(bearer(ventas.token)).responseType('blob');
    expect(pdf.status).toBe(200);
    expect((pdf.body as Buffer).subarray(0, 5).toString()).toBe('%PDF-');
  });

  it('dos devoluciones simultáneas no superan lo vendido', async () => {
    const c = await customer();
    const p = await product();
    const rid = await remito(c, p);
    const body = { remitoId: rid, items: [{ variantId: p.variants[0]!.id, qty: 3, restock: true }], reason: 'otro', settlement: 'credito_cc' };
    const res = await Promise.all([api(ventas.token).post('/returns', body, key()), api(ventas.token).post('/returns', body, key())]);
    expect(res.map((r) => r.status).sort()).toEqual([201, 409]);
    expect(await t.conn.collection('returns').countDocuments({ remitoId: new Types.ObjectId(rid) })).toBe(1);
  });
});

describe('devolución de un remito sin facturar', () => {
  it('crédito en cuenta corriente; anular revierte stock y crédito', async () => {
    const c = await customer();
    const p = await product();
    const rid = await remito(c, p);
    const src = (await api(ventas.token).get(`/returns/source/${rid}`)).body;
    expect(src.invoice).toBeNull();
    expect(src.settlements).toEqual(['credito_cc', 'cambio', 'efectivo']);
    expect((await api(ventas.token).post('/returns', { remitoId: rid, items: [{ variantId: p.variants[0]!.id, qty: 1, restock: true }], reason: 'otro', settlement: 'nota_credito' }, key())).status).toBe(400);
    const [a0, bal0] = [await stockOf(p, 0), await balance(c)];
    const r = await api(ventas.token).post('/returns', { remitoId: rid, items: [{ variantId: p.variants[0]!.id, qty: 2, restock: true }], reason: 'error_pedido', settlement: 'credito_cc' }, key());
    expect(r.status, JSON.stringify(r.body)).toBe(201);
    expect(await stockOf(p, 0)).toBe(a0 + 2);
    expect(await balance(c)).toBe(bal0 - 24_200);
    const fresh = await loginAs(t, 'ventas');
    expect((await api(fresh.token).post(`/returns/${r.body.id}/void`, { reason: 'error' })).status).toBe(403); // pide contraseña reciente
    await reauth(t, ventas.token);
    const v = await api(ventas.token).post(`/returns/${r.body.id}/void`, { reason: 'Se cargó por error' });
    expect(v.status, JSON.stringify(v.body)).toBe(201);
    expect(v.body.status).toBe('anulada');
    expect(await stockOf(p, 0)).toBe(a0);
    expect(await balance(c)).toBe(bal0);
  });

  it('efectivo: egreso de la caja del día, sin tocar el libro', async () => {
    const c = await customer();
    const p = await product();
    const rid = await remito(c, p, 'efectivo', 100_000);
    const bal0 = await balance(c);
    const day0 = (await api(ventas.token).get('/cash-register')).body.totals.inRegisterCents;
    const r = await api(ventas.token).post('/returns', { remitoId: rid, items: [{ variantId: p.variants[1]!.id, qty: 1, restock: false }], reason: 'vencido', settlement: 'efectivo' }, key());
    expect(r.status, JSON.stringify(r.body)).toBe(201);
    expect(await balance(c)).toBe(bal0);
    expect((await api(ventas.token).get('/cash-register')).body.totals.inRegisterCents).toBe(day0 - 12_100);
  });

  it('cambio: crédito en cuenta corriente y un pedido nuevo con lo que se lleva', async () => {
    const c = await customer();
    const p = await product();
    const rid = await remito(c, p);
    const r = await api(ventas.token).post('/returns', { remitoId: rid, items: [{ variantId: p.variants[0]!.id, qty: 1, restock: true }], reason: 'cambio', settlement: 'cambio', exchangeItems: [{ productId: p.id, variantId: p.variants[1]!.id, qty: 1 }] }, key());
    expect(r.status, JSON.stringify(r.body)).toBe(201);
    expect(r.body.exchangeOrder).toMatchObject({ number: expect.stringMatching(/^P-\d{4}$/) });
    const o = await t.conn.collection('orders').findOne({ _id: new Types.ObjectId(r.body.exchangeOrder.id) });
    expect(o).toMatchObject({ status: 'nuevo', payment: { method: 'cuenta_corriente' } });
    expect(o!.deliveryNote).toContain(r.body.number);
  });

  it('permisos: depósito no hace devoluciones', async () => {
    expect((await api(deposito.token).get('/returns')).status).toBe(403);
  });
});
