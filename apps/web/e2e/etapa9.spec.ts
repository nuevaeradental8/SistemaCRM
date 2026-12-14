import { expect, test, type Page } from '@playwright/test';
import { apiCall, expectNoHorizontalScroll, isMobile, login } from './helpers';

// Criterios de aceptación de la Etapa 9 (sección 13), en escritorio y en celular:
// - lo que se confirma en una computadora aparece en otra sin recargar en menos de 2 segundos;
// - una devolución facturada genera la nota de crédito y repone el stock de lo marcado.
// Más Inicio, presencia, historial de consumo y el flujo principal de punta a punta (WhatsApp → cobro → devolución).

const SIM = 'http://127.0.0.1:3198';
type Prod = { id: string; sku: string; variants: { id: string; name: string; stock: number }[] };
type Customer = { id: string; name: string; phone: string };

async function product(page: Page, sku: string) {
  return (await apiCall<{ items: Prod[] }>(page, 'GET', `/products?q=${encodeURIComponent(sku)}`)).body.items.find((p) => p.sku === sku)!;
}
async function customer(page: Page, name: string) {
  return (await apiCall<{ items: Customer[] }>(page, 'GET', `/customers?q=${encodeURIComponent(name)}`)).body.items.find((c) => c.name === name)!;
}
async function waitInvoice(page: Page, id: string) {
  await expect.poll(async () => (await apiCall<{ arca: { status: string } }>(page, 'GET', `/invoices/${id}`)).body.arca.status, { timeout: 15_000 }).toBe('autorizado');
}
const key = () => ({ 'Idempotency-Key': crypto.randomUUID() });
async function post<T>(page: Page, path: string, body: unknown, idem = false) {
  return page.evaluate(
    async ({ path, body, headers }) => {
      const xhr = { 'X-Requested-With': 'XMLHttpRequest' };
      const t = (await fetch('/api/v1/auth/refresh', { method: 'POST', credentials: 'include', headers: xhr }).then((r) => r.json())) as { accessToken: string };
      const r = await fetch(`/api/v1${path}`, { method: 'POST', credentials: 'include', headers: { ...xhr, ...headers, 'Content-Type': 'application/json', Authorization: `Bearer ${t.accessToken}` }, body: JSON.stringify(body) });
      return { status: r.status, body: await r.json().catch(() => null) };
    },
    { path, body, headers: idem ? key() : {} },
  ) as Promise<{ status: number; body: T }>;
}

test('lo que se confirma en una computadora aparece en otra sin recargar en menos de 2 segundos; se ve quién está conectado', async ({ page, browser }) => {
  await login(page, 'julian');
  const other = await browser.newPage({ viewport: page.viewportSize(), isMobile: isMobile(page), hasTouch: isMobile(page) });
  await login(other, 'hernan');
  await other.goto('/pedidos');

  // Presencia: Hernán ve que Julián está conectado.
  if (isMobile(other)) await other.getByRole('button', { name: /^Más/ }).click();
  await expect(other.getByText(/También conectados: .*Julián/).locator('visible=true').first()).toBeVisible();
  if (isMobile(other)) await other.keyboard.press('Escape');

  const c = await customer(page, 'Dr. Esteban Ruiz');
  const p = await product(page, 'BAR-TRI-50');
  const o = await apiCall<{ id: string; number: string }>(page, 'POST', '/orders', { customerId: c.id, items: [{ productId: p.id, variantId: p.variants[0]!.id, qty: 1 }], payment: { method: 'transferencia' } });
  expect(o.status).toBe(201);
  await page.goto('/pedidos');
  const prep = other.getByRole('region', { name: 'En preparación' });
  // En celular el tablero muestra una columna por vez: Hernán mira "En preparación".
  if (isMobile(other)) await other.getByRole('tab', { name: /En preparación/ }).click();
  await expect(page.getByRole('article', { name: `Pedido ${o.body.number}` })).toBeAttached();
  if (isMobile(page)) await page.getByRole('tab', { name: /Nuevos/ }).click();
  const t0 = Date.now();
  await page.getByRole('article', { name: `Pedido ${o.body.number}` }).getByRole('button', { name: 'Confirmar →' }).click();
  await expect(prep.getByRole('article', { name: `Pedido ${o.body.number}` })).toBeAttached({ timeout: 2_000 });
  expect(Date.now() - t0).toBeLessThan(2_000);
  await expectNoHorizontalScroll(other);
  await other.close();
});

test('Inicio: indicadores y "Para atender" con enlace a cada sección', async ({ page }) => {
  await login(page, 'marina');
  const attention = page.getByRole('region', { name: 'Para atender' });
  await expect(attention.locator('.todo-i').first()).toBeVisible();
  await expect(page.getByRole('link', { name: /Pedidos por confirmar/ })).toBeVisible();
  // Cada ítem lleva a su sección (el primero, sea cual sea según lo que dejaron los tests anteriores).
  const first = attention.locator('.todo-i a').first();
  const href = (await first.getAttribute('href'))!;
  await first.click();
  await expect(page).toHaveURL(new URL(href, page.url()).href);
  await expectNoHorizontalScroll(page);
});

test('una devolución facturada genera la nota de crédito y repone el stock de lo marcado', async ({ page }) => {
  await login(page, 'sofia');
  const c = await customer(page, 'Clínica Dental Atlántica SRL');
  const p = await product(page, 'ALG-JEL-450');
  const v = p.variants[0]!;
  // Venta de mostrador en efectivo, facturada A (ya cobrada).
  const sale = await post<{ remitoId: string }>(page, '/pos/checkout', { customerId: c.id, items: [{ productId: p.id, variantId: v.id, qty: 3 }], discountPct: 0, posMethod: 'efectivo', buyerName: '', buyerDocument: '', cashReceivedCents: 100_000_000 }, true);
  expect(sale.status, JSON.stringify(sale.body)).toBe(201);
  const inv = await post<{ id: string }>(page, '/invoices/from-remitos', { customerId: c.id, remitoIds: [sale.body.remitoId], letter: 'A', discountPct: 0, payment: { method: 'cobrado' } }, true);
  expect(inv.status, JSON.stringify(inv.body)).toBe(201);
  await waitInvoice(page, inv.body.id);
  const before = (await product(page, 'ALG-JEL-450')).variants[0]!.stock;

  await page.goto(`/facturacion/remitos/${sale.body.remitoId}`);
  await page.getByRole('button', { name: 'Devolución', exact: true }).locator('visible=true').click();
  const modal = page.getByRole('dialog', { name: 'Devolución' });
  await expect(modal).toContainText('facturado en Factura A');
  await modal.getByLabel(/^Cantidad a devolver de/).fill('2');
  await expect(modal.getByLabel(/vuelve al stock/)).toBeChecked({ checked: false }); // motivo "Falla": no vuelve por defecto
  await modal.getByLabel(/vuelve al stock/).check();
  await expect(modal.getByLabel('Cómo se compensa')).toHaveValue('nota_credito');
  await expect(page.getByRole('button', { name: /Registrar devolución · \$/ })).toBeVisible();
  await expectNoHorizontalScroll(page);
  await page.getByRole('button', { name: /Registrar devolución/ }).click();
  await expect(page.getByRole('status').filter({ hasText: 'Devolución D-' })).toContainText(/NC A \d{4}-/);

  // Repone el stock de lo marcado y la nota de crédito sale con CAE.
  expect((await product(page, 'ALG-JEL-450')).variants[0]!.stock).toBe(before + 2);
  const list = page.getByRole('region', { name: 'Devoluciones de este remito' });
  await expect(list).toContainText('Nota de crédito');
  await expect(list).toContainText('con CAE', { timeout: 15_000 });
});

test('historial de consumo en la ficha del cliente, con períodos y "Repetir"', async ({ page }) => {
  await login(page, 'julian');
  const c = await customer(page, 'Dra. Valeria Sosa');
  await page.goto(`/clientes/${c.id}`);
  const panel = page.getByRole('region', { name: 'Historial de consumo' });
  await expect(panel).toBeVisible();
  await panel.getByRole('button', { name: '12 meses' }).click();
  await expect(panel.getByRole('img', { name: 'Compras por mes' })).toBeVisible();
  await expect(panel.getByText('Total comprado')).toBeVisible();
  await expect(panel.getByRole('button', { name: /^Repetir P-/ }).first()).toBeVisible();
  await expectNoHorizontalScroll(page);
});

test('flujo principal: pedido por WhatsApp → confirmar → tanda → entregar → factura → cobro → devolución', async ({ page }) => {
  await login(page, 'marina');
  const c = await customer(page, isMobile(page) ? 'Consultorio Sonrisas (Dr. Gómez)' : 'Dr. Esteban Ruiz');
  // 1. El cliente pide por WhatsApp.
  expect((await page.request.post(`${SIM}/__sim/inbound`, { data: { from: c.phone.replace(/\D/g, ''), text: '1 caja de guantes M a la cuenta corriente' } })).ok()).toBe(true);
  type O = { id: string; number: string; status: string; version: number; source: string; remitoId: string | null };
  const find = async () => ((await apiCall<O[] | { items: O[] }>(page, 'GET', `/orders?customerId=${c.id}`)).body as O[]).find((x) => x.source === 'whatsapp' && x.status === 'nuevo');
  await expect.poll(async () => !!(await find()), { timeout: 15_000 }).toBe(true);
  const o = (await find())!;
  // 2. Confirmar desde el tablero (puede superar el tope: se autoriza).
  await page.goto('/pedidos');
  if (isMobile(page)) await page.getByRole('tab', { name: /Nuevos/ }).click();
  const card = page.getByRole('article', { name: `Pedido ${o.number}` });
  await card.getByRole('button', { name: 'Confirmar →' }).click();
  // Si supera el tope de cuenta corriente, el admin lo autoriza desde la misma tarjeta.
  const authorize = card.getByRole('button', { name: 'Confirmar igual a cuenta corriente' });
  if (await authorize.isVisible({ timeout: 1_500 }).catch(() => false)) await authorize.click();
  await expect.poll(async () => (await apiCall<O>(page, 'GET', `/orders/${o.id}`)).body.status, { timeout: 10_000 }).toBe('preparando');
  // 3. Tanda y entrega (por la API: lo prueba la Etapa 4 por pantalla).
  const run = await apiCall<{ id: string; version: number }>(page, 'POST', '/delivery-runs', { date: '2030-05-06', windowFrom: '09:00', windowTo: '12:00', capacity: 5 });
  let cur = (await apiCall<O>(page, 'GET', `/orders/${o.id}`)).body;
  expect((await apiCall(page, 'POST', `/orders/${o.id}/dispatch`, { version: cur.version, runId: run.body.id })).status).toBe(201);
  cur = (await apiCall<O>(page, 'GET', `/orders/${o.id}`)).body;
  expect((await apiCall(page, 'POST', `/orders/${o.id}/deliver`, { version: cur.version, receivedBy: 'Recepción' })).status).toBe(201);
  cur = (await apiCall<O>(page, 'GET', `/orders/${o.id}`)).body;
  expect(cur).toMatchObject({ status: 'entregado', remitoId: expect.any(String) });
  // 4. Factura con CAE del simulador de ARCA.
  const inv = await post<{ id: string; totals: { totalCents: number } }>(page, '/invoices/from-remitos', { customerId: c.id, remitoIds: [cur.remitoId], letter: 'A', discountPct: 0, payment: { method: 'cuenta_corriente' } }, true);
  expect(inv.status, JSON.stringify(inv.body)).toBe(201);
  await waitInvoice(page, inv.body.id);
  // 5. Cobro.
  const pay = await post<{ number: string }>(page, '/payments', { customerId: c.id, amountCents: inv.body.totals.totalCents, method: 'transferencia', reference: 'E2E' }, true);
  expect(pay.status, JSON.stringify(pay.body)).toBe(201);
  // 6. Devolución desde la factura, por pantalla.
  await page.goto(`/facturacion/facturas/${inv.body.id}`);
  await page.getByRole('button', { name: 'Devolución', exact: true }).locator('visible=true').click();
  const modal = page.getByRole('dialog', { name: 'Devolución' });
  await modal.getByLabel(/^Cantidad a devolver de/).fill('1');
  await modal.getByLabel('Motivo').selectOption('error_pedido');
  await page.getByRole('button', { name: /Registrar devolución · \$/ }).click();
  await expect(page.getByRole('status').filter({ hasText: 'Devolución D-' })).toContainText(/NC A/);
  await expectNoHorizontalScroll(page);
});
