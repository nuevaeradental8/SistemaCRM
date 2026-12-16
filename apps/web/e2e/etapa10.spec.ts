import { expect, test, type Page } from '@playwright/test';
import { apiCall, expectNoHorizontalScroll, login, PASSWORD } from './helpers';

// Etapa 10 (sección 13): Configuración → Datos y sistema, en escritorio y en celular. El contenedor de respaldos
// es el simulado de e2e-server (hace la copia en ~1 s); la prueba real con Docker está en apps/api (test:docker).

async function confirmPasswordIfAsked(page: Page) {
  const dialog = page.getByRole('dialog', { name: 'Confirmá tu contraseña' });
  if (await dialog.waitFor({ state: 'visible', timeout: 3000 }).then(() => true, () => false)) {
    await dialog.getByLabel('Contraseña').fill(PASSWORD);
    await dialog.getByRole('button', { name: 'Confirmar' }).click();
  }
}
const idle = (page: Page) =>
  expect.poll(async () => (await apiCall<{ status: string }[]>(page, 'GET', '/backups')).body.some((b) => b.status === 'pendiente' || b.status === 'en_curso'), { timeout: 20_000 }).toBe(false);

test('copia ahora con nota: se ve el avance, queda en el historial y se puede bajar; estado del sistema', async ({ page }, info) => {
  await login(page, 'marina');
  await page.goto('/configuracion/datos');
  await expect(page.getByRole('heading', { name: 'Estado del sistema' })).toBeVisible();
  await expect(page.getByText('Conectada')).toBeVisible();
  await expect(page.getByText('Funcionando')).toBeVisible();

  await idle(page);
  const note = `Antes del inventario (${info.project.name})`;
  await page.getByLabel('Nota (opcional)').fill(note);
  await page.getByRole('button', { name: 'Hacer copia ahora' }).click();
  await confirmPasswordIfAsked(page);
  await expect(page.getByText(/Copia de seguridad lista/)).toBeVisible({ timeout: 15_000 });
  const row = page.getByRole('row').filter({ hasText: note });
  await expect(row.getByText('Bien')).toBeVisible();

  const download = page.waitForEvent('download');
  await row.getByRole('button', { name: /Descargar/ }).click();
  await confirmPasswordIfAsked(page);
  expect((await download).suggestedFilename()).toMatch(/^ned-.*-manual-.*\.age$/);
  await expectNoHorizontalScroll(page);
});

test('importación inicial de clientes: vista previa con errores por fila, aplicar y planilla de control', async ({ page }, info) => {
  await login(page, 'marina');
  await page.goto('/configuracion/datos');
  const tag = info.project.name.replace(/\W/g, '').slice(0, 8);
  const ok = `Dra. Importada ${tag}`;
  const csv = (rows: string[]) => ({ name: 'clientes.csv', mimeType: 'text/csv', buffer: Buffer.from(['nombre;condicion_iva;tope', ...rows].join('\n'), 'utf8') });

  await page.getByLabel('Qué importás').selectOption('clientes');
  await page.getByLabel('Archivo CSV').setInputFiles(csv([`${ok};RI;50.000`, `Sin condición ${tag};cualquiera;`]));
  await expect(page.getByText('1 con error')).toBeVisible();
  await expect(page.getByText(/Condición frente al IVA desconocida/)).toBeVisible();
  await expect(page.getByRole('button', { name: /^Aplicar/ })).toBeDisabled();
  await expectNoHorizontalScroll(page);

  await page.getByLabel('Archivo CSV').setInputFiles(csv([`${ok};RI;50.000`]));
  await expect(page.getByText('1 para aplicar')).toBeVisible();
  await idle(page);
  await page.getByRole('button', { name: 'Aplicar 1 filas' }).click();
  await confirmPasswordIfAsked(page);
  await expect(page.getByText(/^Aplicada /)).toBeVisible({ timeout: 20_000 });
  const found = (await apiCall<{ items: { name: string; creditLimitCents: number }[] }>(page, 'GET', `/customers?q=${encodeURIComponent(ok)}`)).body.items;
  expect(found.map((c) => c.name)).toEqual([ok]);

  await page.getByRole('button', { name: 'Planilla de control' }).click();
  const dialog = page.getByRole('dialog', { name: 'Planilla de control' });
  await expect(dialog.getByText('Suma de saldos')).toBeVisible();
  const download = page.waitForEvent('download');
  await dialog.getByRole('button', { name: 'Bajar planilla para firmar' }).click();
  expect((await download).suggestedFilename()).toBe('planilla-de-control.csv');
  await expectNoHorizontalScroll(page);
});

test('exportaciones: stock en CSV y libro IVA del mes', async ({ page }) => {
  await login(page, 'marina');
  await page.goto('/configuracion/datos');
  let download = page.waitForEvent('download');
  await page.getByRole('button', { name: 'Stock por variante' }).click();
  expect((await download).suggestedFilename()).toMatch(/^stock-\d{4}-\d{2}-\d{2}\.csv$/);
  download = page.waitForEvent('download');
  await page.getByRole('button', { name: 'Libro IVA ventas · comprobantes' }).click();
  expect((await download).suggestedFilename()).toMatch(/^LIBRO_IVA_DIGITAL_VENTAS_CBTE_\d{6}\.txt$/);
});

test('ventas no ve Datos y sistema', async ({ page }) => {
  await login(page, 'julian');
  expect((await apiCall(page, 'GET', '/system/status')).status).toBe(403);
  expect((await apiCall(page, 'POST', '/backups', {})).status).toBe(403);
});
