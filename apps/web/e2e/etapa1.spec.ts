import { expect, test } from '@playwright/test';
import { expectNoHorizontalScroll, isMobile, login, userButton, USERS } from './helpers';

// Criterios de aceptación de la Etapa 1 (sección 13), en escritorio y en celular.

test.describe('login y usuario', () => {
  for (const key of Object.keys(USERS) as (keyof typeof USERS)[]) {
    test(`entra ${USERS[key].name} y el menú muestra su usuario`, async ({ page }) => {
      await login(page, key);
      await expect(userButton(page, key)).toBeVisible();
      if (!isMobile(page)) await expect(page.getByRole('complementary')).toContainText(USERS[key].role);
      await expectNoHorizontalScroll(page);
    });
  }

  test('contraseña incorrecta muestra un mensaje genérico', async ({ page }) => {
    await page.goto('/login');
    await page.getByLabel('Email').fill(USERS.sofia.email);
    await page.getByLabel('Contraseña').fill('no-es-la-contraseña');
    await page.getByRole('button', { name: 'Entrar', exact: true }).click();
    await expect(page.getByRole('alert')).toHaveText('Email o contraseña incorrectos');
  });

  test('el cambio de color persiste al recargar', async ({ page }) => {
    await login(page, 'julian');
    await userButton(page, 'julian').click();
    await page.getByRole('button', { name: 'Bordó' }).click();
    await expect(page.locator('html')).toHaveAttribute('data-accent', 'bordo');
    await page.getByRole('button', { name: 'Listo' }).click();
    await page.reload();
    await expect(userButton(page, 'julian')).toBeVisible();
    await expect(page.locator('html')).toHaveAttribute('data-accent', 'bordo');
    // Se deja como estaba para la próxima corrida.
    await userButton(page, 'julian').click();
    await page.getByRole('button', { name: 'Petróleo' }).click();
    await expect(page.locator('html')).toHaveAttribute('data-accent', 'petroleo');
  });

  test('sin sesión, las pantallas internas llevan al login', async ({ page }) => {
    await page.goto('/configuracion/negocio');
    await expect(page).toHaveURL(/\/login$/);
  });

  test('ventas no ve Configuración', async ({ page }) => {
    await login(page, 'sofia');
    await page.goto('/configuracion/negocio');
    await expect(page).toHaveURL(/\/inicio$/);
  });
});

test.describe('navegación', () => {
  test('menú según el rol, sin scroll horizontal', async ({ page }) => {
    await login(page, 'hernan');
    if (isMobile(page)) {
      const bar = page.getByRole('navigation', { name: 'Accesos' });
      await expect(bar).toBeVisible();
      // Depósito no vende en mostrador: la barra prioriza "Mi tanda".
      await expect(bar.getByRole('link', { name: 'Mi tanda' })).toBeVisible();
      await expect(bar.getByRole('link', { name: 'Mostrador' })).toHaveCount(0);
      await bar.getByRole('button', { name: 'Más' }).click();
      const sheet = page.getByRole('dialog', { name: 'Más secciones' });
      await expect(sheet).toBeVisible();
      await sheet.getByRole('link', { name: 'Distribuidores' }).click();
      await expect(page).toHaveURL(/\/inventario\/distribuidores$/);
      // Las pestañas son chips deslizables.
      await expect(page.getByRole('navigation', { name: 'Pestañas de Inventario' }).getByRole('link', { name: 'Productos' })).toBeVisible();
    } else {
      const menu = page.getByRole('complementary').getByRole('navigation', { name: 'Secciones' });
      await expect(menu.getByRole('link', { name: 'Inventario' })).toBeVisible();
      await expect(menu.getByRole('link', { name: 'Mostrador' })).toHaveCount(0);
      await expect(menu.getByRole('link', { name: 'Configuración' })).toHaveCount(0);
    }
    await expectNoHorizontalScroll(page);
  });

  test('Configuración y Mi cuenta se adaptan al celular', async ({ page }) => {
    await login(page, 'marina');
    for (const path of ['/configuracion/negocio', '/configuracion/usuarios', '/configuracion/avisos', '/configuracion/auditoria', '/cuenta']) {
      await page.goto(path);
      await expect(page.locator('main .panel').first()).toBeVisible();
      await expectNoHorizontalScroll(page);
    }
    if (isMobile(page)) {
      // Ventana a pantalla completa con el botón principal abajo; acción principal como botón flotante.
      await page.goto('/configuracion/usuarios');
      await page.getByRole('button', { name: 'Invitar usuario' }).click();
      const dialog = page.getByRole('dialog', { name: 'Invitar usuario' });
      const box = await dialog.boundingBox();
      expect(box?.width).toBe(page.viewportSize()!.width);
    }
  });
});

test('un cambio en Configuración se ve en otra computadora sin recargar y queda en la auditoría', async ({ browser, page }) => {
  test.slow();
  // Computadora 1: Marina abre la configuración y no toca nada.
  await login(page, 'marina');
  await page.goto('/configuracion/negocio');
  const alias = page.getByLabel('Alias');
  const before = await alias.inputValue();

  // Computadora 2: otra sesión de Marina cambia el alias del banco.
  const ctx2 = await browser.newContext({ baseURL: 'http://localhost:4173', viewport: { width: 1280, height: 800 } });
  const other = await ctx2.newPage();
  await login(other, 'marina');
  await other.goto('/configuracion/negocio');
  const nuevo = `nueva.era.${Date.now() % 100000}`;
  await other.getByLabel('Alias').fill(nuevo);
  const bank = other.locator('form', { has: other.getByRole('heading', { name: 'Datos bancarios para transferencias' }) });
  await bank.getByRole('button', { name: 'Guardar' }).click();
  await expect(other.getByRole('status')).toContainText('Guardado');

  // En la computadora 1 aparece solo, sin recargar.
  await expect(alias).toHaveValue(nuevo, { timeout: 5000 });

  // Queda en el historial con el valor anterior.
  const bank1 = page.locator('form', { has: page.getByRole('heading', { name: 'Datos bancarios para transferencias' }) });
  await bank1.getByRole('button', { name: 'Ver historial' }).click();
  const history = page.getByRole('dialog', { name: /Historial/ });
  await expect(history).toContainText(nuevo);
  await expect(history).toContainText(before === '' ? '(vacío)' : before);
  await ctx2.close();
});
