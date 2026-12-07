import { expect, test, type Page } from '@playwright/test';
import { apiCall, expectNoHorizontalScroll, isMobile, login, PASSWORD } from './helpers';

// Criterios de aceptación de la Etapa 8 (sección 13), en escritorio y en celular, con el simulador de Meta del servidor
// de E2E (apps/api/test/meta-sim.ts, puerto 3198) y el proveedor de IA simulado (LLM_PROVIDER=fake), que llama a las
// mismas herramientas que el agente real. Los mensajes de clientes llegan firmados al webhook con POST /__sim/inbound.

const SIM = 'http://127.0.0.1:3198';
const API = 'http://localhost:3100/api/v1';

type Customer = { id: string; name: string; phone: string };
async function customer(page: Page, name: string) {
  const r = await apiCall<{ items: Customer[] }>(page, 'GET', `/customers?q=${encodeURIComponent(name)}`);
  return r.body.items.find((c) => c.name === name)!;
}
const wa = (c: Customer) => c.phone.replace(/\D/g, '');
async function inbound(page: Page, from: string, text: string) {
  const r = await page.request.post(`${SIM}/__sim/inbound`, { data: { from, text } });
  expect(r.ok()).toBe(true);
}
const sentTo = async (page: Page, to: string) => ((await (await page.request.get(`${SIM}/__sim/state`)).json()) as { sent: { to: string; text?: { body: string } }[] }).sent.filter((m) => m.to === to);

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

async function openConversation(page: Page, name: string) {
  await page.goto('/whatsapp');
  await page.getByRole('button', { name }).first().click(); // coincide con el comienzo del nombre accesible
  await expect(page).toHaveURL(/\/whatsapp\/[a-f0-9]{24}$/);
}

test('"2 cajas de guantes M a la cuenta corriente" crea un pedido nuevo correcto y una persona toma la conversación desde el CRM', async ({ page }) => {
  await login(page, 'julian');
  const c = await customer(page, isMobile(page) ? 'Consultorio Sonrisas (Dr. Gómez)' : 'Clínica Dental Atlántica SRL');
  await inbound(page, wa(c), '2 cajas de guantes M a la cuenta corriente');

  await openConversation(page, c.name);
  const thread = page.locator('.msgs');
  await expect(thread).toContainText('2 cajas de guantes M a la cuenta corriente');
  const reply = thread.locator('.msg.out').filter({ hasText: /Cargué el pedido P-\d{4}/ }).last();
  await expect(reply).toBeVisible({ timeout: 15_000 });
  await expect(reply).toContainText('$ 23.716,00 con IVA, a cuenta corriente');
  const number = /P-\d{4}/.exec((await reply.textContent())!)![0];

  // El pedido queda nuevo, de WhatsApp, con los renglones correctos (lo confirma una persona en el tablero).
  type Order = { number: string; status: string; source: string; payment: { method: string }; items: { sku: string; variantName: string; qty: number }[] };
  const orders = (await apiCall<{ items: Order[] } | Order[]>(page, 'GET', `/orders?customerId=${c.id}`)).body;
  const o = (Array.isArray(orders) ? orders : orders.items).find((x) => x.number === number)!;
  expect(o).toMatchObject({ status: 'nuevo', source: 'whatsapp', payment: { method: 'cuenta_corriente' } });
  expect(o.items).toEqual([expect.objectContaining({ sku: 'GUA-NIT-100', variantName: 'M', qty: 2 })]);
  await expect(page.locator('.extract')).toContainText(number);

  // Una persona toma la conversación y escribe desde el CRM.
  await page.getByRole('button', { name: 'Tomar conversación' }).click();
  await expect(page.getByText('Atiende Julián')).toBeVisible();
  await page.getByLabel('Mensaje', { exact: true }).fill('¡Hola! Te lo confirmamos en un rato.');
  await page.getByRole('button', { name: 'Enviar', exact: true }).click();
  await expect(thread.locator('.msg.out.human').last()).toContainText('¡Hola! Te lo confirmamos en un rato.');
  await expect.poll(async () => (await sentTo(page, wa(c))).at(-1)?.text?.body).toBe('¡Hola! Te lo confirmamos en un rato.');
  // Mientras atiende una persona, el bot no contesta.
  const before = (await sentTo(page, wa(c))).length;
  await inbound(page, wa(c), '¿Y cuándo llega?');
  await expect(thread).toContainText('¿Y cuándo llega?');
  await page.waitForTimeout(1_500);
  expect((await sentTo(page, wa(c))).length).toBe(before);
  await expectNoHorizontalScroll(page);
  // Y la devuelve al bot.
  await page.getByRole('button', { name: 'Devolver al bot' }).click();
  await expect(page.getByText('Atiende el bot')).toBeVisible();
});

test('si supera el tope de cuenta corriente, el bot lo informa y el pedido queda marcado', async ({ page }) => {
  await login(page, 'sofia');
  const c = await customer(page, 'Dr. Martín Iturralde'); // tope $0
  await inbound(page, wa(c), '2 cajas de guantes M a la cuenta corriente');
  await openConversation(page, c.name);
  await expect(page.locator('.msgs .msg.out').filter({ hasText: /Supera el tope de tu cuenta corriente.*pendiente de aprobación/ }).last()).toBeVisible({ timeout: 15_000 });
  await page.goto('/pedidos');
  await expect(page.getByRole('article', { name: /Pedido P-\d{4}/ }).filter({ hasText: 'Dr. Martín Iturralde' }).filter({ hasText: /Supera tope de cta\. cte\./ }).first()).toBeVisible();
});

test('un POST al webhook sin firma válida se rechaza y no crea nada', async ({ page }) => {
  await login(page, 'marina');
  const before = (await apiCall<unknown[]>(page, 'GET', '/conversations')).body.length;
  const body = JSON.stringify({ object: 'whatsapp_business_account', entry: [{ changes: [{ value: { messages: [{ from: '5491199999999', id: `wamid.falso.${Date.now()}`, type: 'text', text: { body: '100 cajas de guantes M a la cuenta corriente' } }] } }] }] });
  expect((await page.request.post(`${API}/whatsapp/webhook`, { data: body, headers: { 'content-type': 'application/json' } })).status()).toBe(401);
  expect((await page.request.post(`${API}/whatsapp/webhook`, { data: body, headers: { 'content-type': 'application/json', 'x-hub-signature-256': 'sha256=00' } })).status()).toBe(401);
  await page.waitForTimeout(800);
  expect((await apiCall<unknown[]>(page, 'GET', '/conversations')).body.length).toBe(before);
});

test('Configuración → Agente e integraciones: cambiar el modelo, reemplazar la clave, apagar el bot y probarlo en el chat de prueba, sin reiniciar', async ({ page }) => {
  await login(page, 'marina');
  await page.goto('/configuracion/agente');
  const mobile = isMobile(page);

  // Cambiar de modelo (otro proveedor), sin reiniciar el servidor.
  const chat = page.getByRole('group', { name: 'Conversación de WhatsApp' });
  await chat.getByLabel(/^Proveedor/).selectOption(mobile ? 'gemini' : 'openai');
  await chat.getByLabel(/^Modelo/).fill(mobile ? 'gemini-2.5-flash' : 'gpt-5-mini');
  await page.getByRole('button', { name: 'Guardar' }).first().click();
  await confirmPasswordIfAsked(page);
  // (El aviso "Guardado" dura poco: se comprueba en el servidor.)
  await expect.poll(async () => (await apiCall<{ models: { chat: { provider: string; model: string } } }>(page, 'GET', '/settings/ai/status')).body.models.chat).toEqual(expect.objectContaining({ provider: mobile ? 'gemini' : 'openai', model: mobile ? 'gemini-2.5-flash' : 'gpt-5-mini' }));

  // Reemplazar la clave: cifrada, nunca vuelve; se ven solo los últimos 4.
  const key = `${mobile ? 'AIza' : 'sk-proj-'}e2e-clave-de-prueba-${Date.now()}-WXYZ`;
  const label = mobile ? 'Google (Gemini)' : 'OpenAI (ChatGPT)';
  await page.getByLabel(`Nueva clave de ${label}`).fill(key);
  await page.getByLabel(`Nueva clave de ${label}`).locator('xpath=..').getByRole('button', { name: 'Reemplazar' }).click();
  await confirmPasswordIfAsked(page);
  await expect(page.getByText('…WXYZ').first()).toBeVisible();
  await expect(page.getByLabel(`Nueva clave de ${label}`)).toHaveValue('');
  const status = JSON.stringify((await apiCall(page, 'GET', '/settings/ai/status')).body) + JSON.stringify((await apiCall(page, 'GET', '/settings')).body);
  expect(status).not.toContain(key);
  await expectNoHorizontalScroll(page);

  // Apagar el bot: el mensaje queda para una persona.
  await page.getByRole('button', { name: 'Agente', exact: true }).click();
  const enabled = async () => (await apiCall<{ agent: { enabled: boolean } }>(page, 'GET', '/settings')).body.agent.enabled;
  await page.getByLabel('Bot encendido').uncheck();
  await page.getByRole('button', { name: 'Guardar' }).first().click();
  await confirmPasswordIfAsked(page);
  await expect.poll(enabled).toBe(false);
  const c = await customer(page, mobile ? 'Od. Lucía Ferreyra' : 'Dr. Esteban Ruiz');
  const sent = (await sentTo(page, wa(c))).length;
  await inbound(page, wa(c), '¿Tienen barbijos?');
  await page.waitForTimeout(1_500);
  expect((await sentTo(page, wa(c))).length).toBe(sent);
  await page.getByLabel('Bot encendido').check();
  await page.getByRole('button', { name: 'Guardar' }).first().click();
  await confirmPasswordIfAsked(page);
  await expect.poll(enabled).toBe(true);

  // Chat de prueba: datos reales en solo lectura, no crea pedidos.
  await page.getByLabel('Hablar como el cliente').selectOption({ label: 'Clínica Dental Atlántica SRL' });
  await page.getByLabel('Mensaje de prueba').fill('2 cajas de guantes M a la cuenta corriente');
  await page.getByRole('button', { name: 'Enviar', exact: true }).click();
  await expect(page.locator('.playground')).toContainText('Chat de prueba: no se creó el pedido', { timeout: 15_000 });
  await expect(page.locator('.playground')).toContainText('usó buscar_productos, crear_pedido');
  await expectNoHorizontalScroll(page);
});
