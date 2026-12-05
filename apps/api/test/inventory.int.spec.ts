import { ean13 } from '@ned/shared';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { bearer, createTestApp, loginAs, reauth, type TestApp } from './helpers';

let t: TestApp;
let admin: Awaited<ReturnType<typeof loginAs>>;
let deposito: Awaited<ReturnType<typeof loginAs>>;
let ventas: Awaited<ReturnType<typeof loginAs>>;
const api = (token: string) => ({
  get: (url: string) => t.http().get(`/api/v1${url}`).set(bearer(token)),
  post: (url: string, body?: object) => t.http().post(`/api/v1${url}`).set(bearer(token)).send(body),
  patch: (url: string, body?: object) => t.http().patch(`/api/v1${url}`).set(bearer(token)).send(body),
});
const audit = () => t.conn.useDb(`${t.conn.name}_audit`).collection('auditLog');

beforeAll(async () => {
  t = await createTestApp();
  admin = await loginAs(t, 'admin');
  deposito = await loginAs(t, 'deposito');
  ventas = await loginAs(t, 'ventas');
});
afterAll(() => t.close());

let seq = 0;
async function distributor(name = `Distribuidor ${++seq}`) {
  const r = await api(admin.token).post('/distributors', { name });
  expect(r.status, JSON.stringify(r.body)).toBe(201);
  return r.body.id as string;
}
async function product(overrides: Record<string, unknown> = {}) {
  const n = ++seq;
  const r = await api(admin.token).post('/products', {
    sku: `TST-${n}`,
    name: `Producto ${n}`,
    brand: 'Marca',
    category: 'descartables',
    priceCents: 100_000,
    variants: [
      { name: 'S', minStock: 5, stock: 10 },
      { name: 'M', minStock: 5, stock: 3 },
    ],
    ...overrides,
  });
  expect(r.status, JSON.stringify(r.body)).toBe(201);
  return r.body as { id: string; version: number; priceCents: number; variants: { id: string; name: string; stock: number }[] };
}

describe('productos', () => {
  it('alta con variantes: el stock inicial queda con movimiento', async () => {
    const p = await product();
    expect(p.variants.map((v) => v.stock)).toEqual([10, 3]);
    const movs = await api(admin.token).get(`/stock-movements?productId=${p.id}`);
    expect(movs.body).toHaveLength(2);
    expect(movs.body.every((m: { reason: string; note: string }) => m.reason === 'adjustment' && m.note === 'Stock inicial')).toBe(true);
    expect(await audit().countDocuments({ action: 'product.create', entityId: p.id })).toBe(1);
  });

  it('el SKU y el código de barras son únicos', async () => {
    const code = ean13('779000000001');
    await product({ sku: 'UNICO-1', variants: [{ name: 'Único', minStock: 0, barcode: code }] });
    const dupSku = await api(admin.token).post('/products', { sku: 'unico-1', name: 'Otro', category: 'descartables', priceCents: 1000, variants: [{ name: 'Único', minStock: 0 }] });
    expect(dupSku.status).toBe(409);
    expect(dupSku.body.message).toContain('UNICO-1');
    const dupCode = await api(admin.token).post('/products', { sku: 'UNICO-2', name: 'Otro', category: 'descartables', priceCents: 1000, variants: [{ name: 'Único', minStock: 0, barcode: code }] });
    expect(dupCode.status).toBe(409);
    expect(dupCode.body.message).toContain(code);
    // No quedó nada a medias.
    expect((await api(admin.token).get('/products?q=unico-2')).body.total).toBe(0);
  });

  it('busca sin tildes, por SKU y por código de barras', async () => {
    const code = ean13('779000000002');
    await product({ name: 'Carticaína 4% anestesia', variants: [{ name: '1:100.000', minStock: 0, barcode: code }] });
    expect((await api(ventas.token).get('/products?q=carticaina')).body.items[0].name).toBe('Carticaína 4% anestesia');
    const look = await api(ventas.token).get(`/price-lookup?q=${code}`);
    expect(look.body).toHaveLength(1);
    expect(look.body[0]).toMatchObject({ variant: '1:100.000', priceCents: 100_000, priceWithVatCents: 121_000 });
    expect((await api(ventas.token).get(`/products/by-barcode/${code}`)).body.product.name).toBe('Carticaína 4% anestesia');
  });

  it('filtra por estado de stock', async () => {
    const d = await distributor();
    await product({ distributorId: d, variants: [{ name: 'A', minStock: 5, stock: 0 }] });
    await product({ distributorId: d, variants: [{ name: 'A', minStock: 5, stock: 2 }] });
    await product({ distributorId: d, variants: [{ name: 'A', minStock: 5, stock: 9 }] });
    const count = async (s: string) => (await api(admin.token).get(`/products?distributorId=${d}&stockState=${s}`)).body.total;
    expect(await count('sin_stock')).toBe(1);
    expect(await count('bajo_minimo')).toBe(1);
    expect(await count('alerta')).toBe(2);
    expect(await count('ok')).toBe(1);
  });

  it('editar no pisa el stock y quitar una variante con movimientos está prohibido', async () => {
    const p = await product();
    const variants = p.variants.map((v) => ({ _id: v.id, name: v.name, minStock: 1 }));
    const r = await api(deposito.token).patch(`/products/${p.id}`, { name: 'Renombrado', category: 'descartables', version: p.version, variants: [...variants, { name: 'L', minStock: 1, stock: 4 }] });
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    expect(r.body.variants.map((v: { stock: number }) => v.stock)).toEqual([10, 3, 4]);
    const remove = await api(deposito.token).patch(`/products/${p.id}`, { name: 'X', category: 'descartables', version: r.body.version, variants: [variants[0]] });
    expect(remove.status).toBe(409);
    expect(remove.body.message).toMatch(/no se puede quitar/);
  });

  it('dos ediciones con la misma versión: la segunda recibe VERSION_CONFLICT (3.4)', async () => {
    const p = await product();
    const a = await api(admin.token).patch(`/products/${p.id}/price`, { priceCents: 110_000, version: p.version });
    expect(a.status).toBe(200);
    const b = await api(admin.token).patch(`/products/${p.id}/price`, { priceCents: 120_000, version: p.version });
    expect(b.status).toBe(409);
    expect(b.body).toMatchObject({ code: 'VERSION_CONFLICT', details: { current: { priceCents: 110_000 } } });
    const hist = await api(admin.token).get(`/price-changes?productId=${p.id}`);
    expect(hist.body[0]).toMatchObject({ scope: 'manual', items: [{ fromCents: 100_000, toCents: 110_000 }] });
  });

  it('depósito edita productos pero no precios; ventas solo consulta', async () => {
    const p = await product();
    expect((await api(deposito.token).patch(`/products/${p.id}/price`, { priceCents: 1, version: p.version })).status).toBe(403);
    expect((await api(ventas.token).patch(`/products/${p.id}/min-stock`, { minStock: 2 })).status).toBe(403);
    expect((await api(deposito.token).patch(`/products/${p.id}/min-stock`, { minStock: 7 })).body.variants.every((v: { minStock: number }) => v.minStock === 7)).toBe(true);
  });
});

describe('stock [CRÍTICO]', () => {
  it('el ajuste deja movimiento con saldo y nunca queda negativo', async () => {
    const p = await product();
    const [s] = p.variants;
    const set = await api(deposito.token).post(`/products/${p.id}/stock-adjustments`, { variantId: s!.id, mode: 'set', value: 25, reason: 'Conteo físico' });
    expect(set.body).toEqual({ balanceAfter: 25, changed: true });
    const neg = await api(deposito.token).post(`/products/${p.id}/stock-adjustments`, { variantId: s!.id, mode: 'delta', value: -26, reason: 'Rotura' });
    expect(neg.status).toBe(409);
    expect(neg.body).toMatchObject({ code: 'INSUFFICIENT_STOCK', details: [{ available: 25, requested: 26 }] });
    const movs = (await api(admin.token).get(`/stock-movements?variantId=${s!.id}`)).body;
    expect(movs[0]).toMatchObject({ qty: 15, balanceAfter: 25, reason: 'adjustment', note: 'Conteo físico' });
    expect(movs).toHaveLength(2); // el inicial y el ajuste; el rechazado no dejó nada
  });

  it('20 ajustes concurrentes dan el saldo exacto y saldos consecutivos', async () => {
    const p = await product({ variants: [{ name: 'Único', minStock: 0, stock: 10 }] });
    const v = p.variants[0]!.id;
    const results = await Promise.all(
      Array.from({ length: 20 }, () => api(deposito.token).post(`/products/${p.id}/stock-adjustments`, { variantId: v, mode: 'delta', value: -1, reason: 'Concurrencia' })),
    );
    expect(results.filter((r) => r.status === 201).length).toBe(10);
    expect(results.filter((r) => r.status === 409).length).toBe(10);
    const final = (await api(admin.token).get(`/products/${p.id}`)).body.variants[0].stock;
    expect(final).toBe(0);
    const balances = (await api(admin.token).get(`/stock-movements?variantId=${v}&limit=50`)).body.filter((m: { qty: number }) => m.qty === -1).map((m: { balanceAfter: number }) => m.balanceAfter);
    expect(balances.sort((a: number, b: number) => a - b)).toEqual([0, 1, 2, 3, 4, 5, 6, 7, 8, 9]);
  });
});

describe('cambio masivo de precios (6.12)', () => {
  it('+10% filtrado por distribuidor afecta solo esos productos y queda en el historial', async () => {
    const d1 = await distributor('Pampa');
    const d2 = await distributor('Atlántico');
    const a = await product({ distributorId: d1, priceCents: 980_000 });
    const b = await product({ distributorId: d1, priceCents: 290_000 });
    const excluded = await product({ distributorId: d1, priceCents: 500_000 });
    const other = await product({ distributorId: d2, priceCents: 430_000 });
    const body = { filter: { distributorId: d1 }, rule: { type: 'pct', value: 10, rounding: 100 }, exclude: [excluded.id] };

    const preview = await api(admin.token).post('/products/bulk-price', { ...body, mode: 'preview' });
    expect(preview.status).toBe(201);
    expect(preview.body.count).toBe(2);
    expect(preview.body.items.find((i: { productId: string }) => i.productId === a.id)).toMatchObject({ fromCents: 980_000, toCents: 1_080_000 });
    // La vista previa no escribió nada.
    expect((await api(admin.token).get(`/products/${a.id}`)).body.priceCents).toBe(980_000);

    const fresh = await loginAs(t, 'admin');
    const noReauth = await api(fresh.token).post('/products/bulk-price', { ...body, mode: 'apply' });
    expect(noReauth.body.code).toBe('REAUTH_REQUIRED');
    await reauth(t, admin.token);
    const applied = await api(admin.token).post('/products/bulk-price', { ...body, mode: 'apply' });
    expect(applied.body.count).toBe(2);

    const price = async (id: string) => (await api(admin.token).get(`/products/${id}`)).body.priceCents;
    expect(await price(a.id)).toBe(1_080_000);
    expect(await price(b.id)).toBe(320_000); // $3.190 → $3.200
    expect(await price(excluded.id)).toBe(500_000);
    expect(await price(other.id)).toBe(430_000);

    const hist = (await api(admin.token).get('/price-changes')).body[0];
    expect(hist).toMatchObject({ scope: 'bulk', rule: { type: 'pct', value: 10, rounding: 100 }, filter: { distributorId: d1 }, description: 'Aumento 10% (redondeo a $100)' });
    expect(await audit().countDocuments({ action: 'price.bulk' })).toBe(1);
  });

  it('solo admin puede hacer cambios masivos', async () => {
    const r = await api(deposito.token).post('/products/bulk-price', { mode: 'preview', filter: {}, rule: { type: 'pct', value: 5, rounding: 1 }, exclude: [] });
    expect(r.status).toBe(403);
  });
});

describe('carga de catálogo CSV (7.7)', () => {
  const csv = (text: string) => Buffer.from(text, 'utf8');
  const send = (file: Buffer, fields: Record<string, string>, token = admin.token) => {
    const req = t.http().post('/api/v1/products/import-csv').set(bearer(token));
    for (const [k, v] of Object.entries(fields)) req.field(k, v);
    return req.attach('file', file, 'lista.csv');
  };

  it('vista previa sin escribir, aplicación con altas, precios y stock con movimiento', async () => {
    const d = await distributor('Descartables del Atlántico');
    const existing = await product({ sku: 'BAR-TRI-50', name: 'Barbijo triple capa', priceCents: 430_000, variants: [{ name: 'Celeste', minStock: 5, stock: 70 }] });
    const file = csv(
      [
        'sku;nombre;marca;categoria;precio;variante;cantidad;costo',
        'HIP-25-1L;Hipoclorito de sodio 2,5% 1 L;Tedequim;endodoncia;6.500,00;1 L;24;4.100',
        'HIP-25-1L;Hipoclorito de sodio 2,5% 1 L;Tedequim;endodoncia;6.500,00;5 L;6;4.100',
        'BAR-TRI-50;Barbijo triple capa;Bioseg;descartables;4600;Celeste;30;',
        'BAR-TRI-50;Barbijo triple capa;Bioseg;descartables;4600;Blanco;12;',
      ].join('\r\n'),
    );
    const preview = await send(file, { mode: 'actualizar', distributorId: d, step: 'preview' });
    expect(preview.status, JSON.stringify(preview.body)).toBe(201);
    expect(preview.body.summary).toMatchObject({ rows: 4, create: 1, update: 1, priceChanges: 1, errors: 0 });
    expect((await api(admin.token).get('/products?q=HIP-25-1L')).body.total).toBe(0);

    const fresh = await loginAs(t, 'admin'); // sesión sin reconfirmación reciente
    expect((await send(file, { mode: 'actualizar', distributorId: d, step: 'apply' }, fresh.token)).body.code).toBe('REAUTH_REQUIRED');
    await reauth(t, admin.token);
    const applied = await send(file, { mode: 'actualizar', distributorId: d, step: 'apply' });
    expect(applied.status, JSON.stringify(applied.body)).toBe(201);

    const hip = (await api(admin.token).get('/products?q=HIP-25-1L')).body.items[0];
    expect(hip).toMatchObject({ name: 'Hipoclorito de sodio 2,5% 1 L', priceCents: 650_000, lastCostCents: 410_000, distributorId: d });
    expect(hip.variants.map((v: { name: string; stock: number }) => [v.name, v.stock])).toEqual([['1 L', 24], ['5 L', 6]]);

    const bar = (await api(admin.token).get(`/products/${existing.id}`)).body;
    expect(bar.priceCents).toBe(460_000);
    expect(bar.variants.map((v: { name: string; stock: number }) => [v.name, v.stock])).toEqual([['Celeste', 30], ['Blanco', 12]]);
    const movs = (await api(admin.token).get(`/stock-movements?productId=${existing.id}`)).body;
    expect(movs.find((m: { variantName: string; qty: number }) => m.variantName === 'Celeste' && m.qty === -40)).toMatchObject({ balanceAfter: 30, reason: 'adjustment' });
    expect((await api(admin.token).get('/price-changes')).body[0]).toMatchObject({ scope: 'pricelist_import', items: [{ sku: 'BAR-TRI-50', fromCents: 430_000, toCents: 460_000 }] });
    expect((await api(admin.token).get(`/distributors/${d}`)).body.priceListUpdatedAt).not.toBeNull();
  });

  it('un renglón inválido no importa nada (todo o nada)', async () => {
    const d = await distributor();
    const file = csv('sku,nombre,marca,categoria,precio,variante,cantidad\nOK-1,Bueno,X,descartables,1000,U,1\nMAL-1,Malo,X,descartables,abc,U,1\n');
    const preview = await send(file, { mode: 'actualizar', distributorId: d, step: 'preview' });
    expect(preview.body.errors).toEqual([{ line: 3, message: 'Precio inválido: "abc"' }]);
    await reauth(t, admin.token);
    const apply = await send(file, { mode: 'actualizar', distributorId: d, step: 'apply' });
    expect(apply.status).toBe(400);
    expect((await api(admin.token).get('/products?q=OK-1')).body.total).toBe(0);
  });

  it('modo "dejarlos como están" no toca los existentes; "solo precio" no toca el stock', async () => {
    const d = await distributor();
    const p = await product({ sku: 'KEEP-1', priceCents: 1000_00, variants: [{ name: 'U', minStock: 0, stock: 5 }] });
    const file = csv('sku,precio,variante,cantidad\nKEEP-1,2000,U,99\n');
    await reauth(t, admin.token);
    await send(file, { mode: 'omitir', distributorId: d, step: 'apply' });
    expect((await api(admin.token).get(`/products/${p.id}`)).body).toMatchObject({ priceCents: 100_000, variants: [{ stock: 5 }] });
    await send(file, { mode: 'precio', distributorId: d, step: 'apply' });
    expect((await api(admin.token).get(`/products/${p.id}`)).body).toMatchObject({ priceCents: 200_000, variants: [{ stock: 5 }] });
  });

  it('lee CSV de Excel en Latin-1 con punto y coma', async () => {
    const d = await distributor();
    const latin1 = Buffer.from('sku;nombre;categoria;precio\nLAT-1;Ionómero vítreo;restauración;46.800,50\n', 'latin1');
    const r = await send(latin1, { mode: 'actualizar', distributorId: d, step: 'preview' });
    expect(r.body.errors).toEqual([]);
    expect(r.body.plan[0]).toMatchObject({ sku: 'LAT-1', name: 'Ionómero vítreo', priceTo: 4_680_050 });
  });
});

describe('listas de catálogo y distribuidores', () => {
  it('renombrar y fusionar actualiza los productos; no se quita una categoría en uso', async () => {
    await product({ category: 'rotatorios' });
    const lists = (await api(ventas.token).get('/catalog-lists')).body;
    expect(lists.categories.find((c: { name: string }) => c.name === 'rotatorios').products).toBeGreaterThan(0);

    const ren = await api(admin.token).patch('/catalog-lists/categories', { from: 'rotatorios', to: 'fresas' });
    expect(ren.body).toMatchObject({ merged: false });
    expect((await api(admin.token).get('/products?category=fresas')).body.total).toBeGreaterThan(0);
    const merge = await api(admin.token).patch('/catalog-lists/categories', { from: 'fresas', to: 'descartables' });
    expect(merge.body.merged).toBe(true);
    expect((await api(admin.token).get('/products?category=fresas')).body.total).toBe(0);
    const del = await t.http().delete('/api/v1/catalog-lists/categories/descartables').set(bearer(admin.token));
    expect(del.status).toBe(409);
  });

  it('el alta de un producto suma la marca nueva a la lista', async () => {
    await product({ brand: 'Marca Nueva SA' });
    const lists = (await api(admin.token).get('/catalog-lists')).body;
    expect(lists.brands.map((b: { name: string }) => b.name)).toContain('Marca Nueva SA');
  });

  it('distribuidores: alta, edición y conteo de productos; depósito puede editarlos y ventas no', async () => {
    const d = await distributor('Endo Sur');
    await product({ distributorId: d });
    const upd = await api(deposito.token).patch(`/distributors/${d}`, { name: 'Endo Sur Importaciones', paymentTerms: 'Contado', leadTimeDays: 5, cuit: '30712556902' });
    expect(upd.status).toBe(200);
    expect((await api(ventas.token).patch(`/distributors/${d}`, { name: 'X' })).status).toBe(403);
    const row = (await api(ventas.token).get('/distributors')).body.find((x: { id: string }) => x.id === d);
    expect(row).toMatchObject({ name: 'Endo Sur Importaciones', paymentTerms: 'Contado', products: 1 });
  });
});
