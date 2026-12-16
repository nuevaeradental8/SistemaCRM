import { expect, test, type Page } from '@playwright/test';
import { apiCall, expectNoHorizontalScroll, isMobile, login } from './helpers';

// Criterios de aceptación de la Etapa 6 (sección 13), en escritorio y en celular, contra el simulador de ARCA
// que levanta el servidor de E2E (apps/api/test/arca-sim.ts, puerto 3199):
// - facturar 3 remitos de un cliente produce una sola factura autorizada;
// - un reintento tras timeout no duplica el comprobante;
// - el archivo del Círculo lista las cuotas del período.
const SIM = 'http://127.0.0.1:3199';

let seq = 0;
async function customer(page: Page, extra: Record<string, unknown> = {}) {
  const r = await apiCall<{ id: string; name: string }>(page, 'POST', '/customers', {
    name: `Od. Factura ${Date.now() % 100_000}-${++seq}`,
    ivaCondition: 'Responsable Inscripto',
    cuit: '30712345671',
    preferredPayment: 'transferencia',
    ...extra,
  });
  expect(r.status).toBe(201);
  return r.body;
}

/** Remitos reales: pedido por transferencia → confirmar → pasar a tanda. */
async function remitos(page: Page, customerId: string, n: number) {
  const prod = (await apiCall<{ items: { id: string; sku: string; variants: { id: string; name: string }[] }[] }>(page, 'GET', '/products?q=BAR-TRI-50')).body.items.find((p) => p.sku === 'BAR-TRI-50')!;
  const v = prod.variants.find((x) => x.name === 'Celeste')!;
  const ids: string[] = [];
  for (let k = 0; k < n; k++) {
    const o = await apiCall<{ id: string; version: number }>(page, 'POST', '/orders', { customerId, items: [{ productId: prod.id, variantId: v.id, qty: 1 }], payment: { method: 'transferencia' } });
    const c = await apiCall<{ version: number }>(page, 'POST', `/orders/${o.body.id}/confirm`, { version: o.body.version });
    const d = await apiCall<{ remitoId: string }>(page, 'POST', `/orders/${o.body.id}/dispatch`, { version: c.body.version });
    expect(d.status).toBe(201);
    ids.push(d.body.remitoId);
  }
  return ids;
}

const simState = async (page: Page) => (await (await page.request.get(`${SIM}/__sim/state`)).json()) as { authorized: string[]; calls: string[] };

test('facturar 3 remitos de un cliente produce una sola factura autorizada', async ({ page }) => {
  await login(page, 'marina');
  const c = await customer(page);
  const ids = await remitos(page, c.id, 3);
  const before = (await simState(page)).authorized.length;

  await page.goto('/facturacion/manual');
  const panel = page.getByRole('region', { name: 'Facturar remitos acumulados' });
  await panel.getByLabel('Cliente').selectOption({ label: c.name });
  await expect(panel.getByRole('checkbox', { name: /^Incluir R 0003-/ })).toHaveCount(ids.length);
  await expect(panel.getByRole('button', { name: 'Factura A', exact: true })).toHaveAttribute('aria-pressed', 'true');
  await expectNoHorizontalScroll(page);
  await panel.getByRole('button', { name: 'Emitir factura A por 3 remitos' }).click();

  await expect(page).toHaveURL(/\/facturacion\/facturas\/[a-f0-9]{24}$/);
  const detail = page.getByRole('region', { name: /^Factura A 0003-/ });
  await expect(detail.getByRole('status').first()).toHaveText('Autorizada', { timeout: 15_000 });
  await expect(detail).toContainText(/CAE\s*\d{14}/);
  await expect(detail).toContainText(/R 0003-\d{8}, R 0003-\d{8}, R 0003-\d{8}/);
  expect((await simState(page)).authorized.length).toBe(before + 1);
  const download = page.waitForEvent('download');
  await detail.getByRole('button', { name: 'PDF', exact: true }).click();
  expect((await download).suggestedFilename()).toMatch(/^Factura-A-0003-\d{8}\.pdf$/);
  // Los 3 remitos quedaron facturados: ya no aparecen para facturar.
  await page.goto('/facturacion/manual');
  await panel.getByLabel('Cliente').selectOption({ label: c.name });
  await expect(panel).toContainText('no tiene remitos sin facturar');
  await expectNoHorizontalScroll(page);
});

test('un reintento tras timeout no duplica el comprobante', async ({ page }) => {
  test.setTimeout(60_000);
  await login(page, 'julian');
  const c = await customer(page);
  const [id] = await remitos(page, c.id, 1);
  const before = await simState(page);
  // ARCA autoriza el próximo comprobante pero no responde a tiempo.
  expect((await page.request.post(`${SIM}/__sim/fail-next`, { data: { mode: 'timeout' } })).ok()).toBe(true);

  await page.goto(`/facturacion/remitos/${id}`);
  await page.getByRole('button', { name: 'Pasar a factura' }).click();
  const modal = page.getByRole('dialog', { name: /^Facturar remito/ });
  await modal.getByRole('button', { name: 'Emitir factura A' }).click();
  await expect(page).toHaveURL(/\/facturacion\/facturas\/[a-f0-9]{24}$/);
  const detail = page.getByRole('region', { name: /^Factura A 0003-/ });
  await expect(detail).toContainText('Se reintenta automáticamente', { timeout: 15_000 });
  // El reintento consulta a ARCA y adopta el CAE: una sola autorización.
  await expect(detail.getByRole('status').first()).toHaveText('Autorizada', { timeout: 30_000 });
  const after = await simState(page);
  expect(after.authorized.length).toBe(before.authorized.length + 1);
  expect(after.calls.slice(before.calls.length)).toContain('FECompConsultar');
  await expectNoHorizontalScroll(page);
});

test('el archivo del Círculo lista las cuotas del período', async ({ page }) => {
  await login(page, 'marina');
  const license = `MP ${7000 + (Date.now() % 1000)}`;
  const c = await customer(page, { ivaCondition: 'Monotributo', cuit: '20301128747', circulo: { member: true, license } });
  const [id] = await remitos(page, c.id, 1);
  const inv = await apiCall<{ id: string }>(page, 'POST', '/invoices/from-remitos', { customerId: c.id, remitoIds: [id], letter: 'B', discountPct: 0, payment: { method: 'circulo', installments: 3 } });
  expect(inv.status).toBe(201);
  let period = '';
  await expect
    .poll(async () => {
      const r = await apiCall<{ arca: { status: string }; installments: { period: string }[] }>(page, 'GET', `/invoices/${inv.body.id}`);
      period = r.body.installments[0]?.period ?? '';
      return r.body.arca.status;
    }, { timeout: 15_000 })
    .toBe('autorizado');

  await page.goto('/facturacion/facturas');
  const circ = page.getByRole('region', { name: 'Archivo de liquidación del Círculo' });
  await circ.getByLabel('Período').fill(period);
  await expect(circ).toContainText(license);
  await expect(circ.locator('td[data-label="Cuota"]', { hasText: '1/3' }).first()).toBeVisible();
  const download = page.waitForEvent('download');
  await circ.getByRole('button', { name: 'Descargar archivo' }).click();
  const file = await download;
  expect(file.suggestedFilename()).toBe(`circulo-${period}.txt`);
  const text = await (await import('node:stream/consumers')).text(await file.createReadStream());
  expect(text.split('\r\n').some((l) => l.startsWith(license.replace('MP ', '').padStart(5, '0')) && l.includes('FAC  B') && l.length === 59)).toBe(true);
  await expectNoHorizontalScroll(page);
});

test('modo manual: se copia el resumen y se carga el CAE de "Comprobantes en línea"', async ({ page }) => {
  await login(page, 'sofia');
  const c = await customer(page);
  const [id] = await remitos(page, c.id, 1);
  const inv = await apiCall<{ id: string; totals: { totalCents: number } }>(page, 'POST', '/invoices/from-remitos', { customerId: c.id, remitoIds: [id], letter: 'A', discountPct: 0, payment: { method: 'cuenta_corriente' }, manual: true });
  expect(inv.status).toBe(201);

  await page.goto('/facturacion/facturas');
  await page.getByLabel('Estado').selectOption({ label: 'Pendientes de cargar en ARCA' });
  await expect(page.getByRole('button', { name: c.name }).first()).toBeVisible();
  await page.goto(`/facturacion/facturas/${inv.body.id}`);
  const load = page.getByRole('region', { name: 'Carga manual en ARCA' });
  await expect(load).toContainText('30712345671');
  await expect(load.getByRole('button', { name: 'Copiar Total' })).toBeVisible();
  await load.getByLabel('Número que asignó ARCA').fill(String(1000 + (Date.now() % 1000) + (isMobile(page) ? 1 : 0)));
  await load.getByLabel('CAE (14 dígitos)').fill('76' + String(Date.now()).slice(-12));
  await load.getByLabel('Vencimiento del CAE').fill('2027-01-31');
  await load.getByRole('button', { name: 'Guardar como autorizada' }).click();
  // Número no correlativo con los ya cargados: avisa y se puede guardar igual.
  const detail = page.getByRole('region', { name: /^Factura A 0004-/ });
  const warn = load.getByRole('alert');
  await expect(warn.or(detail.getByRole('status').filter({ hasText: 'Autorizada' }))).toBeVisible();
  if (await warn.isVisible()) await warn.getByRole('button', { name: 'Guardar igual' }).click();
  await expect(detail.getByRole('status').first()).toHaveText('Autorizada');
  await expect(detail).toContainText('Carga manual');
  await expectNoHorizontalScroll(page);
});
