import { expect, test, type Page } from '@playwright/test';
import { expectNoHorizontalScroll, isMobile, login } from './helpers';

// Criterios de aceptación de la Etapa 3 (sección 13), en escritorio y en celular:
// cobro, nota de crédito y monto pendiente se reflejan en el libro con saldo acumulado correcto; el tope se respeta.

async function newCustomer(page: Page) {
  const name = `Od. E2E ${Date.now() % 1_000_000}`;
  await page.goto('/clientes');
  await page.getByRole('button', { name: 'Nuevo cliente' }).locator('visible=true').first().click();
  const modal = page.getByRole('dialog', { name: 'Nuevo cliente' });
  await modal.getByLabel('Nombre o razón social').fill(name);
  await modal.getByLabel('WhatsApp').fill(`+54 9 223 ${String(Date.now()).slice(-7)}`);
  await modal.getByRole('button', { name: 'Agregar cliente' }).click();
  await expect(page.getByRole('status')).toContainText(`Cliente ${name} agregado`);
  await expect(page.getByRole('heading', { name })).toBeVisible();
  return name;
}

async function setLimit(page: Page, pesos: string) {
  await page.getByRole('button', { name: 'Cambiar tope' }).click();
  const modal = page.getByRole('dialog', { name: 'Tope de cuenta corriente' });
  await modal.getByLabel('Tope de venta en cuenta corriente (ARS)').fill(pesos);
  await modal.getByRole('button', { name: 'Guardar tope' }).click();
  await expect(modal).toBeHidden();
}

async function manual(page: Page, kind: 'Monto pendiente' | 'Descuento' | 'Acreditación', pesos: string, concept: string) {
  await page.getByRole('button', { name: 'Movimiento manual' }).click();
  const modal = page.getByRole('dialog', { name: 'Movimiento manual' });
  await modal.getByRole('button', { name: kind, exact: true }).click();
  await modal.getByLabel('Concepto').fill(concept);
  await modal.getByLabel('Monto (ARS)').fill(pesos);
  await modal.getByRole('button', { name: 'Registrar', exact: true }).click();
  return modal;
}

const ledger = (page: Page) => page.locator('section', { has: page.getByRole('heading', { name: 'Cuenta corriente' }) });
const balances = (page: Page) => ledger(page).locator('td[data-label="Saldo"]').allInnerTexts();

test('cobro, nota de crédito y monto pendiente quedan en el libro con el saldo acumulado; el tope se respeta', async ({ page }) => {
  await login(page, 'marina');
  await newCustomer(page);
  await setLimit(page, '100.000');

  // Monto pendiente.
  let modal = await manual(page, 'Monto pendiente', '60.000', 'Saldo anterior');
  await expect(modal).toBeHidden();
  await expect(page.getByRole('status')).toContainText('saldo $ 60.000,00');

  // Cobro.
  await page.getByRole('button', { name: 'Registrar cobro' }).click();
  const pay = page.getByRole('dialog', { name: 'Registrar cobro' });
  await pay.getByLabel('Monto (ARS)').fill('20.000');
  await pay.getByLabel('Referencia').fill('Op 4471');
  await pay.getByRole('button', { name: 'Registrar cobro' }).click();
  await expect(page.getByRole('status')).toContainText('saldo $ 40.000,00');

  // Nota de crédito (acreditación).
  modal = await manual(page, 'Acreditación', '5.000', 'Devolución');
  await expect(modal).toBeHidden();
  await expect.poll(() => balances(page)).toEqual(['$ 35.000,00', '$ 40.000,00', '$ 60.000,00']);
  await expect(ledger(page)).toContainText('Cobro RC-');
  await expect(ledger(page)).toContainText('Nota de crédito NCI-');
  await expect(ledger(page)).toContainText('Nota de débito NDI-');

  // Tope: 35.000 + 80.000 supera 100.000 → pide autorización; Marina (admin) autoriza.
  modal = await manual(page, 'Monto pendiente', '80.000', 'Flete');
  await expect(modal.getByRole('alert')).toContainText('Excede por $ 15.000,00');
  await modal.getByRole('button', { name: 'Autorizar y registrar' }).click();
  await expect(modal).toBeHidden();
  await expect(page.locator('main')).toContainText('Supera el tope por $ 15.000,00');
  await expectNoHorizontalScroll(page);
});

test('ventas no puede superar el tope ni cambiarlo', async ({ page }) => {
  await login(page, 'julian');
  await page.goto('/clientes');
  await page.getByRole('button', { name: /Dr\. Esteban Ruiz/ }).click();
  await expect(page.getByRole('heading', { name: 'Dr. Esteban Ruiz' })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Cambiar tope' })).toHaveCount(0);
  const modal = await manual(page, 'Monto pendiente', '500.000', 'Prueba de tope');
  await expect(modal.getByRole('alert')).toContainText('Supera el tope de cuenta corriente');
  await expect(modal.getByRole('button', { name: 'Autorizar y registrar' })).toHaveCount(0);
  await expectNoHorizontalScroll(page);
});

test('Cobranzas y ajustes: clientes con saldo, cobros recibidos e historial', async ({ page }) => {
  await login(page, 'sofia');
  await page.goto('/facturacion/cobranzas');
  await expect(page.locator('main')).toContainText('Clínica Dental Atlántica SRL');
  await expect(page.locator('main')).toContainText('Supera tope');
  await expect(page.locator('main')).toContainText('Vencida'); // Od. Lucía Ferreyra
  await expect(page.locator('main')).toContainText('Cheque Galicia 4471');
  await expectNoHorizontalScroll(page);
  await page.goto('/facturacion/manual');
  await expect(page.locator('main')).toContainText('Bonificación por volumen');
  // Ventas no anula ajustes (las devoluciones de la misma página sí, con returns.create).
  const history = page.locator('section', { has: page.getByRole('heading', { name: 'Historial de ajustes' }) });
  await expect(history).toContainText('Bonificación por volumen');
  await expect(history.getByRole('button', { name: /^Anular/ })).toHaveCount(0);
  await expectNoHorizontalScroll(page);
});

test('en celular la ficha se abre en su propia pantalla', async ({ page }) => {
  test.skip(!isMobile(page), 'solo celular');
  await login(page, 'sofia');
  await page.goto('/clientes');
  await page.getByRole('button', { name: /Consultorio Sonrisas/ }).click();
  await expect(page).toHaveURL(/\/clientes\/[a-f0-9]{24}$/);
  await expect(page.getByRole('searchbox', { name: 'Buscar cliente' })).toBeHidden();
  await page.getByRole('link', { name: '‹ Clientes' }).click();
  await expect(page.getByRole('searchbox', { name: 'Buscar cliente' })).toBeVisible();
  await expectNoHorizontalScroll(page);
});
