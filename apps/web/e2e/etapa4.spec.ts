import { expect, test, type Page } from '@playwright/test';
import { apiCall, expectNoHorizontalScroll, login } from './helpers';

// Criterios de aceptación de la Etapa 4 (sección 13), en escritorio y en celular:
// - un cambio de precio de lista no altera pedidos ni presupuestos existentes;
// - un presupuesto vencido se actualiza a precios de hoy;
// - el flujo confirmar → tanda → entrega (con cobro contra reembolso) funciona, y el repartidor solo ve sus tandas.
// "Dos confirmaciones simultáneas sobre la última unidad" se prueba en apps/api/test/orders.int.spec.ts.

const visible = (page: Page, name: string) => page.getByRole('button', { name, exact: true }).locator('visible=true').first();

/** Sube un 10% el precio de lista del producto (por la API: la pantalla de precios es de la Etapa 2). */
async function raisePrice(page: Page, sku: string) {
  const list = await apiCall<{ items: { id: string; sku: string; priceCents: number; version: number }[] }>(page, 'GET', `/products?q=${sku}`);
  const p = list.body.items.find((x) => x.sku === sku)!;
  const r = await apiCall(page, 'PATCH', `/products/${p.id}/price`, { priceCents: Math.round((p.priceCents * 1.1) / 100) * 100, version: p.version });
  expect(r.status).toBe(200);
}

async function addProduct(page: Page, dialog: ReturnType<Page['getByRole']>, search: string, variantLabel: string) {
  await dialog.getByLabel('Buscar producto').fill(search);
  await dialog.getByRole('button', { name: `Agregar ${variantLabel}` }).click();
  await dialog.getByRole('button', { name: 'Listo' }).click();
}

const toastNumber = async (page: Page, re: RegExp) => {
  const status = page.getByRole('status');
  await expect(status).toContainText(re);
  return (await status.innerText()).match(re)![1]!;
};

test('un cambio de precio de lista no altera pedidos ni presupuestos; un presupuesto se actualiza a precios de hoy', async ({ page }) => {
  await login(page, 'marina');

  // Pedido cargado con el editor.
  await page.goto('/pedidos');
  await visible(page, 'Cargar pedido').click();
  let dialog = page.getByRole('dialog', { name: 'Cargar pedido' });
  await dialog.getByLabel('Cliente').selectOption({ label: 'Dr. Esteban Ruiz' });
  await addProduct(page, dialog, 'barbijo', 'Barbijo triple capa con elástico Blanco');
  await dialog.getByRole('button', { name: 'Sumar Barbijo triple capa con elástico' }).click();
  await expect(dialog.getByLabel('Cantidad de Barbijo triple capa con elástico Blanco')).toHaveValue('2');
  await dialog.getByRole('button', { name: 'Crear pedido' }).click();
  const order = await toastNumber(page, /Pedido (P-\d+) creado/);
  const card = page.getByRole('article', { name: `Pedido ${order}` });
  const before = await card.locator('.bot b').innerText();

  await raisePrice(page, 'BAR-TRI-50');
  await page.reload();
  await expect(card.locator('.bot b')).toHaveText(before);

  // Presupuesto: queda con su precio y muestra "precios viejos" con el total de hoy.
  await page.goto('/pedidos/presupuestos');
  await visible(page, 'Nuevo presupuesto').click();
  dialog = page.getByRole('dialog', { name: 'Nuevo presupuesto' });
  await dialog.getByLabel('Cliente').selectOption({ label: 'Dr. Esteban Ruiz' });
  await addProduct(page, dialog, 'barbijo', 'Barbijo triple capa con elástico Blanco');
  await dialog.getByRole('button', { name: 'Guardar presupuesto' }).click();
  const quote = await toastNumber(page, /Presupuesto (PR-\d+) guardado/);
  const detail = page.getByRole('region', { name: `Presupuesto ${quote}` });
  const total = detail.locator('.totals .big span').last();
  const quoted = await total.innerText();

  await raisePrice(page, 'BAR-TRI-50');
  await page.reload();
  await expect(detail.getByText('Los precios cambiaron')).toBeVisible();
  await expect(total).toHaveText(quoted);
  await detail.getByRole('button', { name: 'Actualizar a precios actuales' }).click();
  await expect(page.getByRole('status')).toContainText(`${quote} actualizado a precios de hoy`);
  await expect(detail.getByText('Los precios cambiaron')).toBeHidden();
  await expect(total).not.toHaveText(quoted);
  await expectNoHorizontalScroll(page);
});

test('un presupuesto vencido se actualiza a precios de hoy y se renueva', async ({ page }) => {
  await login(page, 'julian');
  await page.goto('/pedidos/presupuestos');
  await page.getByRole('button', { name: 'Vencidos', exact: true }).click();
  await page.locator('.list-pick button').first().click();
  const detail = page.getByRole('region', { name: /^Presupuesto PR-/ });
  await expect(detail.locator('.pill', { hasText: 'Vencido' })).toBeVisible();
  const today = await detail.getByText('Con la lista de hoy el total sería').locator('b').innerText();
  await detail.getByRole('button', { name: 'Actualizar precios y renovar' }).click();
  await expect(page.getByRole('status')).toContainText('actualizado a precios de hoy');
  await expect(detail.locator('.pill', { hasText: 'Borrador' })).toBeVisible();
  await expect(detail.locator('.totals .big span').last()).toHaveText(today);
  await expect(detail.getByRole('button', { name: 'Crear pedido' })).toBeVisible();
  await expectNoHorizontalScroll(page);
});

test('confirmar, pasar a tanda y entregar con cobro contra reembolso; el repartidor solo ve sus tandas', async ({ page }) => {
  await login(page, 'marina');
  // Preparación por la API: un pedido nuevo contra reembolso y una tanda de Cristian.
  const customers = await apiCall<{ items: { id: string; name: string }[] }>(page, 'GET', '/customers?q=Ferreyra');
  const products = await apiCall<{ items: { id: string; sku: string; variants: { id: string; name: string }[] }[] }>(page, 'GET', '/products?q=ALG-JEL-450');
  const alg = products.body.items.find((p) => p.sku === 'ALG-JEL-450')!;
  const created = await apiCall<{ id: string; number: string }>(page, 'POST', '/orders', {
    customerId: customers.body.items[0]!.id,
    items: [{ productId: alg.id, variantId: alg.variants.find((v) => v.name === 'Normal')!.id, qty: 1 }],
    payment: { method: 'contra_reembolso' },
  });
  expect(created.status).toBe(201);
  const num = created.body.number;
  const drivers = await apiCall<{ id: string; name: string }[]>(page, 'GET', '/delivery-runs/drivers');
  const cristian = drivers.body.find((d) => d.name === 'Cristian')!;
  const run = await apiCall<{ id: string }>(page, 'POST', '/delivery-runs', { date: '2030-03-04', windowFrom: '09:00', windowTo: '12:00', capacity: 5, driverUserId: cristian.id });
  expect(run.status).toBe(201);

  // Confirmar desde el tablero (descuenta stock).
  await page.goto('/pedidos');
  const card = page.getByRole('article', { name: `Pedido ${num}` });
  await card.getByRole('button', { name: 'Confirmar →' }).click();
  await expect(page.getByRole('status')).toContainText(`${num} confirmado`);
  const cur = await apiCall<{ version: number; status: string }>(page, 'GET', `/orders/${created.body.id}`);
  expect(cur.body.status).toBe('preparando');
  expect((await apiCall(page, 'POST', `/orders/${created.body.id}/dispatch`, { version: cur.body.version, runId: run.body.id })).status).toBe(201);

  // El repartidor: ve su tanda (y no las de Hernán), registra la salida y la entrega con el cobro.
  await page.context().clearCookies();
  await login(page, 'cristian');
  await page.goto('/pedidos');
  await expect(page).toHaveURL(/\/tandas$/);
  await expect(page.getByText('Repartidor: Hernán')).toHaveCount(0);
  const tanda = page.getByRole('region', { name: /^Tanda / }).filter({ has: page.getByLabel(`Entrega de ${num}`) });
  await expect(tanda).toContainText('A cobrar contra reembolso');
  await tanda.getByRole('button', { name: /Registrar salida/ }).click();
  await expect(tanda.getByText(/Salió a las/)).toBeVisible();
  const row = tanda.getByLabel(`Entrega de ${num}`);
  await row.getByLabel(`Medio de cobro de ${num}`).selectOption('efectivo');
  await row.getByLabel(`Quién recibió ${num}`).fill('Recepción');
  await row.getByRole('button', { name: 'Entregado' }).click();
  await expect(page.getByRole('status')).toContainText(`${num} entregado`);
  await expect(page.getByRole('status')).toContainText('cobrado');
  await expect(page.getByLabel(`Entrega de ${num}`)).toHaveCount(0);
  await expectNoHorizontalScroll(page);
});
