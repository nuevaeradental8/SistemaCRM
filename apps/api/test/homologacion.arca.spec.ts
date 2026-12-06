import { readFileSync } from 'node:fs';
import { Types } from 'mongoose';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { bearer, createTestApp, loginAs, reauth, type TestApp } from './helpers';

// Criterio de la Etapa 6 contra la homologación REAL de ARCA (no el simulador). Corre con
// `pnpm --filter @ned/api test:arca` y solo si están definidas:
//   ARCA_TEST_CUIT, ARCA_TEST_CERT_PATH, ARCA_TEST_KEY_PATH y ARCA_TEST_POINT_OF_SALE (punto de venta de webservice de homologación).
const env = { cuit: process.env.ARCA_TEST_CUIT, cert: process.env.ARCA_TEST_CERT_PATH, key: process.env.ARCA_TEST_KEY_PATH, pv: Number(process.env.ARCA_TEST_POINT_OF_SALE) };
const ready = !!(env.cuit && env.cert && env.key && env.pv);

let t: TestApp;
let admin: Awaited<ReturnType<typeof loginAs>>;
const api = (url: string, method: 'get' | 'post' | 'patch' | 'put' = 'get', body?: object, headers: Record<string, string> = {}) => t.http()[method](`/api/v1${url}`).set(bearer(admin.token)).set(headers).send(body);

describe.skipIf(!ready)('homologación real de ARCA', () => {
  beforeAll(async () => {
    process.env.ARCA_TIMEOUT_MS = '30000';
    t = await createTestApp();
    admin = await loginAs(t, 'admin');
    await reauth(t, admin.token);
    expect((await api('/settings/arca', 'patch', { mode: 'webservice', env: 'homologacion', cuit: env.cuit, pointOfSale: env.pv, manualPointOfSale: env.pv + 1, cfIdentificationThresholdCents: null })).status).toBe(200);
    // eslint-disable-next-line security/detect-non-literal-fs-filename -- rutas del .env del desarrollador, solo en este test
    const r = await api('/settings/arca/certificate', 'put', { certPem: readFileSync(env.cert!, 'utf8'), keyPem: readFileSync(env.key!, 'utf8') });
    expect(r.status, JSON.stringify(r.body)).toBe(200);
  });
  afterAll(() => t?.close());

  it('conexión y facturar 3 remitos de un cliente → una sola factura autorizada', async () => {
    expect((await api('/settings/arca/test', 'post')).body).toMatchObject({ ok: true });
    const c = (await api('/customers', 'post', { name: 'Cliente homologación', ivaCondition: 'Responsable Inscripto', cuit: '30712345671', preferredPayment: 'cuenta_corriente' })).body;
    await reauth(t, admin.token);
    await api(`/customers/${c.id}/credit-limit`, 'patch', { creditLimitCents: 10_000_000 });
    const p = (await api('/products', 'post', { sku: 'HOMO-1', name: 'Insumo de prueba', brand: 'Prueba', category: 'descartables', priceCents: 1_000, variants: [{ name: 'U', minStock: 0, stock: 10 }] })).body;
    const ids: string[] = [];
    for (let k = 0; k < 3; k++) {
      const s = await api('/pos/checkout', 'post', { customerId: c.id, items: [{ productId: p.id, variantId: p.variants[0].id, qty: 1 }], discountPct: 0, posMethod: 'cuenta_corriente', buyerName: '', buyerDocument: '', cashReceivedCents: null });
      ids.push(s.body.remitoId);
    }
    const inv = await api('/invoices/from-remitos', 'post', { customerId: c.id, remitoIds: ids, letter: 'A', discountPct: 0, payment: { method: 'cuenta_corriente' } }, { 'Idempotency-Key': `k-${new Types.ObjectId().toHexString()}` });
    expect(inv.status, JSON.stringify(inv.body)).toBe(201);
    let cur = inv.body;
    for (let i = 0; i < 120 && cur.arca.status === 'pendiente'; i++) {
      await new Promise((r) => setTimeout(r, 500));
      cur = (await api(`/invoices/${inv.body.id}`)).body;
    }
    expect(cur.arca, JSON.stringify(cur.arca)).toMatchObject({ status: 'autorizado', cae: expect.stringMatching(/^\d{14}$/) });
    expect(cur.remitoNumbers).toHaveLength(3);
  }, 120_000);
});
