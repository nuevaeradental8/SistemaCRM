import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { Types } from 'mongoose';
import { startArcaSim, selfSignedCert, type ArcaSim } from './arca-sim';
import { bearer, createTestApp, loginAs, reauth, type TestApp } from './helpers';

// Etapa 6: facturación ARCA y Círculo, contra el simulador de WSAA/WSFEv1 (test/arca-sim.ts). Criterios:
// facturar 3 remitos de un cliente produce una sola factura autorizada; un reintento tras timeout no duplica el
// comprobante; el archivo del Círculo lista las cuotas del período.

let t: TestApp;
let sim: ArcaSim;
type U = Awaited<ReturnType<typeof loginAs>>;
let admin: U, ventas: U;
const api = (token: string) => ({
  get: (url: string) => t.http().get(`/api/v1${url}`).set(bearer(token)),
  pdf: (url: string) => t.http().get(`/api/v1${url}`).set(bearer(token)).responseType('blob'),
  post: (url: string, body?: object, headers: Record<string, string> = {}) => t.http().post(`/api/v1${url}`).set(bearer(token)).set(headers).send(body),
  put: (url: string, body?: object) => t.http().put(`/api/v1${url}`).set(bearer(token)).send(body),
  patch: (url: string, body?: object) => t.http().patch(`/api/v1${url}`).set(bearer(token)).send(body),
});
const ARCA = { mode: 'webservice', env: 'homologacion', cuit: '20123456786', pointOfSale: 3, manualPointOfSale: 4, cfIdentificationThresholdCents: null };
const service = async () => t.app.get((await import('../src/modules/invoicing/invoices')).InvoicesService);

beforeAll(async () => {
  sim = await startArcaSim(0, 2_000);
  process.env.ARCA_WSAA_URL = sim.url;
  process.env.ARCA_WSFE_URL = sim.url;
  t = await createTestApp();
  admin = await loginAs(t, 'admin');
  ventas = await loginAs(t, 'ventas');
  await reauth(t, admin.token);
  expect((await api(admin.token).patch('/settings/arca', ARCA)).status).toBe(200);
  const cert = selfSignedCert();
  const r = await api(admin.token).put('/settings/arca/certificate', cert);
  expect(r.status, JSON.stringify(r.body)).toBe(200);
});
afterAll(async () => {
  await t.close();
  await sim.close();
});

let seq = 0;
async function customer(extra: Record<string, unknown> = {}) {
  const r = await api(admin.token).post('/customers', { name: `Cliente F ${++seq}`, ivaCondition: 'Responsable Inscripto', cuit: '30712345671', preferredPayment: 'cuenta_corriente', email: `f${seq}@ejemplo.test`, ...extra });
  expect(r.status, JSON.stringify(r.body)).toBe(201);
  await reauth(t, admin.token);
  await api(admin.token).patch(`/customers/${r.body.id}/credit-limit`, { creditLimitCents: 100_000_000 });
  return r.body as { id: string };
}
async function product(priceCents = 10_000) {
  const r = await api(admin.token).post('/products', { sku: `FAC-${++seq}`, name: `Insumo ${seq}`, brand: 'Marca', category: 'descartables', priceCents, variants: [{ name: 'U', minStock: 0, stock: 500 }] });
  expect(r.status).toBe(201);
  return r.body as { id: string; variants: { id: string }[] };
}
/** Un remito por venta de mostrador a cuenta corriente. */
async function remito(c: string, p: { id: string; variants: { id: string }[] }, qty = 1) {
  const r = await api(ventas.token).post('/pos/checkout', { customerId: c, items: [{ productId: p.id, variantId: p.variants[0]!.id, qty }], discountPct: 0, posMethod: 'cuenta_corriente', buyerName: '', buyerDocument: '', cashReceivedCents: null });
  expect(r.status, JSON.stringify(r.body)).toBe(201);
  return r.body.remitoId as string;
}
async function waitStatus(id: string, not = 'pendiente', ms = 10_000) {
  const end = Date.now() + ms;
  for (;;) {
    const r = (await api(admin.token).get(`/invoices/${id}`)).body;
    if (r.arca.status !== not) return r;
    if (Date.now() > end) throw new Error(`La factura sigue en ${not}`);
    await new Promise((res) => setTimeout(res, 100));
  }
}
const invoice = (token: string, body: object) => api(token).post('/invoices/from-remitos', body, { 'Idempotency-Key': `k-${new Types.ObjectId().toHexString()}` });
const ledgerOf = async (customerId: string) => t.conn.collection('ledgerEntries').find({ customerId: new Types.ObjectId(customerId) }).sort({ at: 1, _id: 1 }).toArray();

describe('factura desde remitos', () => {
  it('3 remitos de un cliente → una sola factura autorizada; los remitos no se facturan dos veces', async () => {
    const c = await customer();
    const p = await product();
    const ids = [await remito(c.id, p), await remito(c.id, p, 2), await remito(c.id, p, 3)];
    const before = sim.authorized.size;
    const r = await invoice(ventas.token, { customerId: c.id, remitoIds: ids, letter: 'A', discountPct: 0, payment: { method: 'cuenta_corriente' } });
    expect(r.status, JSON.stringify(r.body)).toBe(201);
    expect(r.body).toMatchObject({ type: 'factura', letter: 'A', cbteTipo: 1, pointOfSale: 3, remitoNumbers: expect.arrayContaining([expect.stringMatching(/^0003-/)]) });
    const inv = await waitStatus(r.body.id);
    expect(inv.arca).toMatchObject({ status: 'autorizado', source: 'webservice', cae: expect.stringMatching(/^\d{14}$/) });
    expect(inv.number).toBeGreaterThan(0);
    expect(inv.formatted).toMatch(/^0003-\d{8}$/);
    expect(inv.totals.totalCents).toBe(72_600); // 6 u. × $100 + IVA 21%
    expect(inv.receptor).toEqual({ docTipo: 80, docNro: '30712345671', condIvaId: 1 });
    expect(sim.authorized.size).toBe(before + 1);
    expect(await t.conn.collection('remitos').countDocuments({ _id: { $in: ids.map((x) => new Types.ObjectId(x)) }, invoiceId: new Types.ObjectId(r.body.id) })).toBe(3);
    // La venta ya la asentó cada remito: la factura sin descuento no agrega asientos.
    expect((await ledgerOf(c.id)).map((e) => e.type)).toEqual(['venta', 'venta', 'venta']);
    const again = await invoice(ventas.token, { customerId: c.id, remitoIds: [ids[0]], letter: 'A', discountPct: 0, payment: { method: 'cuenta_corriente' } });
    expect(again.status).toBe(409);
    expect(again.body.code).toBe('ALREADY_INVOICED');
    // PDF con CAE y QR.
    const pdf = await api(ventas.token).pdf(`/invoices/${r.body.id}/pdf`);
    expect(pdf.status).toBe(200);
    expect((pdf.body as Buffer).toString('latin1')).toContain(`FACTURA ${inv.formatted}`);
    expect((pdf.body as Buffer).toString('latin1')).toContain('/Subtype /Image');
    expect((await api(ventas.token).get(`/customers/${c.id}/pending-remitos`)).body).toEqual([]);
  });

  it('un reintento tras timeout no duplica el comprobante (consulta antes de reintentar)', async () => {
    const c = await customer();
    const p = await product();
    const id = await remito(c.id, p);
    const before = sim.authorized.size;
    sim.failNext('timeout');
    const r = await invoice(ventas.token, { customerId: c.id, remitoIds: [id], letter: 'A', discountPct: 0, payment: { method: 'cuenta_corriente' } });
    // Primer intento: ARCA lo autorizó pero no respondió a tiempo → sigue pendiente, con el número pedido guardado.
    const end = Date.now() + 8_000;
    let cur = (await api(admin.token).get(`/invoices/${r.body.id}`)).body;
    while (!(cur.arca.attempts >= 1 && cur.arca.observations.length) && Date.now() < end) {
      await new Promise((res) => setTimeout(res, 100));
      cur = (await api(admin.token).get(`/invoices/${r.body.id}`)).body;
    }
    expect(cur.arca).toMatchObject({ status: 'pendiente', attempts: 1, attemptNumber: expect.any(Number) });
    expect(sim.authorized.size).toBe(before + 1);
    // El reintento consulta FECompConsultar y adopta el CAE: no pide otro número.
    await (await service()).processCae(r.body.id);
    const inv = (await api(admin.token).get(`/invoices/${r.body.id}`)).body;
    expect(inv.arca.status).toBe('autorizado');
    expect(inv.number).toBe(cur.arca.attemptNumber);
    expect(sim.authorized.size).toBe(before + 1);
    expect(sim.calls).toContain('FECompConsultar');
    expect(await t.conn.collection('invoices').countDocuments({ pointOfSale: 3, cbteTipo: 1, number: inv.number })).toBe(1);
  });

  it('dos facturas a la vez reciben números correlativos', async () => {
    const c = await customer();
    const p = await product();
    const [a, b] = [await remito(c.id, p), await remito(c.id, p)];
    const rs = await Promise.all([a, b].map((x) => invoice(ventas.token, { customerId: c.id, remitoIds: [x], letter: 'A', discountPct: 0, payment: { method: 'cuenta_corriente' } })));
    const nums = (await Promise.all(rs.map((r) => waitStatus(r.body.id)))).map((i) => i.number as number).sort((x, y) => x - y);
    expect(nums[1]).toBe(nums[0]! + 1);
  });

  it('rechazo con observaciones, reintento y autorización', async () => {
    const c = await customer({ ivaCondition: 'Monotributo', cuit: '20301128747' });
    const p = await product();
    const id = await remito(c.id, p);
    sim.failNext('reject');
    const r = await invoice(ventas.token, { customerId: c.id, remitoIds: [id], letter: 'B', discountPct: 0, payment: { method: 'cuenta_corriente' } });
    const rej = await waitStatus(r.body.id);
    expect(rej.arca.status, JSON.stringify(rej.arca)).toBe('rechazado');
    expect(rej.arca.observations[0]).toContain('10015');
    const retry = await api(ventas.token).post(`/invoices/${r.body.id}/retry-cae`);
    expect(retry.status).toBe(201);
    const ok = await waitStatus(r.body.id);
    expect(ok).toMatchObject({ letter: 'B', cbteTipo: 6, arca: expect.objectContaining({ status: 'autorizado' }) });
  });

  it('valida cliente, letra y Círculo', async () => {
    const c = await customer({ ivaCondition: 'Monotributo', cuit: '20301128747' });
    const other = await customer();
    const p = await product();
    const [a, b] = [await remito(c.id, p), await remito(other.id, p)];
    expect((await invoice(ventas.token, { customerId: c.id, remitoIds: [a, b], letter: 'B', discountPct: 0, payment: { method: 'cuenta_corriente' } })).status).toBe(400);
    expect((await invoice(ventas.token, { customerId: c.id, remitoIds: [a], letter: 'B', discountPct: 0, payment: { method: 'circulo', installments: 3 } })).status).toBe(400);
    const cf = String((await t.conn.collection('customers').findOne({ code: 'CF' }))!._id);
    const s = await api(ventas.token).post('/pos/checkout', { customerId: cf, items: [{ productId: p.id, variantId: p.variants[0]!.id, qty: 1 }], discountPct: 0, posMethod: 'efectivo', buyerName: '', buyerDocument: '', cashReceivedCents: null, docChoice: 'remito_factura_a' });
    expect(s.status).toBe(400);
  });
});

describe('Círculo y descuento', () => {
  it('descuento y cuotas con recargo: asientos al autorizar, cuotas por período y archivo de liquidación', async () => {
    const c = await customer({ ivaCondition: 'Monotributo', cuit: '20301128747', circulo: { member: true, license: 'MP 4512' } });
    const p = await product(100_000);
    const ids = [await remito(c.id, p), await remito(c.id, p)];
    const r = await invoice(ventas.token, { customerId: c.id, remitoIds: ids, letter: 'B', discountPct: 10, payment: { method: 'circulo', installments: 3 } });
    expect(r.status, JSON.stringify(r.body)).toBe(201);
    const inv = await waitStatus(r.body.id);
    expect(inv.arca.status).toBe('autorizado');
    // Neto 2.000 con 10% = 1.800; recargo 6% = 108 (gravado 21%).
    expect(inv.lines.at(-1)).toMatchObject({ kind: 'surcharge', netCents: 10_800 });
    expect(inv.totals).toMatchObject({ netCents: 190_800, vatCents: 40_068, totalCents: 230_868 });
    expect(inv.payment).toMatchObject({ method: 'circulo', installments: 3, installmentCents: 76_956, surchargeBps: 600 });
    const led = (await ledgerOf(c.id)).map((e) => [e.type, e.debitCents, e.creditCents]);
    expect(led).toEqual([
      ['venta', 121_000, 0],
      ['venta', 121_000, 0],
      ['descuento', 0, 24_200],
      ['nota_debito', 13_068, 0],
    ]);
    expect(inv.installments.map((x: { n: number; amountCents: number }) => [x.n, x.amountCents])).toEqual([
      [1, 76_956],
      [2, 76_956],
      [3, 76_956],
    ]);
    const period = inv.installments[0].period as string;
    const st = (await api(ventas.token).get(`/circulo/settlement?period=${period}`)).body;
    expect(st.items).toEqual(expect.arrayContaining([expect.objectContaining({ license: 'MP 4512', n: 1, of: 3, amountCents: 76_956 })]));
    const file = await api(ventas.token).get(`/circulo/settlement/file?period=${period}`);
    expect(file.status).toBe(200);
    // Formato de la muestra del Círculo: 59 caracteres por línea, CRLF, sin cabecera ni total.
    expect(file.text.endsWith('\r\n')).toBe(true);
    const lines = file.text.split('\r\n').filter(Boolean);
    expect(lines.every((l) => l.length === 59)).toBe(true);
    const today = new Intl.DateTimeFormat('es-AR', { timeZone: 'America/Argentina/Buenos_Aires', day: '2-digit', month: '2-digit', year: 'numeric' }).format(new Date());
    const mine = lines.find((l) => l.startsWith('04512'))!;
    expect([mine.slice(0, 5), mine.slice(15, 34), mine.slice(34, 38), mine.slice(38, 48), mine.slice(48)]).toEqual(['04512', `FAC  B0003 ${String(inv.number).padStart(8, '0')}`, '    ', today, '     769.56']);
    expect(mine.slice(5, 15)).toMatch(/^\d{2}\/\d{2}\/\d{4}$/);
    expect((await api(ventas.token).get('/circulo/settlement?period=2026-13')).status).toBe(400);
  });
});

describe('modo manual, factura manual y anulación', () => {
  it('modo manual: queda pendiente de cargar y se autoriza con número, CAE y vencimiento', async () => {
    const c = await customer();
    const p = await product();
    const id = await remito(c.id, p);
    const r = await invoice(ventas.token, { customerId: c.id, remitoIds: [id], letter: 'A', discountPct: 0, payment: { method: 'cuenta_corriente' }, manual: true });
    expect(r.body).toMatchObject({ pointOfSale: 4, arca: expect.objectContaining({ status: 'pendiente_manual', source: 'manual' }) });
    const base = `/invoices/${r.body.id}/manual-authorization`;
    expect((await api(ventas.token).post(base, { number: 1, cae: '123', caeExpiry: '2026-12-31', totalCents: 12_100 })).status).toBe(400);
    const wrong = await api(ventas.token).post(base, { number: 1, cae: '76123456789012', caeExpiry: '2026-12-31', totalCents: 99 });
    expect(wrong.status).toBe(409);
    expect(wrong.body.details.warnings[0]).toContain('total');
    const ok = await api(ventas.token).post(base, { number: 1, cae: '76123456789012', caeExpiry: '2026-12-31', totalCents: 12_100 });
    expect(ok.status, JSON.stringify(ok.body)).toBe(201);
    expect(ok.body).toMatchObject({ formatted: '0004-00000001', arca: expect.objectContaining({ status: 'autorizado', source: 'manual', cae: '76123456789012' }) });
    // Otra con número no correlativo: avisa; con force se guarda.
    const id2 = await remito(c.id, p);
    const r2 = await invoice(ventas.token, { customerId: c.id, remitoIds: [id2], letter: 'A', discountPct: 0, payment: { method: 'cuenta_corriente' }, manual: true });
    const skip = await api(ventas.token).post(`/invoices/${r2.body.id}/manual-authorization`, { number: 5, cae: '76123456789013', caeExpiry: '2026-12-31', totalCents: 12_100 });
    expect(skip.status).toBe(409);
    expect(skip.body.message).toContain('correlativo');
    expect((await api(ventas.token).post(`/invoices/${r2.body.id}/manual-authorization`, { number: 1, cae: '76123456789013', caeExpiry: '2026-12-31', totalCents: 12_100, force: true })).status).toBe(409);
    expect((await api(ventas.token).post(`/invoices/${r2.body.id}/manual-authorization`, { number: 5, cae: '76123456789013', caeExpiry: '2026-12-31', totalCents: 12_100, force: true })).status).toBe(201);
  });

  it('factura manual: débito y charge al autorizar; anularla emite la nota de crédito y revierte', async () => {
    const c = await customer();
    const r = await api(ventas.token).post('/invoices/manual', { customerId: c.id, letter: 'A', lines: [{ description: 'Servicio técnico de autoclave', qty: 1, unitPriceCents: 50_000, vatRate: 2100 }], payment: { method: 'cuenta_corriente' } }, { 'Idempotency-Key': `k-${new Types.ObjectId().toHexString()}` });
    expect(r.status, JSON.stringify(r.body)).toBe(201);
    const inv = await waitStatus(r.body.id);
    expect(inv).toMatchObject({ manual: true, arca: expect.objectContaining({ status: 'autorizado' }), totals: expect.objectContaining({ totalCents: 60_500 }) });
    expect((await ledgerOf(c.id)).map((e) => [e.type, e.debitCents])).toEqual([['factura_manual', 60_500]]);
    expect(await t.conn.collection('charges').countDocuments({ customerId: new Types.ObjectId(c.id), kind: 'factura_manual' })).toBe(1);

    expect((await api(ventas.token).post(`/invoices/${r.body.id}/void`, { reason: 'Error de carga' })).status).toBe(403);
    await reauth(t, admin.token);
    const v = await api(admin.token).post(`/invoices/${r.body.id}/void`, { reason: 'Error de carga' }, { 'Idempotency-Key': `k-${new Types.ObjectId().toHexString()}` });
    expect(v.status, JSON.stringify(v.body)).toBe(201);
    expect(v.body).toMatchObject({ type: 'nota_credito', letter: 'A', cbteTipo: 3, associated: expect.objectContaining({ id: r.body.id }) });
    const nc = await waitStatus(v.body.id);
    expect(nc.arca.status).toBe('autorizado');
    expect((await api(admin.token).get(`/invoices/${r.body.id}`)).body.voided).toBe(true);
    expect((await api(admin.token).get(`/customers/${c.id}`)).body.balanceCents).toBe(0);
    expect((await api(admin.token).post(`/invoices/${r.body.id}/void`, { reason: 'Otra vez' })).status).toBe(409);
  });

  it('anular una factura de remitos libera los remitos para volver a facturarlos', async () => {
    const c = await customer();
    const p = await product();
    const id = await remito(c.id, p);
    const r = await invoice(ventas.token, { customerId: c.id, remitoIds: [id], letter: 'A', discountPct: 5, payment: { method: 'cuenta_corriente' } });
    await waitStatus(r.body.id);
    await reauth(t, admin.token);
    const v = await api(admin.token).post(`/invoices/${r.body.id}/void`, { reason: 'Factura con descuento equivocado' });
    await waitStatus(v.body.id);
    expect((await api(ventas.token).get(`/customers/${c.id}/pending-remitos`)).body.map((x: { id: string }) => x.id)).toEqual([id]);
    // El descuento se revirtió: queda solo la venta del remito.
    expect((await api(admin.token).get(`/customers/${c.id}`)).body.balanceCents).toBe(12_100);
  });

  it('mostrador: remito + factura B a consumidor final', async () => {
    const p = await product();
    const cf = String((await t.conn.collection('customers').findOne({ code: 'CF' }))!._id);
    const s = await api(ventas.token).post('/pos/checkout', { customerId: cf, items: [{ productId: p.id, variantId: p.variants[0]!.id, qty: 1 }], discountPct: 0, posMethod: 'efectivo', buyerName: '', buyerDocument: '', cashReceivedCents: null, docChoice: 'remito_factura_b' });
    expect(s.status, JSON.stringify(s.body)).toBe(201);
    expect(s.body.invoiceId).toBeTruthy();
    const inv = await waitStatus(s.body.invoiceId);
    expect(inv).toMatchObject({ letter: 'B', cbteTipo: 6, receptor: { docTipo: 99, docNro: '0', condIvaId: 5 }, payment: expect.objectContaining({ method: 'cobrado' }), arca: expect.objectContaining({ status: 'autorizado' }) });
    expect((await api(ventas.token).get(`/remitos/${s.body.remitoId}`)).body.state).toBe('facturado');
  });
});

describe('Configuración → ARCA', () => {
  it('la clave va cifrada y nunca vuelve; prueba de conexión, últimos números y CSR', async () => {
    const raw = await t.conn.collection('settings').findOne({ _id: 'main' as never });
    expect(JSON.stringify(raw!.arcaCert)).not.toContain('PRIVATE KEY');
    expect(raw!.arcaCert.keyEnc).toMatchObject({ keyId: 'k1' });
    const view = (await api(admin.token).get('/settings')).body;
    expect(JSON.stringify(view)).not.toContain('keyEnc');
    expect((await api(admin.token).get('/settings/arca/status')).body).toMatchObject({ hasCertificate: true, daysLeft: expect.any(Number) });
    expect((await api(admin.token).post('/settings/arca/test')).body).toMatchObject({ ok: true, dummy: { appServer: 'OK' } });
    const last = (await api(admin.token).get('/settings/arca/last-numbers')).body;
    expect(last.items).toHaveLength(4);
    await reauth(t, admin.token);
    const csr = await api(admin.token).post('/settings/arca/csr', { organization: 'Nueva Era Dental', commonName: 'ned-crm' });
    expect(csr.status).toBe(201);
    expect(csr.body.csrPem).toContain('BEGIN CERTIFICATE REQUEST');
    // Un certificado que no corresponde a la clave generada → 400.
    expect((await api(admin.token).put('/settings/arca/certificate', { certPem: selfSignedCert().certPem })).status).toBe(400);
    expect((await api(ventas.token).put('/settings/arca/certificate', selfSignedCert())).status).toBe(403);
    expect((await api(ventas.token).post('/settings/arca/test')).status).toBe(403);
  });

  it('el punto de venta manual tiene que ser distinto del de webservice', async () => {
    await reauth(t, admin.token);
    expect((await api(admin.token).patch('/settings/arca', { ...ARCA, manualPointOfSale: 3 })).status).toBe(400);
  });
});

describe('archivo del Círculo (formato de la muestra)', () => {
  it('reproduce el ancho fijo de la muestra y corre la fecha un mes por cuota', async () => {
    const { CIRCULO_FORMATS, addMonthsClamped } = await import('../src/modules/invoicing/invoices');
    const out = CIRCULO_FORMATS.v1(
      [
        { license: 'MP 91112', letter: 'B', pointOfSale: 1, number: 35919, date: '2026-11-03', amountCents: 9_216_634 },
        { license: '91112', letter: 'A', pointOfSale: 1, number: 1601, date: '2026-11-10', amountCents: 2_798_488 },
      ],
      '2026-11-30',
    );
    // Mismas líneas que la muestra del Círculo (A primero, después B por fecha).
    expect(out).toBe('9111210/11/2026FAC  A0001 00001601    30/11/2026   27984.88\r\n9111203/11/2026FAC  B0001 00035919    30/11/2026   92166.34\r\n');
    expect(CIRCULO_FORMATS.v1([{ license: 'MP 4512', letter: 'B', pointOfSale: 3, number: 7, date: '2026-01-31', amountCents: 500 }], '2026-02-28')).toBe('0451231/01/2026FAC  B0003 00000007    28/02/2026       5.00\r\n');
    expect(addMonthsClamped('2026-01-31', 1)).toBe('2026-02-28');
    expect(addMonthsClamped('2026-11-15', 2)).toBe('2027-01-15');
    expect(() => CIRCULO_FORMATS.v1([{ license: 'MP 123456', letter: 'B', pointOfSale: 1, number: 1, date: '2026-01-01', amountCents: 1 }], '2026-01-31')).toThrow(/matrícula/);
  });
});
