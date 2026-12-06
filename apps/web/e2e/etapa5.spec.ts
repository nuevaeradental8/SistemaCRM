import { expect, test, type Page } from '@playwright/test';
import { apiCall, expectNoHorizontalScroll, isMobile, login } from './helpers';

// Criterios de aceptación de la Etapa 5 (sección 13), en escritorio y en celular:
// - cada venta de mostrador genera remito y descuenta stock;
// - la caja separa local y pedidos;
// - una venta en pausa se retoma intacta después de recargar la página.
// La numeración sin huecos, la idempotencia y la anulación se prueban en apps/api/test/billing.int.spec.ts.

type Prod = { id: string; sku: string; variants: { id: string; name: string; stock: number; barcode: string }[] };
async function variant(page: Page, sku: string, name: string) {
  const r = await apiCall<{ items: Prod[] }>(page, 'GET', `/products?q=${encodeURIComponent(sku)}`);
  const p = r.body.items.find((x) => x.sku === sku)!;
  return p.variants.find((v) => v.name === name)!;
}

/** En celular la venta es un panel inferior: se abre tocando la barra con el total. */
async function openTicket(page: Page) {
  if (!isMobile(page)) return;
  const bar = page.locator('.sheetbar');
  if ((await bar.getAttribute('aria-expanded')) !== 'true') await bar.click();
}
async function closeTicket(page: Page) {
  if (!isMobile(page)) return;
  const bar = page.locator('.sheetbar');
  if ((await bar.getAttribute('aria-expanded')) === 'true') await bar.click();
}
const ticket = (page: Page) => page.getByRole('region', { name: 'Venta' });

async function emptySale(page: Page) {
  await apiCall(page, 'PUT', '/pos/draft', { customerId: null, items: [], discountPct: 0, posMethod: 'efectivo', buyerName: '', buyerDocument: '' });
}

test('cada venta de mostrador genera remito y descuenta stock', async ({ page }) => {
  await login(page, 'julian');
  await emptySale(page);
  const before = await variant(page, 'GUA-NIT-100', 'M');
  await page.goto('/mostrador');

  // Lector USB: el código y Enter.
  const scan = page.getByLabel('Código de barras o producto');
  await scan.fill(before.barcode);
  await scan.press('Enter');
  await expect(page.locator('td[data-label="Producto"]', { hasText: 'Guantes de nitrilo sin polvo' })).toBeVisible();
  await page.getByRole('button', { name: 'Sumar Guantes de nitrilo sin polvo M' }).click();
  await expect(page.getByLabel('Cantidad de Guantes de nitrilo sin polvo M')).toHaveText('2');

  await expectNoHorizontalScroll(page);
  await openTicket(page);
  await ticket(page).getByLabel('Cliente').selectOption({ label: 'Dr. Esteban Ruiz' });
  await ticket(page).getByRole('button', { name: 'Efectivo', exact: true }).click();
  await ticket(page).getByLabel('Paga con').fill('100000');
  await expect(ticket(page).getByLabel('Vuelto')).not.toHaveText('—');
  await expectNoHorizontalScroll(page);
  await ticket(page).getByRole('button', { name: 'Cobrar y emitir remito' }).click();
  await expect(page.getByRole('status').filter({ hasText: 'cobrada' })).toContainText(/Venta P-\d{4} cobrada \(Efectivo\) · Remito R 0003-\d{8} · stock descontado/);

  // Stock descontado.
  expect((await variant(page, 'GUA-NIT-100', 'M')).stock).toBe(before.stock - 2);
  // Remito: PDF con original y duplicado desde la última venta.
  await openTicket(page);
  const last = ticket(page).getByRole('status');
  await expect(last).toContainText(/Remito R 0003-\d{8}/);
  const download = page.waitForEvent('download');
  await last.getByRole('button', { name: 'Remito PDF (orig. y dup.)' }).click();
  expect((await download).suggestedFilename()).toMatch(/^Remito-R-0003-\d{8}\.pdf$/);
  const remito = (await last.innerText()).match(/R (0003-\d{8})/)![1]!;
  await last.getByRole('link', { name: 'Ver remito' }).click();
  await expect(page.getByRole('heading', { name: `R ${remito}` })).toBeVisible();
  await expect(page.locator('main')).toContainText('Dr. Esteban Ruiz');
  await expect(page.locator('main')).toContainText('Retira en el local');
  await expectNoHorizontalScroll(page);
});

test('la caja del día separa local y pedidos', async ({ page }) => {
  await login(page, 'marina');
  // Un cobro de pedidos hoy (Cobranzas) para que haya de los dos orígenes.
  const cs = await apiCall<{ items: { id: string; name: string }[] }>(page, 'GET', '/customers?q=Valeria');
  const pay = await page.evaluate(async (customerId) => {
    const xhr = { 'X-Requested-With': 'XMLHttpRequest' };
    const t = (await fetch('/api/v1/auth/refresh', { method: 'POST', credentials: 'include', headers: xhr }).then((r) => r.json())) as { accessToken: string };
    const r = await fetch('/api/v1/payments', {
      method: 'POST',
      credentials: 'include',
      headers: { ...xhr, 'Content-Type': 'application/json', Authorization: `Bearer ${t.accessToken}`, 'Idempotency-Key': crypto.randomUUID() },
      body: JSON.stringify({ customerId, amountCents: 1_500_000, method: 'transferencia', reference: 'Op E2E' }),
    });
    return r.status;
  }, cs.body.items[0]!.id);
  expect(pay).toBe(201);

  await page.goto('/mostrador');
  const caja = page.getByRole('region', { name: 'Caja del día' });
  await expect(caja.getByLabel('Ventas del local')).not.toHaveText('$ 0,00');
  await expect(caja.getByLabel('Cobros de pedidos')).not.toHaveText('$ 0,00');
  await expect(caja).toContainText('no ingresa a caja'); // venta a cuenta corriente del seed

  await caja.getByRole('button', { name: 'Local', exact: true }).click();
  const origins = caja.locator('td[data-label="Origen"]');
  await expect.poll(async () => [...new Set(await origins.allInnerTexts())]).toEqual(['Local']);
  await expect(caja.getByLabel('Ingresos')).toHaveText(await caja.getByLabel('Ventas del local').innerText());

  await caja.getByRole('button', { name: 'Pedidos', exact: true }).click();
  await expect(caja).toContainText('Op E2E');
  await expect.poll(async () => [...new Set(await origins.allInnerTexts())]).toEqual(['Pedidos']);
  await expect(caja.getByLabel('Ingresos')).toHaveText(await caja.getByLabel('Cobros de pedidos').innerText());

  // Por cajero.
  await caja.getByRole('button', { name: 'Todo', exact: true }).click();
  await caja.getByLabel('Cajero').selectOption({ label: 'Sofía' });
  await expect.poll(async () => [...new Set(await caja.locator('td[data-label="Cajero"]').allInnerTexts())]).toEqual(['Sofía']);
  await expectNoHorizontalScroll(page);
});

test('una venta en pausa se retoma intacta después de recargar la página', async ({ page }) => {
  await login(page, 'sofia');
  await emptySale(page);
  await page.goto('/mostrador');

  // Búsqueda por nombre y cambio de precio.
  const scan = page.getByLabel('Código de barras o producto');
  await scan.fill('alginato');
  await page.getByRole('option', { name: /Alginato.*Normal/ }).click();
  await page.getByRole('button', { name: /^Sumar Alginato/ }).click();
  await page.getByRole('button', { name: /^Sumar Alginato/ }).click();
  await openTicket(page);
  await ticket(page).getByLabel('Cliente').selectOption({ label: 'Consultorio Sonrisas (Dr. Gómez)' });
  await ticket(page).getByRole('button', { name: 'Débito', exact: true }).click();
  const total = await ticket(page).getByLabel('Total de la venta').innerText();
  await closeTicket(page);

  // La venta en curso vive en el servidor: sobrevive a una recarga.
  await page.waitForTimeout(900);
  await page.reload();
  await expect(page.getByLabel(/^Cantidad de Alginato/)).toHaveText('3');

  await openTicket(page);
  await ticket(page).getByRole('button', { name: 'Pausar venta' }).click();
  await expect(page.getByRole('status').filter({ hasText: 'pausa' })).toContainText('Venta en pausa');
  await closeTicket(page);
  await expect(page.getByText('Pasá el primer producto por el lector para empezar la venta.')).toBeVisible();

  await page.reload();
  const chip = page.getByRole('region', { name: 'Ventas en pausa' });
  await expect(chip).toContainText('Consultorio Sonrisas (Dr. Gómez)');
  await chip.getByRole('button', { name: 'Retomar venta de Consultorio Sonrisas (Dr. Gómez)' }).first().click();
  await expect(page.getByLabel(/^Cantidad de Alginato/)).toHaveText('3');
  await openTicket(page);
  await expect(ticket(page).getByLabel('Cliente')).toHaveValue(/[a-f0-9]{24}/);
  await expect(ticket(page).getByLabel('Total de la venta')).toHaveText(total);
  await expect(ticket(page).getByRole('button', { name: 'Débito', exact: true })).toHaveAttribute('aria-pressed', 'true');
  await expectNoHorizontalScroll(page);
  // Se cancela para dejar el puesto limpio.
  await ticket(page).getByRole('button', { name: 'Cancelar venta' }).click();
});

test('pasar a tanda emite el remito: vista, PDF y "dejar como remito"', async ({ page }) => {
  await login(page, 'julian');
  const cs = await apiCall<{ items: { id: string; name: string }[] }>(page, 'GET', '/customers?q=Esteban');
  const v = await variant(page, 'BAR-TRI-50', 'Celeste');
  const prod = await apiCall<{ items: Prod[] }>(page, 'GET', '/products?q=BAR-TRI-50');
  const o = await apiCall<{ id: string; number: string; version: number }>(page, 'POST', '/orders', { customerId: cs.body.items[0]!.id, items: [{ productId: prod.body.items[0]!.id, variantId: v.id, qty: 1 }], payment: { method: 'transferencia' } });
  const c = await apiCall<{ version: number }>(page, 'POST', `/orders/${o.body.id}/confirm`, { version: o.body.version });
  const d = await apiCall<{ remitoId: string }>(page, 'POST', `/orders/${o.body.id}/dispatch`, { version: c.body.version });
  expect(d.status).toBe(201);
  expect(d.body.remitoId).toBeTruthy();

  await page.goto('/facturacion/remitos');
  await page.getByLabel('Buscar remito').fill(o.body.number);
  await page.getByRole('button', { name: o.body.number }).click();
  await page.waitForURL(`**/facturacion/remitos/${d.body.remitoId}`);
  await expect(page.locator('main')).toContainText(/Tanda \d{2}\/\d{2}\/\d{4}/);
  if (!isMobile(page)) await expect(page.getByLabel('Vista previa del remito')).toContainText('Documento no válido como factura');
  const download = page.waitForEvent('download');
  await page.getByRole('button', { name: 'PDF original y duplicado' }).click();
  expect((await download).suggestedFilename()).toMatch(/^Remito-R-0003-\d{8}\.pdf$/);
  await page.getByRole('button', { name: 'Dejar como remito' }).click();
  await expect(page.locator('main')).toContainText('Queda como remito.');
  await expectNoHorizontalScroll(page);
});
