import { createHmac } from 'node:crypto';
import { createServer, type IncomingHttpHeaders, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { Types } from 'mongoose';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { bearer, createTestApp, loginAs, reauth, type TestApp } from './helpers';
import { inboundBody, META_APP_SECRET, META_VERIFY_TOKEN, sign, statusBody } from './meta-sim';

// Etapa 8: WhatsApp y agente, con el simulador de Meta y el proveedor de IA simulado (LLM_PROVIDER=fake), que llama a
// las mismas herramientas que el agente real. Criterios de aceptación de la sección 13.

let t: TestApp;
type U = Awaited<ReturnType<typeof loginAs>>;
let admin: U, ventas: U;
const api = (token: string) => ({
  get: (p: string) => t.http().get(`/api/v1${p}`).set(bearer(token)),
  post: (p: string, b: object = {}) => t.http().post(`/api/v1${p}`).set(bearer(token)).send(b),
  patch: (p: string, b: object) => t.http().patch(`/api/v1${p}`).set(bearer(token)).send(b),
  put: (p: string, b: object) => t.http().put(`/api/v1${p}`).set(bearer(token)).send(b),
});
const webhook = (body: string, signature?: string) => {
  const r = t.http().post('/api/v1/whatsapp/webhook').set('content-type', 'application/json');
  return (signature === undefined ? r : r.set('x-hub-signature-256', signature)).send(body);
};
const say = (from: string, text: string, extra: object = {}) => {
  const body = inboundBody({ from, text, ...extra });
  return webhook(body, sign(body));
};
const convOf = async (phone: string) => t.conn.collection('whatsappConversations').findOne({ phone, anonymizedAt: null });
const sentTo = (phone: string) => t.meta.sent.filter((m) => m.to === phone);
const poll = <T>(fn: () => Promise<T> | T) => expect.poll(fn, { timeout: 6_000, interval: 100 });
let seq = 0;

async function customer(limitCents: number) {
  const phone = `+549223${String(4_000_000 + ++seq)}`;
  const c = (await api(admin.token).post('/customers', { name: `Dra. Prueba ${seq}`, ivaCondition: 'Monotributo', preferredPayment: 'cuenta_corriente', phone })).body as { id: string };
  if (limitCents) {
    await reauth(t, admin.token);
    expect((await api(admin.token).patch(`/customers/${c.id}/credit-limit`, { creditLimitCents: limitCents })).status).toBe(200);
  }
  return { id: c.id, wa: phone.slice(1) };
}

async function agentSettings(patch: object = {}) {
  await reauth(t, admin.token);
  const cur = (await api(admin.token).get('/settings')).body.agent;
  const allDay = Object.fromEntries(['mon', 'tue', 'wed', 'thu', 'fri', 'sat', 'sun'].map((d) => [d, { from: '00:00', to: '23:59' }]));
  const r = await api(admin.token).patch('/settings/agent', { ...cur, hours: allDay, ...patch });
  expect(r.status, JSON.stringify(r.body)).toBe(200);
}

beforeAll(async () => {
  t = await createTestApp();
  admin = await loginAs(t, 'admin');
  ventas = await loginAs(t, 'ventas');
  const p = await api(admin.token).post('/products', {
    sku: 'GUA-NIT-100',
    name: 'Guantes de nitrilo sin polvo',
    brand: 'Descarpack',
    category: 'descartables',
    priceCents: 980_000,
    variants: [
      { name: 'S', minStock: 0, stock: 20 },
      { name: 'M', minStock: 0, stock: 50 },
      { name: 'XL', minStock: 0, stock: 0 },
    ],
  });
  expect(p.status, JSON.stringify(p.body)).toBe(201);
  await agentSettings();
});
afterAll(async () => {
  await t?.close();
});
beforeEach(async () => {
  const { FakeLlm } = await import('../src/modules/ai/fake');
  FakeLlm.failNextChat = false;
});

describe('webhook de Meta (16.7)', () => {
  it('verificación inicial: responde el challenge solo con el verify token correcto', async () => {
    const ok = await t.http().get('/api/v1/whatsapp/webhook').query({ 'hub.mode': 'subscribe', 'hub.verify_token': META_VERIFY_TOKEN, 'hub.challenge': 'abc123' });
    expect(ok.status).toBe(200);
    expect(ok.text).toBe('abc123');
    expect((await t.http().get('/api/v1/whatsapp/webhook').query({ 'hub.mode': 'subscribe', 'hub.verify_token': 'otro', 'hub.challenge': 'x' })).status).toBe(403);
  });

  it('un POST sin firma válida se rechaza y no crea nada', async () => {
    const c = await customer(10_000_000);
    const body = inboundBody({ from: c.wa, text: '2 cajas de guantes M a la cuenta corriente' });
    const before = await t.conn.collection('orders').countDocuments();
    expect((await webhook(body)).status).toBe(401);
    expect((await webhook(body, sign(body, 'secreto-falso'))).status).toBe(401);
    expect((await webhook(body, 'sha256=abc')).status).toBe(401);
    // Cuerpo alterado después de firmar.
    expect((await webhook(body.replace('2 cajas', '20 cajas'), sign(body))).status).toBe(401);
    await new Promise((r) => setTimeout(r, 800));
    expect(await t.conn.collection('whatsappMessages').countDocuments()).toBe(0);
    expect(await t.conn.collection('whatsappConversations').countDocuments()).toBe(0);
    expect(await t.conn.collection('orders').countDocuments()).toBe(before);
    const st = (await api(admin.token).get('/settings/whatsapp/status')).body;
    expect(st.signatureErrors.length).toBeGreaterThanOrEqual(4);
  });
});

describe('agente (10.2 y 10.3)', () => {
  it('"2 cajas de guantes M a la cuenta corriente" crea un pedido nuevo correcto y el bot responde con el total con IVA', async () => {
    const c = await customer(10_000_000);
    const body = inboundBody({ from: c.wa, text: '2 cajas de guantes M a la cuenta corriente', id: 'wamid.pedido.1' });
    expect((await webhook(body, sign(body))).status).toBe(200);
    await poll(async () => t.conn.collection('orders').countDocuments({ customerId: new Types.ObjectId(c.id) })).toBe(1);
    const o = (await t.conn.collection('orders').findOne({ customerId: new Types.ObjectId(c.id) }))!;
    expect(o).toMatchObject({ source: 'whatsapp', status: 'nuevo', payment: { method: 'cuenta_corriente' }, stockCommitted: false });
    expect(o.items).toHaveLength(1);
    expect(o.items[0]).toMatchObject({ sku: 'GUA-NIT-100', variantName: 'M', qty: 2, unitPriceCents: 980_000 });
    expect(o.totals.totalCents).toBe(2_371_600); // 2 × $9.800 + 21% IVA
    const conv = (await convOf(c.wa))!;
    expect(String(o.whatsappConversationId)).toBe(String(conv._id));
    // Respuesta por la Cloud API, con el número y el total con IVA.
    await poll(() => sentTo(c.wa).length).toBe(1);
    expect(sentTo(c.wa)[0]!.text!.body).toContain(o.number);
    expect(sentTo(c.wa)[0]!.text!.body).toContain('$ 23.716,00');
    const bot = await t.conn.collection('whatsappMessages').findOne({ conversationId: conv._id, author: 'bot' });
    expect(bot!.agentRun).toMatchObject({ model: 'simulado', toolCalls: [expect.objectContaining({ name: 'buscar_productos' }), expect.objectContaining({ name: 'crear_pedido' })] });
    // No confirma ni descuenta stock: lo hace una persona en el tablero.
    const prod = await t.conn.collection('products').findOne({ sku: 'GUA-NIT-100' });
    expect(prod!.variants.find((v: { name: string }) => v.name === 'M').stock).toBe(50);
    // Meta reenvía el mismo evento: no se duplica.
    expect((await webhook(body, sign(body))).status).toBe(200);
    await new Promise((r) => setTimeout(r, 800));
    expect(await t.conn.collection('orders').countDocuments({ customerId: new Types.ObjectId(c.id) })).toBe(1);
    expect(await t.conn.collection('whatsappMessages').countDocuments({ providerMessageId: 'wamid.pedido.1' })).toBe(1);
    // El estado de entrega que informa Meta se refleja en el mensaje.
    const sentId = (await t.conn.collection('whatsappMessages').findOne({ conversationId: conv._id, author: 'bot' }))!.providerMessageId as string;
    const sb = statusBody(sentId, 'read');
    await webhook(sb, sign(sb));
    await poll(async () => (await t.conn.collection('whatsappMessages').findOne({ providerMessageId: sentId }))!.status).toBe('leido');
  });

  it('presupuesto: lo arma y lo manda en PDF por la conversación, al cliente o a un número sin cliente', async () => {
    const c = await customer(0);
    await say(c.wa, 'Me pasás un presupuesto de 3 cajas de guantes M?');
    await poll(() => sentTo(c.wa).some((m) => m.type === 'document')).toBe(true);
    const q = (await t.conn.collection('quotes').findOne({ customerId: new Types.ObjectId(c.id) }))!;
    expect(q).toMatchObject({ status: 'enviado', contact: null });
    expect(q.items[0]).toMatchObject({ sku: 'GUA-NIT-100', variantName: 'M', qty: 3 });
    expect(q.sends[0]).toMatchObject({ channel: 'whatsapp' });
    expect(sentTo(c.wa).find((m) => m.type === 'document')!.document!.filename).toBe(`Presupuesto-${q.number}.pdf`);
    await poll(() => sentTo(c.wa).some((m) => m.text?.body.includes(`Te mandé el presupuesto ${q.number}`))).toBe(true);
    await poll(async () => (await t.conn.collection('quotes').findOne({ _id: q._id }))!.sends[0].status).toBe('enviado');

    // Número sin cliente: va a consumidor final con el contacto; para pasarlo a pedido se elige el cliente.
    const unknown = '5491177777777';
    const body = inboundBody({ from: unknown, text: 'presupuesto de 2 cajas de guantes S', name: 'Laura Consultorio' });
    await webhook(body, sign(body));
    await poll(() => sentTo(unknown).some((m) => m.type === 'document')).toBe(true);
    const pq = (await t.conn.collection('quotes').findOne({ 'contact.phone': unknown }))!;
    expect(pq).toMatchObject({ status: 'enviado', contact: { name: 'Laura Consultorio', phone: unknown } });
    const view = (await api(ventas.token).get(`/quotes/${String(pq._id)}`)).body;
    expect(view).toMatchObject({ customerId: null, customer: { name: 'Laura Consultorio', code: 'WhatsApp' }, contact: { phone: unknown } });
    const pdf = await t.http().get(`/api/v1/quotes/${String(pq._id)}/pdf`).set(bearer(ventas.token));
    expect(pdf.status).toBe(200);
    const conv = { items: view.items.map((i: { productId: string; variantId: string; qty: number }) => ({ productId: i.productId, variantId: i.variantId, qty: i.qty })), payment: { method: 'transferencia' }, quoteVersion: view.version };
    expect((await api(ventas.token).post(`/quotes/${String(pq._id)}/convert`, conv)).status).toBe(400);
    const dest = await customer(0);
    const o = await api(ventas.token).post(`/quotes/${String(pq._id)}/convert`, { ...conv, customerId: dest.id });
    expect(o.status, JSON.stringify(o.body)).toBe(201);
    expect(o.body.customerId).toBe(dest.id);
    expect((await api(ventas.token).get(`/quotes/${String(pq._id)}`)).body).toMatchObject({ status: 'convertido', customerId: dest.id });
  });

  it('una configuración guardada antes de existir crear_presupuesto lo toma como habilitado', async () => {
    await reauth(t, admin.token);
    const cur = (await api(admin.token).get('/settings')).body.agent;
    const { crear_presupuesto: _, ...tools } = cur.toolsEnabled;
    expect((await api(admin.token).patch('/settings/agent', { ...cur, toolsEnabled: tools })).status).toBe(200);
    expect((await api(admin.token).get('/settings')).body.agent.toolsEnabled.crear_presupuesto).toBe(true);
  });

  it('si supera el tope igual lo crea, marcado, y el bot avisa que queda pendiente de aprobación', async () => {
    const c = await customer(1_000_000); // tope $10.000
    await say(c.wa, '2 cajas de guantes M a la cuenta corriente');
    await poll(() => sentTo(c.wa).length).toBe(1);
    expect(sentTo(c.wa)[0]!.text!.body).toMatch(/supera el tope.*pendiente de aprobación/i);
    const o = (await t.conn.collection('orders').findOne({ customerId: new Types.ObjectId(c.id) }))!;
    const view = (await api(ventas.token).get(`/orders/${String(o._id)}`)).body;
    expect(view.credit).toMatchObject({ limit: 1_000_000, excess: 1_371_600 });
    expect(view.source).toBe('whatsapp');
  });

  it('sin stock: no crea el pedido; ofrece avisar y anota el aviso de reposición', async () => {
    const c = await customer(10_000_000);
    await say(c.wa, '1 caja de guantes XL a la cuenta corriente');
    await poll(() => sentTo(c.wa).length).toBe(1);
    expect(sentTo(c.wa)[0]!.text!.body).toMatch(/No pude hacerlo: No hay stock suficiente/);
    expect(await t.conn.collection('orders').countDocuments({ customerId: new Types.ObjectId(c.id) })).toBe(0);
  });

  it('una persona toma la conversación desde el CRM: el bot deja de responder; al devolverla vuelve a atender', async () => {
    const c = await customer(10_000_000);
    await say(c.wa, 'hola');
    await poll(() => sentTo(c.wa).length).toBe(1);
    const conv = (await convOf(c.wa))!;
    const id = String(conv._id);
    const tk = await api(ventas.token).post(`/conversations/${id}/takeover`);
    expect(tk.status).toBe(201);
    expect(tk.body).toMatchObject({ status: 'humano', assignedTo: expect.any(String) });
    await say(c.wa, '¿tienen guantes?');
    await new Promise((r) => setTimeout(r, 1_000));
    expect(sentTo(c.wa)).toHaveLength(1); // el bot no contestó
    expect((await api(ventas.token).get(`/conversations/${id}`)).body.unread).toBeGreaterThan(0);
    // La persona escribe desde el CRM (dentro de la ventana de 24 h).
    const m = await api(ventas.token).post(`/conversations/${id}/messages`, { text: 'Sí, tenemos. ¿Qué talle?' });
    expect(m.status, JSON.stringify(m.body)).toBe(201);
    await poll(() => sentTo(c.wa).at(-1)?.text?.body).toBe('Sí, tenemos. ¿Qué talle?');
    const msgs = (await api(ventas.token).get(`/conversations/${id}/messages`)).body as { author: string; kind: string; userName: string | null }[];
    expect(msgs.some((x) => x.author === 'humano' && x.userName)).toBe(true);
    expect(msgs.some((x) => x.kind === 'takeover')).toBe(true);
    // Devolver al bot.
    expect((await api(ventas.token).post(`/conversations/${id}/release`)).body.status).toBe('bot');
    await say(c.wa, 'hola de nuevo');
    await poll(() => sentTo(c.wa).length).toBe(3);
    // Sin permiso no se toma.
    const rep = await loginAs(t, 'reparto');
    expect((await api(rep.token).post(`/conversations/${id}/takeover`)).status).toBe(403);
  });

  it('fuera de la ventana de 24 h una persona solo puede mandar plantillas', async () => {
    const c = await customer(0);
    await say(c.wa, 'hola');
    await poll(() => sentTo(c.wa).length).toBe(1);
    const conv = (await convOf(c.wa))!;
    await t.conn.collection('whatsappConversations').updateOne({ _id: conv._id }, { $set: { lastCustomerMessageAt: new Date(Date.now() - 25 * 3_600_000) } });
    const r = await api(ventas.token).post(`/conversations/${String(conv._id)}/messages`, { text: 'hola' });
    expect(r.status).toBe(409);
    expect(r.body.message).toMatch(/24 h/);
    expect((await api(ventas.token).post(`/conversations/${String(conv._id)}/messages`, { template: 'orderConfirmed' })).status).toBe(400); // no configurada
  });

  it('pedir hablar con una persona, un error del modelo o el tope de consumo derivan la conversación', async () => {
    const a = await customer(0);
    await say(a.wa, 'quiero hablar con una persona');
    await poll(async () => (await convOf(a.wa))?.status).toBe('humano');
    const sys = await t.conn.collection('whatsappMessages').findOne({ conversationId: (await convOf(a.wa))!._id, kind: 'handoff' });
    expect(sys!.body).toMatch(/Derivada a una persona/);

    const { FakeLlm } = await import('../src/modules/ai/fake');
    const b = await customer(0);
    FakeLlm.failNextChat = true;
    await say(b.wa, '¿cuánto sale el guante?');
    await poll(async () => (await convOf(b.wa))?.status).toBe('humano');
    await poll(() => sentTo(b.wa)[0]?.text?.body).toMatch(/una persona del equipo/);

    // 10.6.1: al 100% del tope mensual, el bot deriva todo en vez de cortar la atención.
    await reauth(t, admin.token);
    const ai = (await api(admin.token).get('/settings')).body.ai;
    expect((await api(admin.token).patch('/settings/ai', { ...ai, monthlyBudgetUsd: 0 })).status).toBe(200);
    const c = await customer(0);
    await say(c.wa, '¿tienen guantes?');
    await poll(async () => (await convOf(c.wa))?.status).toBe('humano');
    expect((await t.conn.collection('whatsappMessages').findOne({ conversationId: (await convOf(c.wa))!._id, kind: 'handoff' }))!.body).toMatch(/tope mensual/);
    expect((await api(admin.token).patch('/settings/ai', { ...ai, monthlyBudgetUsd: null })).status).toBe(200);
  });

  it('un número desconocido queda sin cliente y el bot no puede cargar pedidos', async () => {
    await say('5491100000000', '2 cajas de guantes M a la cuenta corriente');
    await poll(() => sentTo('5491100000000').length).toBe(1);
    expect((await convOf('5491100000000'))!.customerId).toBeNull();
    expect(await t.conn.collection('orders').countDocuments({ source: 'whatsapp', whatsappConversationId: (await convOf('5491100000000'))!._id })).toBe(0);
  });

  it('comprobante de transferencia: la foto queda para confirmar en Cobranzas', async () => {
    const c = await customer(0);
    await say(c.wa, '', { image: true, caption: 'te mando el comprobante de la transferencia' });
    await poll(async () => t.conn.collection('transferProofs').countDocuments({ customerId: new Types.ObjectId(c.id) })).toBe(1);
    await poll(async () => (await t.conn.collection('whatsappMessages').findOne({ 'media.kind': 'image', conversationId: (await convOf(c.wa))!._id }))?.media.fileId).toBeTruthy();
    const list = (await api(ventas.token).get('/transfer-proofs?status=pendiente')).body as { id: string; customer: { id: string } }[];
    const proof = list.find((x) => x.customer.id === c.id)!;
    expect(proof).toBeTruthy();
    // Confirmar pide el cobro ya registrado.
    expect((await api(ventas.token).patch(`/transfer-proofs/${proof.id}`, { status: 'confirmado' })).status).toBe(400);
    const pay = await api(ventas.token).post('/payments', { customerId: c.id, amountCents: 100_000, method: 'transferencia' });
    expect(pay.status, JSON.stringify(pay.body)).toBe(201);
    const ok = await api(ventas.token).patch(`/transfer-proofs/${proof.id}`, { status: 'confirmado', paymentId: pay.body.id });
    expect(ok.body).toMatchObject({ status: 'confirmado', paymentId: pay.body.id });
  });

  it('apagado, el bot no responde y el mensaje queda para una persona (sin reiniciar)', async () => {
    await agentSettings({ enabled: false });
    const c = await customer(0);
    await say(c.wa, 'hola');
    await poll(async () => (await convOf(c.wa))?.unread).toBe(1);
    await new Promise((r) => setTimeout(r, 800));
    expect(sentTo(c.wa)).toHaveLength(0);
    await agentSettings({ enabled: true });
    await say(c.wa, 'hola?');
    await poll(() => sentTo(c.wa).length).toBe(1);
  });

  it('fuera de horario responde el mensaje configurado una sola vez', async () => {
    const closed = Object.fromEntries(['mon', 'tue', 'wed', 'thu', 'fri', 'sat', 'sun'].map((d) => [d, null]));
    await agentSettings();
    await reauth(t, admin.token);
    const cur = (await api(admin.token).get('/settings')).body.agent;
    expect((await api(admin.token).patch('/settings/agent', { ...cur, hours: closed, outOfHoursMessage: 'Estamos cerrados, te respondemos mañana.' })).status).toBe(200);
    const c = await customer(0);
    await say(c.wa, 'hola');
    await poll(() => sentTo(c.wa).length).toBe(1);
    await say(c.wa, 'hola??');
    await new Promise((r) => setTimeout(r, 800));
    expect(sentTo(c.wa).map((m) => m.text!.body)).toEqual(['Estamos cerrados, te respondemos mañana.']);
    await agentSettings();
  });
});

describe('Configuración → Agente e integraciones (10.6)', () => {
  it('chat de prueba: usa datos reales en solo lectura y no crea pedidos', async () => {
    const c = await customer(10_000_000);
    const before = await t.conn.collection('orders').countDocuments();
    const r = await api(admin.token).post('/settings/agent/playground', { messages: [{ role: 'user', text: '2 cajas de guantes M a la cuenta corriente' }], customerId: c.id });
    expect(r.status, JSON.stringify(r.body)).toBe(201);
    expect(r.body.reply).toMatch(/Chat de prueba: no se creó el pedido.*\$ 23\.716,00/);
    expect(r.body.tools.map((x: { name: string }) => x.name)).toEqual(['buscar_productos', 'crear_pedido']);
    expect(await t.conn.collection('orders').countDocuments()).toBe(before);
    expect((await api(ventas.token).post('/settings/agent/playground', { messages: [{ role: 'user', text: 'hola' }], customerId: null })).status).toBe(403);
  });

  it('instrucciones con versiones: guardar, publicar y volver a una anterior', async () => {
    const v0 = (await api(admin.token).get('/settings/agent/instructions')).body as { id: string; active: boolean }[];
    expect(v0.filter((v) => v.active)).toHaveLength(1);
    const v1 = (await api(admin.token).post('/settings/agent/instructions', { text: 'Tono formal. Pedido mínimo $50.000.' })).body as { id: string; active: boolean; text: string }[];
    const nueva = v1.find((v) => v.text.startsWith('Tono formal'))!;
    expect(nueva.active).toBe(false);
    const v2 = (await api(admin.token).post(`/settings/agent/instructions/${nueva.id}/activate`)).body as { id: string; active: boolean }[];
    expect(v2.find((v) => v.active)!.id).toBe(nueva.id);
    const back = (await api(admin.token).post(`/settings/agent/instructions/${v0.find((v) => v.active)!.id}/activate`)).body as { id: string; active: boolean }[];
    expect(back.filter((v) => v.active)).toHaveLength(1);
  });

  it('la clave de IA y los secretos de Meta nunca vuelven en las respuestas ni en la auditoría', async () => {
    await reauth(t, admin.token);
    const secrets = ['sk-ant-api03-ultra-secreta-0000000000ABCD', 'EAAG-token-de-meta-super-secreto-9999', 'app-secret-de-meta-zzzz'];
    expect((await api(admin.token).put('/settings/ai/api-key', { provider: 'anthropic', apiKey: secrets[0] })).status).toBe(200);
    expect((await api(admin.token).put('/settings/whatsapp/secrets', { accessToken: secrets[1], appSecret: secrets[2] })).status).toBe(200);
    const responses = await Promise.all(['/settings', '/settings/ai/status', '/settings/whatsapp/status', '/settings/ai/usage', '/audit-log', '/settings/history?section=ai'].map((p) => api(admin.token).get(p)));
    const all = JSON.stringify(responses.map((r) => r.body)) + JSON.stringify(await t.conn.useDb(`${t.conn.name}_audit`).collection('auditLog').find().toArray());
    for (const s of secrets) {
      expect(all).not.toContain(s);
      expect(JSON.stringify(await t.conn.collection('settings').findOne({ _id: 'main' as never }))).not.toContain(s);
    }
    // Tampoco el valor cifrado: los campos *Enc no salen de la API.
    expect(JSON.stringify(responses[0]!.body)).not.toMatch(/Enc"|"iv"|"tag"/);
    expect(responses[1]!.body.keys.anthropic).toMatchObject({ hasKey: true, last4: 'ABCD' });
    expect(responses[2]!.body.accessToken).toMatchObject({ set: true, last4: '9999' });
    // Con el App Secret nuevo, la firma vieja (del simulador) ya no sirve.
    const body = inboundBody({ from: '5491100000001', text: 'hola' });
    expect((await webhook(body, sign(body))).status).toBe(401);
    expect((await webhook(body, sign(body, secrets[2]))).status).toBe(200);
    // Vuelve el App Secret del simulador para los tests que siguen.
    expect((await api(admin.token).put('/settings/whatsapp/secrets', { appSecret: META_APP_SECRET })).status).toBe(200);
  });
});

describe('webhooks salientes (10.6.5)', () => {
  let receiver: Server;
  const got: { headers: IncomingHttpHeaders; body: string }[] = [];
  let failures = 0;
  beforeAll(async () => {
    receiver = createServer((req, res) => {
      let body = '';
      req.on('data', (c) => (body += c));
      req.on('end', () => {
        got.push({ headers: req.headers, body });
        res.writeHead(failures-- > 0 ? 503 : 200).end();
      });
    });
    await new Promise<void>((r) => receiver.listen(0, '127.0.0.1', r));
  });
  afterAll(() => new Promise<void>((r) => receiver.close(() => r())));

  it('recibe order.created firmado; si falla se reintenta', async () => {
    await reauth(t, admin.token);
    expect((await api(admin.token).post('/settings/webhooks', { url: 'http://insegura.test/hook', events: ['order.created'], active: true })).status).toBe(400);
    const h = await api(admin.token).post('/settings/webhooks', { url: 'https://receptor.example/hook', events: ['order.created'], active: true });
    expect(h.status, JSON.stringify(h.body)).toBe(201);
    const secret = h.body.secret as string;
    expect(secret).toMatch(/^whsec_/);
    expect(JSON.stringify((await api(admin.token).get('/settings/webhooks')).body)).not.toContain(secret);
    // Los tests apuntan al receptor local (en producción una URL interna se rechaza: SSRF).
    await t.conn.collection('outboundWebhooks').updateOne({ _id: new Types.ObjectId(h.body.id as string) }, { $set: { url: `http://127.0.0.1:${(receiver.address() as AddressInfo).port}/hook` } });

    failures = 1;
    const c = await customer(10_000_000);
    await say(c.wa, '2 cajas de guantes M a la cuenta corriente');
    await poll(() => got.length).toBe(1);
    // Primer intento: 503. Queda pendiente con el próximo reintento programado.
    const deliveries = () => api(admin.token).get(`/settings/webhooks/${h.body.id}/deliveries`);
    await poll(async () => (await deliveries()).body[0]?.attempt).toBe(1);
    expect((await deliveries()).body[0]).toMatchObject({ status: 'pendiente', responseCode: 503, event: 'order.created' });
    const job = await t.conn.collection('jobs').findOne({ name: 'webhook.deliver', nextRunAt: { $gt: new Date(Date.now() + 30_000) } });
    expect(job).toBeTruthy();
    // Llega la hora del reintento.
    await t.conn.collection('jobs').updateOne({ _id: job!._id }, { $set: { nextRunAt: new Date() } });
    await poll(async () => (await deliveries()).body[0]?.status).toBe('ok');
    expect(got).toHaveLength(2);
    const last = got[1]!;
    const payload = JSON.parse(last.body) as { id: string; event: string; data: { number: string; source: string } };
    expect(last.headers['x-ned-event']).toBe('order.created');
    expect(last.headers['x-ned-delivery-id']).toBe(payload.id);
    expect(got[0]!.headers['x-ned-delivery-id']).toBe(payload.id); // mismo Delivery-Id en el reintento
    expect(last.headers['x-ned-signature']).toBe(`sha256=${createHmac('sha256', secret).update(last.body).digest('hex')}`);
    expect(payload.data).toMatchObject({ source: 'whatsapp', number: expect.stringMatching(/^P-\d{4}$/) });
    // Reenviar a mano.
    expect((await api(admin.token).post(`/settings/webhooks/deliveries/${(await deliveries()).body[0].id}/resend`)).status).toBe(201);
    await poll(() => got.length).toBe(3);
  });

  it('rechaza URLs internas (SSRF)', async () => {
    const { assertPublicUrl } = await import('../src/modules/whatsapp/webhooks.service');
    process.env.WEBHOOKS_ALLOW_PRIVATE = 'false';
    const { config } = await import('../src/common/config');
    const c = config() as { WEBHOOKS_ALLOW_PRIVATE: string };
    c.WEBHOOKS_ALLOW_PRIVATE = 'false';
    try {
      for (const u of ['https://127.0.0.1/x', 'https://10.0.0.5/x', 'https://169.254.169.254/latest', 'https://[::1]/x', 'https://192.168.1.10/x']) await expect(assertPublicUrl(u), u).rejects.toThrow(/interna/);
      await expect(assertPublicUrl('http://8.8.8.8/x')).rejects.toThrow(/https/);
      await expect(assertPublicUrl('https://8.8.8.8/x')).resolves.toBeUndefined();
    } finally {
      c.WEBHOOKS_ALLOW_PRIVATE = 'true';
    }
  });
});

describe('conservación de conversaciones (10.6.7)', () => {
  it('anonimiza lo vencido y respeta "Conservar hasta…" y los pedidos sin entregar; el pedido queda intacto', async () => {
    const old = new Date(Date.now() - 30 * 30 * 86_400_000);
    const mk = async (phone: string, extra: object = {}) => {
      const r = await t.conn.collection('whatsappConversations').insertOne({ phone, profileName: 'Viejo', customerId: null, status: 'bot', assignedUserId: null, lastMessageAt: old, lastCustomerMessageAt: old, lastPreview: 'hola', unread: 0, processingUntil: null, keepUntil: null, anonymizedAt: null, ...extra });
      await t.conn.collection('whatsappMessages').insertOne({ conversationId: r.insertedId, direction: 'in', author: 'cliente', kind: 'text', body: 'texto viejo', at: old, handled: true, status: 'recibido' });
      return r.insertedId;
    };
    const a = await mk('5490000000001');
    const kept = await mk('5490000000002', { keepUntil: '2999-01-01' });
    const pv = (await api(admin.token).get('/settings/retention/preview?textMonths=24&mediaMonths=6')).body;
    expect(pv.conversations).toBeGreaterThanOrEqual(1);
    const { RetentionService } = await import('../src/modules/whatsapp/retention');
    const res = await t.app.get(RetentionService).run();
    expect(res.conversations).toBeGreaterThanOrEqual(1);
    const ca = (await t.conn.collection('whatsappConversations').findOne({ _id: a }))!;
    expect(ca).toMatchObject({ phone: '', profileName: '' });
    expect(ca.anonymizedAt).toBeInstanceOf(Date);
    expect((await t.conn.collection('whatsappMessages').findOne({ conversationId: a }))!.body).toBe('');
    expect((await t.conn.collection('whatsappConversations').findOne({ _id: kept }))!.phone).toBe('5490000000002');
    expect(await t.conn.useDb(`${t.conn.name}_audit`).collection('auditLog').countDocuments({ action: 'whatsapp.retention' })).toBe(1);
  });

  it('a pedido del cliente se borran sus conversaciones ya (🔒)', async () => {
    const c = await customer(0);
    await say(c.wa, 'hola');
    await poll(async () => !!(await convOf(c.wa))).toBe(true);
    const tok = (await loginAs(t, 'admin')).token;
    expect((await t.http().delete(`/api/v1/customers/${c.id}/conversations`).set(bearer(tok))).status).toBe(403);
    await reauth(t, tok);
    const r = await t.http().delete(`/api/v1/customers/${c.id}/conversations`).set(bearer(tok));
    expect(r.status).toBe(200);
    expect(r.body.conversations).toBe(1);
    expect(await convOf(c.wa)).toBeNull();
  });
});
