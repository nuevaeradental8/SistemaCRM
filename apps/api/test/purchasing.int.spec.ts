import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { Types } from 'mongoose';
import { bearer, createTestApp, loginAs, reauth, type TestApp } from './helpers';

// Etapa 7: reposición y compras, con el proveedor de IA simulado (LLM_PROVIDER=fake). Criterio: una foto de remito de
// proveedor genera una propuesta revisable; al confirmar, sube el stock y se cierra el pedido vinculado.

let t: TestApp;
type U = Awaited<ReturnType<typeof loginAs>>;
let admin: U, deposito: U, ventas: U;
const api = (token: string) => ({
  get: (url: string) => t.http().get(`/api/v1${url}`).set(bearer(token)),
  post: (url: string, body?: object, headers: Record<string, string> = {}) => t.http().post(`/api/v1${url}`).set(bearer(token)).set(headers).send(body),
  put: (url: string, body?: object) => t.http().put(`/api/v1${url}`).set(bearer(token)).send(body),
  patch: (url: string, body?: object) => t.http().patch(`/api/v1${url}`).set(bearer(token)).send(body),
  upload: (url: string, buf: Buffer, name: string) => t.http().post(`/api/v1${url}`).set(bearer(token)).attach('file', buf, name),
});
const PNG = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(64)]);
const key = () => ({ 'Idempotency-Key': `k-${new Types.ObjectId().toHexString()}` });
const fake = async () => (await import('../src/modules/ai/fake')).FakeLlm;

type Prod = { id: string; sku: string; lastCostCents: number | null; variants: { id: string; name: string; stock: number; minStock: number }[] };
const product = async (sku: string) => {
  const r = (await api(admin.token).get(`/products?q=${encodeURIComponent(sku)}`)).body as { items: Prod[] };
  return r.items.find((p) => p.sku === sku)!;
};
const variant = async (sku: string, name: string) => (await product(sku)).variants.find((v) => v.name === name)!;
let d02 = '';

beforeAll(async () => {
  t = await createTestApp();
  admin = await loginAs(t, 'admin');
  deposito = await loginAs(t, 'deposito');
  ventas = await loginAs(t, 'ventas');
  const { seedInventory } = await import('../src/cli/example-data');
  await seedInventory(t.conn);
  d02 = String((await t.conn.collection('distributors').findOne({ name: 'Descartables del Atlántico' }))!._id);
});
afterAll(() => t.close());

async function po(items: { sku: string; variant: string; qty: number }[]) {
  const lines = await Promise.all(items.map(async (i) => ({ productId: (await product(i.sku)).id, variantId: (await variant(i.sku, i.variant)).id, qty: i.qty })));
  const r = await api(deposito.token).post('/purchase-orders', { distributorId: d02, items: lines, sentVia: 'whatsapp' });
  expect(r.status, JSON.stringify(r.body)).toBe(201);
  return r.body as { id: string; number: string; version: number; status: string };
}

describe('reposición', () => {
  it('agrupa lo que está bajo el mínimo por distribuidor, con sugerido y en camino', async () => {
    const r = (await api(ventas.token).get('/replenishment?factor=2')).body;
    expect(r.factor).toBe(2);
    const gua = r.groups.flatMap((g: { items: { sku: string; variantName: string }[] }) => g.items).find((i: { sku: string; variantName: string }) => i.sku === 'GUA-NIT-100' && i.variantName === 'L');
    // Mínimo 20, stock 9, factor 2 → 31.
    expect(gua).toMatchObject({ stock: 9, minStock: 20, inTransit: 0, suggested: 31, below: true });
    expect(r.summary.below).toBeGreaterThan(0);
    const order = await po([{ sku: 'GUA-NIT-100', variant: 'L', qty: 10 }]);
    const after = (await api(ventas.token).get(`/distributors/${d02}/replenishment?factor=2`)).body;
    expect(after.groups).toHaveLength(1);
    expect(after.groups[0].items.find((i: { variantName: string; sku: string }) => i.sku === 'GUA-NIT-100' && i.variantName === 'L')).toMatchObject({ inTransit: 10, suggested: 21 });
    const todo = (await api(ventas.token).get('/replenishment?view=todo')).body;
    expect(todo.groups.flatMap((g: { items: unknown[] }) => g.items).length).toBeGreaterThan(r.groups.flatMap((g: { items: unknown[] }) => g.items).length);
    await api(deposito.token).post(`/purchase-orders/${order.id}/cancel`, { reason: 'Se pidió de más', version: order.version });
  });

  it('pedido a distribuidor: número correlativo, PDF, cancelar y permisos', async () => {
    const o = await po([{ sku: 'BAR-TRI-50', variant: 'Blanco', qty: 30 }]);
    expect(o.number).toMatch(/^OC-\d{4}$/);
    expect(o.status).toBe('pedido');
    const pdf = await t.http().get(`/api/v1/purchase-orders/${o.id}/pdf`).set(bearer(deposito.token)).responseType('blob');
    expect(pdf.status).toBe(200);
    expect((pdf.body as Buffer).toString('latin1')).toContain(`PEDIDO A DISTRIBUIDOR ${o.number}`);
    expect((await api(ventas.token).post('/purchase-orders', { distributorId: d02, items: [], sentVia: 'copiado' })).status).toBe(403);
    const c = await api(deposito.token).post(`/purchase-orders/${o.id}/cancel`, { reason: 'Error', version: o.version });
    expect(c.body.status).toBe('cancelado');
    expect((await api(deposito.token).post(`/purchase-orders/${o.id}/cancel`, { reason: 'Error', version: c.body.version })).status).toBe(409);
  });

  it('recibir parte y después el resto desde el pedido', async () => {
    const o = await po([{ sku: 'BAR-TRI-50', variant: 'Blanco', qty: 30 }]);
    const before = (await variant('BAR-TRI-50', 'Blanco')).stock;
    const v = await variant('BAR-TRI-50', 'Blanco');
    const p1 = await api(deposito.token).post(`/purchase-orders/${o.id}/receive`, { items: [{ variantId: v.id, qty: 12 }], version: o.version }, key());
    expect(p1.status, JSON.stringify(p1.body)).toBe(201);
    expect(p1.body).toMatchObject({ number: expect.stringMatching(/^IN-\d{4}$/), purchaseOrder: expect.objectContaining({ status: 'recibido_parcial' }), units: 12 });
    const cur = (await api(deposito.token).get(`/purchase-orders/${o.id}`)).body;
    const p2 = await api(deposito.token).post(`/purchase-orders/${o.id}/receive`, { version: cur.version }, key());
    expect(p2.body.purchaseOrder.status).toBe('recibido');
    expect((await variant('BAR-TRI-50', 'Blanco')).stock).toBe(before + 30);
    const mov = await t.conn.collection('stockMovements').find({ variantId: new Types.ObjectId(v.id), reason: 'po_received' }).toArray();
    expect(mov.map((m) => m.qty)).toEqual([12, 18]);
  });
});

describe('ingreso de mercadería con lectura del comprobante', () => {
  it('foto del remito → propuesta revisable; al confirmar sube el stock y cierra el pedido vinculado', async () => {
    const o = await po([
      { sku: 'GUA-NIT-100', variant: 'M', qty: 10 },
      { sku: 'BAR-TRI-50', variant: 'Celeste', qty: 5 },
    ]);
    const [gm, bc] = [await variant('GUA-NIT-100', 'M'), await variant('BAR-TRI-50', 'Celeste')];
    const r = await api(deposito.token).upload('/goods-receipts/extract', PNG, 'remito.png');
    expect(r.status, JSON.stringify(r.body)).toBe(201);
    const p = r.body;
    expect(p).toMatchObject({ distributorId: d02, docType: 'Remito', docNumber: expect.stringMatching(/^0002-/), suggestedPurchaseOrderId: o.id, fileId: expect.any(String), duplicateOf: null });
    expect(p.docDate).toMatch(/^\d{4}-\d{2}-\d{2}$/);
    // SKU + variante por texto ("talle M"); barbijo por texto ("celeste"); el cubrecalzado no está en el catálogo.
    expect(p.lines.map((l: { variantId: string | null; match: string | null }) => [l.variantId, l.match])).toEqual([
      [gm.id, 'sku'],
      [bc.id, 'texto'],
      [null, null],
    ]);
    expect(p.lines[0]).toMatchObject({ qty: 10, unitCostCents: 620_000 });

    // Sin asignar no se puede confirmar.
    const draft = { distributorId: p.distributorId, docType: p.docType, docNumber: p.docNumber, docDate: p.docDate, purchaseOrderId: o.id, fileId: p.fileId, extractedBy: 'ia' };
    const bad = await api(deposito.token).post('/goods-receipts', { ...draft, lines: p.lines.map((l: Record<string, unknown>) => ({ supplierCode: l.supplierCode, description: l.description, productId: l.productId, variantId: l.variantId, qty: l.qty, unitCostCents: l.unitCostCents })) }, key());
    expect(bad.status).toBe(400);

    // La persona asigna el renglón que faltaba (otra variante del guante) y confirma.
    const xs = await variant('GUA-NIT-100', 'XS');
    const gua = await product('GUA-NIT-100');
    const lines = p.lines.map((l: Record<string, unknown>, i: number) => ({ supplierCode: l.supplierCode, description: l.description, productId: i === 2 ? gua.id : l.productId, variantId: i === 2 ? xs.id : l.variantId, qty: l.qty, unitCostCents: l.unitCostCents }));
    const before = { gm: gm.stock, bc: bc.stock, xs: xs.stock };
    const k = key();
    const [c1, c2] = await Promise.all([api(deposito.token).post('/goods-receipts', { ...draft, lines }, k), api(deposito.token).post('/goods-receipts', { ...draft, lines }, k)]);
    expect([c1.status, c2.status]).toEqual([201, 201]);
    expect(c1.body.id).toBe(c2.body.id);
    expect(c1.body).toMatchObject({ extractedBy: 'ia', units: 17, purchaseOrder: { id: o.id, number: o.number, status: 'recibido' }, fileUrl: expect.stringContaining('/api/v1/files/') });
    expect([(await variant('GUA-NIT-100', 'M')).stock, (await variant('BAR-TRI-50', 'Celeste')).stock, (await variant('GUA-NIT-100', 'XS')).stock]).toEqual([before.gm + 10, before.bc + 5, before.xs + 2]);
    expect((await product('GUA-NIT-100')).lastCostCents).toBe(150_000); // último renglón con costo de ese producto
    expect(await t.conn.collection('stockMovements').countDocuments({ refId: c1.body.id, reason: 'purchase_receipt' })).toBe(3);
    expect((await api(deposito.token).get(`/purchase-orders/${o.id}`)).body).toMatchObject({ status: 'recibido', pending: 0, receipts: [expect.objectContaining({ id: c1.body.id })] });

    // El mismo comprobante otra vez: aviso de duplicado (y se puede forzar).
    const dup = await api(deposito.token).post('/goods-receipts', { ...draft, purchaseOrderId: null, lines }, key());
    expect(dup.status).toBe(409);
    expect(dup.body.code).toBe('DUPLICATE');
    expect((await api(deposito.token).post('/goods-receipts', { ...draft, purchaseOrderId: null, lines, force: true }, key())).status).toBe(201);

    // La próxima lectura reconoce los códigos del proveedor.
    const again = (await api(deposito.token).upload('/goods-receipts/extract', PNG, 'remito2.png')).body;
    expect(again.lines.map((l: { match: string | null }) => l.match)).toEqual(['codigo', 'codigo', 'codigo']);
    expect(again.lines[2].variantId).toBe(xs.id);
    // Uso registrado.
    expect(await t.conn.collection('aiUsage').countDocuments({ kind: 'vision.goods_receipt', ok: true })).toBeGreaterThanOrEqual(2);
  });

  it('lectura con proveedor desconocido y respuesta mínima; PDF aceptado; tipos de archivo y permisos', async () => {
    const F = await fake();
    F.next = { supplierName: 'Proveedor nuevo SA', cuit: null, docType: null, docNumber: null, docDate: null, items: [{ code: null, description: 'Algo raro', qty: 1.6, unitCost: null }] };
    const pdf = Buffer.concat([Buffer.from('%PDF-1.4\n'), Buffer.alloc(32)]);
    const r = await api(admin.token).upload('/goods-receipts/extract', pdf, 'factura.pdf');
    expect(r.status, JSON.stringify(r.body)).toBe(201);
    expect(r.body).toMatchObject({ distributorId: null, docType: 'Remito', docNumber: '', docDate: '', suggestedPurchaseOrderId: null });
    expect(r.body.lines[0]).toMatchObject({ qty: 2, unitCostCents: null, productId: null });
    expect((await api(admin.token).upload('/goods-receipts/extract', Buffer.from('hola'), 'x.txt')).status).toBe(400);
    expect((await api(ventas.token).upload('/goods-receipts/extract', PNG, 'r.png')).status).toBe(403);
  });
});

describe('Configuración → Inteligencia artificial', () => {
  it('la clave va cifrada, nunca vuelve y se reemplaza con contraseña reciente', async () => {
    const s0 = (await api(admin.token).get('/settings/ai/status')).body;
    expect(s0).toMatchObject({ models: { vision: { provider: 'anthropic', model: 'claude-opus-5-5' } }, simulated: true, keys: { anthropic: { hasKey: false }, openai: { hasKey: false }, gemini: { hasKey: false } } });
    const key = { provider: 'openai', apiKey: 'sk-proj-prueba-0000000000000000wxyz' };
    expect((await api(admin.token).put('/settings/ai/api-key', key)).status).toBe(403);
    await reauth(t, admin.token);
    const s1 = await api(admin.token).put('/settings/ai/api-key', key);
    expect(s1.status).toBe(200);
    expect(s1.body.keys.openai).toMatchObject({ hasKey: true, last4: 'wxyz', setBy: expect.any(String) });
    expect(JSON.stringify(s1.body)).not.toContain('sk-proj-prueba');
    const raw = await t.conn.collection('settings').findOne({ _id: 'main' as never });
    expect(JSON.stringify(raw)).not.toContain('sk-proj-prueba');
    expect(JSON.stringify((await api(admin.token).get('/settings')).body)).not.toContain('keyEnc');
    expect((await api(admin.token).post('/settings/ai/test', { use: 'vision' })).body).toMatchObject({ ok: true, model: 'simulado' });
    // Cambiar de proveedor y modelo, sin reiniciar.
    const { models, monthlyBudgetUsd, alertAtPct, prices } = s0;
    const p = await api(admin.token).patch('/settings/ai', { models: { ...models, vision: { ...models.vision, provider: 'openai', model: 'gpt-5', effort: null } }, monthlyBudgetUsd, alertAtPct, prices });
    expect(p.status, JSON.stringify(p.body)).toBe(200);
    expect((await api(admin.token).get('/settings/ai/status')).body.models.vision).toMatchObject({ provider: 'openai', model: 'gpt-5' });
    expect((await api(deposito.token).get('/settings/ai/status')).status).toBe(403);
  });
});

describe('datos de ejemplo', () => {
  it('el seed carga un pedido pendiente y otro recibido con su ingreso; el stock cuadra con los movimientos', async () => {
    const { seedPurchasing } = await import('../src/cli/example-data');
    expect((await seedPurchasing(t.conn)).created).toBe(true);
    expect((await seedPurchasing(t.conn)).created).toBe(false);
    const pos = await t.conn.collection('purchaseOrders').find({ example: true }).toArray();
    expect(pos.map((p) => p.status).sort()).toEqual(['pedido', 'recibido']);
    expect(await t.conn.collection('goodsReceipts').countDocuments({ example: true })).toBe(1);
    const movs = await t.conn.collection('stockMovements').aggregate([{ $group: { _id: '$variantId', sum: { $sum: '$qty' } } }]).toArray();
    const sums = new Map(movs.map((m) => [String(m._id), m.sum]));
    for (const p of await t.conn.collection('products').find({ example: true }).toArray()) for (const v of p.variants) expect(v.stock, `${p.sku} ${v.name}`).toBe(sums.get(String(v._id)) ?? 0);
  });
});
