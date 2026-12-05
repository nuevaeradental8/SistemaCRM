import { expect, type Page } from '@playwright/test';

// Mismos datos que apps/api/test/e2e-server.ts (base en memoria, solo para E2E).
export const PASSWORD = 'frase-de-prueba-e2e';
export const USERS = {
  marina: { email: 'marina@ejemplo.test', name: 'Marina', role: 'Administración' },
  julian: { email: 'julian@ejemplo.test', name: 'Julián', role: 'Ventas' },
  sofia: { email: 'sofia@ejemplo.test', name: 'Sofía', role: 'Ventas' },
  hernan: { email: 'hernan@ejemplo.test', name: 'Hernán', role: 'Depósito' },
} as const;

export const isMobile = (page: Page) => (page.viewportSize()?.width ?? 1280) < 640;

export async function login(page: Page, user: keyof typeof USERS) {
  await page.goto('/login');
  await page.getByLabel('Email').fill(USERS[user].email);
  await page.getByLabel('Contraseña').fill(PASSWORD);
  await page.getByRole('button', { name: 'Entrar', exact: true }).click();
  await expect(page).toHaveURL(/\/inicio$/);
}

/** El botón del usuario: en escritorio está en el menú lateral; en celular, el avatar del encabezado. */
export const userButton = (page: Page, user: keyof typeof USERS) =>
  page.getByRole('button', { name: `Usuario: ${USERS[user].name}` }).locator('visible=true');

/** Prohibido el scroll horizontal de la página (12.4.4). */
export async function expectNoHorizontalScroll(page: Page) {
  const { sw, iw } = await page.evaluate(() => ({ sw: document.scrollingElement!.scrollWidth, iw: window.innerWidth }));
  expect(sw).toBeLessThanOrEqual(iw);
}
