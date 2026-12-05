import { expect, test, type Page } from '@playwright/test';
import { expectNoHorizontalScroll, isMobile, login, PASSWORD } from './helpers';

// Criterios de aceptación de la Etapa 2 (sección 13), en escritorio y en celular.

const PAMPA = 'Pampa Insumos Dentales SRL';

// Mismo cálculo que applyPriceRule (shared), para +10% con redondeo a $100. Los decimales del campo van con coma.
const parseARS = (s: string) => Math.round(Number(s.replace(/\./g, '').replace(',', '.')) * 100);
const plus10Round100 = (cents: number) => Math.max(100, Math.round((cents * 1.1) / 10_000) * 10_000);

async function confirmPasswordIfAsked(page: Page) {
  const dialog = page.getByRole('dialog', { name: 'Confirmá tu contraseña' });
  const asked = await dialog
    .waitFor({ state: 'visible', timeout: 3000 })
    .then(() => true)
    .catch(() => false);
  if (asked) {
    await dialog.getByLabel('Contraseña').fill(PASSWORD);
    await dialog.getByRole('button', { name: 'Confirmar' }).click();
  }
}

/** Precio en centavos que muestra el campo editable de un producto. */
const priceOf = async (page: Page, name: string) => parseARS(await page.getByLabel(`Precio de ${name}`).inputValue());

async function filterByDistributor(page: Page, name: string) {
  if (isMobile(page)) {
    await page.getByRole('button', { name: /^Filtros/ }).click();
    const sheet = page.getByRole('dialog', { name: 'Filtros' });
    await sheet.getByLabel('Distribuidor').selectOption({ label: name });
    await sheet.getByRole('button', { name: /^Ver/ }).click();
  } else {
    await page.locator('.panel-h.filters').getByLabel('Distribuidor').selectOption({ label: name });
  }
}

test('cambio masivo +10% filtrado por distribuidor: afecta solo esos productos y queda en el historial', async ({ page }) => {
  await login(page, 'marina');
  await page.goto('/inventario/productos');
  const others = await priceOf(page, 'Guantes de nitrilo sin polvo'); // de otro distribuidor
  await filterByDistributor(page, PAMPA);
  await expect(page.getByRole('button', { name: 'Modificar precios de estos 3' })).toBeVisible();
  const names = ['Resina Filtek Z350 XT jeringa 4 g', 'Fresas diamantadas FG', 'Ionómero vítreo restaurador'];
  const before = Object.fromEntries(await Promise.all(names.map(async (n) => [n, await priceOf(page, n)] as const)));

  await page.getByRole('button', { name: 'Modificar precios de estos 3' }).click();
  const modal = page.getByRole('dialog', { name: 'Modificar precios' });
  await expect(modal).toContainText(`distribuidor ${PAMPA}`);
  await modal.getByLabel('Porcentaje').fill('10');
  await modal.getByLabel('Redondeo').selectOption('100');
  await expect(modal.getByRole('button', { name: 'Aplicar a 3 productos' })).toBeEnabled();
  await modal.getByRole('button', { name: 'Aplicar a 3 productos' }).click();
  await confirmPasswordIfAsked(page);
  await expect(page.getByRole('status')).toContainText('Precios actualizados en 3 productos');

  for (const n of names) {
    const expected = plus10Round100(before[n]!);
    await expect.poll(() => priceOf(page, n)).toBe(expected);
  }
  // El resto del catálogo no cambió.
  await filterByDistributor(page, 'Todos');
  expect(await priceOf(page, 'Guantes de nitrilo sin polvo')).toBe(others);
  // Historial.
  await expect(page.getByRole('heading', { name: 'Historial de cambios de precio' }).locator('..').locator('..')).toContainText('Aumento 10% (redondeo a $100)');
  await expectNoHorizontalScroll(page);
});

test('Consultar precio funciona desde cualquier pantalla', async ({ page }) => {
  await login(page, 'julian');
  for (const path of ['/inicio', '/inventario/distribuidores', '/cuenta']) {
    await page.goto(path);
    await expect(page.locator('main')).toBeVisible();
    if (isMobile(page)) await page.getByRole('button', { name: 'Consultar precio' }).click();
    else await page.keyboard.press('F2');
    const dialog = page.getByRole('dialog', { name: 'Consultar precio' });
    await expect(dialog).toBeVisible();
    await dialog.getByLabel('Buscar producto').fill('carticaina');
    await expect(dialog).toContainText('Carticaína 4% c/ epinefrina');
    await expect(dialog).toContainText('1:100.000');
    await expectNoHorizontalScroll(page);
    await page.keyboard.press('Escape');
    await expect(dialog).toBeHidden();
  }
});

test('alta de producto con variantes y stock inicial', async ({ page }) => {
  await login(page, 'hernan'); // depósito puede dar de alta productos
  await page.goto('/inventario/productos');
  await page.getByRole('button', { name: 'Nuevo producto' }).locator('visible=true').first().click();
  const modal = page.getByRole('dialog', { name: 'Nuevo producto' });
  const sku = `E2E-${Date.now() % 1_000_000}`;
  await modal.getByLabel('Nombre', { exact: true }).fill(`Hipoclorito E2E ${sku}`);
  await modal.getByLabel('SKU').fill(sku);
  await modal.getByLabel('Categoría').fill('endodoncia');
  await modal.getByLabel('Precio de lista sin IVA (ARS)').fill('6.500');
  await modal.getByLabel('Nombre de la variante 1').fill('1 L');
  await modal.getByLabel('Stock inicial').fill('24');
  await modal.getByRole('button', { name: '+ Agregar variante' }).click();
  await modal.getByLabel('Nombre de la variante 2').fill('5 L');
  await modal.getByLabel('Stock inicial').nth(1).fill('6');
  await modal.getByRole('button', { name: 'Agregar al catálogo' }).click();
  await expect(page.getByRole('status')).toContainText('agregado al catálogo');

  await page.goto('/inventario/productos');
  if (isMobile(page)) {
    await page.getByRole('button', { name: /^Filtros/ }).click();
    await page.getByRole('dialog', { name: 'Filtros' }).getByLabel('Buscar').fill(sku);
    await page.getByRole('dialog', { name: 'Filtros' }).getByRole('button', { name: /^Ver/ }).click();
  } else {
    await page.locator('.panel-h.filters').getByLabel('Buscar').fill(sku);
  }
  await expect(page.locator('main')).toContainText('1 L: 24');
  await expect(page.locator('main')).toContainText('5 L: 6');
  // Depósito no edita precios: se muestran como texto.
  await expect(page.getByLabel(`Precio de Hipoclorito E2E ${sku}`)).toHaveCount(0);
  await expect(page.locator('main')).toContainText('$ 6.500,00');
});

test('carga de catálogo CSV con vista previa', async ({ page }) => {
  await login(page, 'marina');
  await page.goto('/inventario/productos');
  await page.getByRole('button', { name: 'Cargar catálogo' }).click();
  const modal = page.getByRole('dialog', { name: 'Cargar catálogo' });
  await modal.getByLabel('Distribuidor de la lista').selectOption({ label: 'Descartables del Atlántico' });
  await modal.getByRole('button', { name: 'Usar CSV de ejemplo' }).click();
  await expect(modal).toContainText('Hipoclorito de sodio 2.5% 1 L');
  await expect(modal).toContainText('Eyectores descartables');
  await modal.getByRole('button', { name: /Importar catálogo/ }).click();
  await confirmPasswordIfAsked(page);
  await expect(page.getByRole('status')).toContainText('Catálogo importado');
  await expectNoHorizontalScroll(page);
});

test('un cambio de precio en una computadora aparece en otra sin recargar', async ({ browser, page }) => {
  await login(page, 'marina');
  await page.goto('/inventario/productos');
  const name = 'Barbijo triple capa con elástico';
  const ctx2 = await browser.newContext({ baseURL: 'http://localhost:4173', viewport: { width: 1280, height: 800 } });
  const other = await ctx2.newPage();
  await login(other, 'marina');
  await other.goto('/inventario/productos');
  const current = await priceOf(other, name);
  const next = current + 1000;
  const input = other.getByLabel(`Precio de ${name}`);
  await input.fill((next / 100).toFixed(2).replace('.', ','));
  await input.press('Enter');
  await expect(other.getByRole('status')).toContainText(`Precio de ${name}`);
  await expect.poll(() => priceOf(page, name), { timeout: 5000 }).toBe(next);
  await ctx2.close();
});

test('Distribuidores: ficha con condiciones y productos que provee', async ({ page }) => {
  await login(page, 'sofia');
  await page.goto('/inventario/distribuidores');
  await page.getByRole('button', { name: /Endo Sur Importaciones/ }).click();
  await expect(page.locator('main')).toContainText('Contado');
  await expect(page.locator('main')).toContainText('Limas K manuales 21 mm');
  // Ventas no edita distribuidores.
  await expect(page.getByRole('button', { name: 'Editar' })).toHaveCount(0);
  await expectNoHorizontalScroll(page);
});
