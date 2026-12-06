import { expect, test, type Page } from '@playwright/test';
import { apiCall, expectNoHorizontalScroll, isMobile, login } from './helpers';

// Criterio de aceptación de la Etapa 7 (sección 13), en escritorio y en celular, con el lector de comprobantes
// simulado del servidor de E2E (LLM_PROVIDER=fake: devuelve un remito de Descartables del Atlántico):
// una foto de remito de proveedor genera una propuesta revisable; al confirmar, sube el stock y se cierra el pedido vinculado.

// PNG real de 1×1 (el navegador lo achica y lo convierte a WebP antes de subirlo).
const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==', 'base64');

type Prod = { id: string; sku: string; variants: { id: string; name: string; stock: number }[] };
async function variant(page: Page, sku: string, name: string) {
  const p = (await apiCall<{ items: Prod[] }>(page, 'GET', `/products?q=${encodeURIComponent(sku)}`)).body.items.find((x) => x.sku === sku)!;
  return { productId: p.id, ...p.variants.find((v) => v.name === name)! };
}
const d02 = async (page: Page) => (await apiCall<{ id: string; name: string }[]>(page, 'GET', '/distributors')).body.find((d) => d.name === 'Descartables del Atlántico')!.id;

test('una foto de remito genera una propuesta revisable; al confirmar sube el stock y se cierra el pedido vinculado', async ({ page }) => {
  await login(page, 'hernan');
  const [gm, bc, xs] = [await variant(page, 'GUA-NIT-100', 'M'), await variant(page, 'BAR-TRI-50', 'Celeste'), await variant(page, 'GUA-NIT-100', 'XS')];
  const po = await apiCall<{ id: string; number: string }>(page, 'POST', '/purchase-orders', {
    distributorId: await d02(page),
    items: [
      { productId: gm.productId, variantId: gm.id, qty: 10 },
      { productId: bc.productId, variantId: bc.id, qty: 5 },
    ],
    sentVia: 'whatsapp',
  });
  expect(po.status).toBe(201);

  await page.goto('/inventario/reposicion');
  await page.getByRole('button', { name: 'Cargar mercadería' }).locator('visible=true').first().click();
  const modal = page.getByRole('dialog', { name: 'Cargar mercadería' });
  await modal.getByLabel('Archivo del comprobante').setInputFiles({ name: 'remito.png', mimeType: 'image/png', buffer: PNG });

  // Propuesta revisable.
  await expect(modal).toContainText('Leído del comprobante de Descartables del Atlántico');
  await expect(modal.getByRole('combobox', { name: 'Distribuidor', exact: true })).toHaveValue(/[a-f0-9]{24}/);
  await expect(modal.getByRole('textbox', { name: 'Número', exact: true })).toHaveValue(/^0002-\d{8}$/);
  await expect(modal.getByRole('combobox', { name: 'Pedido a distribuidor' })).toHaveValue(po.body.id);
  await expect(modal.getByRole('listitem')).toHaveCount(3);
  // El renglón que no está en el catálogo queda resaltado y no deja confirmar (la primera vez; después se recuerda el código).
  const unassigned = modal.getByRole('listitem', { name: 'Renglón 3 sin asignar' });
  if (await unassigned.count()) {
    await expect(modal.getByRole('button', { name: 'Asigná 1 renglón' })).toBeDisabled();
    await unassigned.getByRole('button', { name: 'Asignar producto' }).click();
    await unassigned.getByLabel('Buscar producto del catálogo').fill('guantes');
    await unassigned.getByRole('button', { name: 'Asignar Guantes de nitrilo sin polvo XS' }).click();
  }
  await expect(modal.getByRole('listitem', { name: /sin asignar/ })).toHaveCount(0);
  await expectNoHorizontalScroll(page);
  await modal.getByRole('button', { name: 'Confirmar ingreso' }).click();
  await expect(page.getByRole('status').filter({ hasText: 'ingresado' })).toContainText(`ingresado · 17 unidades · ${po.body.number} recibido completo`);

  // Sube el stock y se cierra el pedido vinculado.
  expect((await variant(page, 'GUA-NIT-100', 'M')).stock).toBe(gm.stock + 10);
  expect((await variant(page, 'BAR-TRI-50', 'Celeste')).stock).toBe(bc.stock + 5);
  expect((await variant(page, 'GUA-NIT-100', 'XS')).stock).toBe(xs.stock + 2);
  expect((await apiCall<{ status: string; pending: number }>(page, 'GET', `/purchase-orders/${po.body.id}`)).body).toMatchObject({ status: 'recibido', pending: 0 });
  const orders = page.getByRole('region', { name: 'Pedidos a distribuidores' });
  await expect(orders.getByRole('row', { name: po.body.number })).toContainText('Recibido');
  await expect(page.getByRole('region', { name: 'Ingresos de mercadería' })).toContainText('Leído del comprobante');
  await expectNoHorizontalScroll(page);
});

test('la lista de reposición registra el pedido y lo deja en camino', async ({ page }) => {
  await login(page, 'hernan');
  await page.goto('/inventario/reposicion');
  const group = page.getByRole('region', { name: 'Reposición de Endo Sur Importaciones' });
  await expect(group).toBeVisible();
  const row = group.getByRole('row', { name: /Limas K manuales 21 mm.*#08/ });
  await expect(row).toContainText('Sin stock');
  const toOrder = row.getByLabel('A pedir de Limas K manuales 21 mm #08');
  await toOrder.fill('6');
  const register = group.getByRole('button', { name: /^Registrar pedido/ });
  await register.click();
  await expect(page.getByRole('status').filter({ hasText: 'registrado' })).toContainText(/OC-\d{4} registrado a Endo Sur Importaciones/);
  await expect(row.locator('td[data-label="En camino"]')).not.toHaveText('—');
  await expectNoHorizontalScroll(page);
  // El PDF del pedido.
  const orders = page.getByRole('region', { name: 'Pedidos a distribuidores' });
  const download = page.waitForEvent('download');
  await orders.getByRole('row', { name: /Endo Sur Importaciones/ }).first().getByRole('button', { name: 'PDF' }).click();
  expect((await download).suggestedFilename()).toMatch(/^Pedido-OC-\d{4}\.pdf$/);
});

test('ventas ve la lista de reposición pero no registra pedidos ni carga mercadería', async ({ page }) => {
  await login(page, 'sofia');
  await page.goto('/inventario/reposicion');
  await expect(page.getByRole('region', { name: /^Reposición de/ }).first()).toBeVisible();
  await expect(page.getByRole('button', { name: /^Registrar pedido/ })).toHaveCount(0);
  await expect(page.getByRole('button', { name: 'Cargar mercadería' })).toHaveCount(0);
  if (isMobile(page)) await expectNoHorizontalScroll(page);
});
