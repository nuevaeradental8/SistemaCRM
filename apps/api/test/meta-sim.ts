import { createHmac } from 'node:crypto';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';

// Simulador de la Cloud API de WhatsApp (Meta Graph) para los tests y los E2E: no depende de una cuenta real.
// - Recibe envíos (mensajes, archivos) y los guarda en `sent`.
// - Permite provocar fallas: `500` (error transitorio, se reintenta) o `window` (fuera de la ventana de 24 h).
// - Arma y firma mensajes entrantes como los manda Meta (`inboundBody` + `sign`), y en los E2E los entrega al
//   webhook de la API con POST /__sim/inbound {"from":"549…","text":"…"}.
// Control por HTTP: POST /__sim/fail-next {"mode":"500"}, GET /__sim/state.

export const META_APP_SECRET = 'secreto-de-app-de-meta-simulado';
export const META_VERIFY_TOKEN = 'verify-token-simulado-1234';
export const META_PHONE_ID = '1098765432';
export const META_TOKEN = 'EAAG-token-de-acceso-simulado-0000';
/** PNG de 1×1: lo que "descarga" la API cuando el cliente manda una foto. */
const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==', 'base64');

type Mode = '500' | 'window';
export interface SentMessage {
  to: string;
  type: string;
  text?: { body: string };
  template?: { name: string; language: { code: string }; components: unknown[] };
  document?: { id: string; filename: string; caption?: string };
}
export interface MetaSim {
  url: string;
  server: Server;
  sent: SentMessage[];
  uploads: number;
  failNext: (mode: Mode, times?: number) => void;
  close: () => Promise<void>;
}

let seq = 0;
export const sign = (body: string, secret = META_APP_SECRET) => `sha256=${createHmac('sha256', secret).update(body).digest('hex')}`;

/** Cuerpo del webhook tal como lo manda Meta. */
export function inboundBody(m: { from: string; text?: string; image?: boolean; audio?: boolean; caption?: string; id?: string; name?: string }) {
  const id = m.id ?? `wamid.in.${Date.now()}.${++seq}`;
  const msg: Record<string, unknown> = { from: m.from, id, timestamp: String(Math.floor(Date.now() / 1000)) };
  if (m.image) Object.assign(msg, { type: 'image', image: { id: `media-in-${seq}`, mime_type: 'image/png', caption: m.caption } });
  else if (m.audio) Object.assign(msg, { type: 'audio', audio: { id: `media-in-${seq}`, mime_type: 'audio/ogg' } });
  else Object.assign(msg, { type: 'text', text: { body: m.text ?? '' } });
  return JSON.stringify({
    object: 'whatsapp_business_account',
    entry: [{ id: 'WABA', changes: [{ field: 'messages', value: { messaging_product: 'whatsapp', metadata: { phone_number_id: META_PHONE_ID }, contacts: [{ wa_id: m.from, profile: { name: m.name ?? 'Cliente' } }], messages: [msg] } }] }],
  });
}

export function statusBody(id: string, status: 'sent' | 'delivered' | 'read' | 'failed') {
  return JSON.stringify({ object: 'whatsapp_business_account', entry: [{ id: 'WABA', changes: [{ field: 'messages', value: { statuses: [{ id, status, timestamp: '1', recipient_id: '1' }] } }] }] });
}

export async function startMetaSim(port = 0, apiWebhookUrl?: string): Promise<MetaSim> {
  const sent: SentMessage[] = [];
  const pending: Mode[] = [];
  const state = { uploads: 0 };
  const server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => chunks.push(c));
    req.on('end', () => {
      const raw = Buffer.concat(chunks);
      const url = new URL(req.url ?? '/', 'http://sim');
      const json = (code: number, body: unknown) => {
        res.writeHead(code, { 'content-type': 'application/json' });
        res.end(JSON.stringify(body));
      };
      const parts = url.pathname.split('/').filter(Boolean);
      // --- control ---
      if (url.pathname === '/__sim/state') return json(200, { sent, uploads: state.uploads });
      if (url.pathname === '/__sim/fail-next') {
        pending.push((JSON.parse(raw.toString() || '{}') as { mode: Mode }).mode ?? '500');
        return json(200, { ok: true });
      }
      if (url.pathname === '/__sim/reset') {
        sent.length = 0;
        pending.length = 0;
        return json(200, { ok: true });
      }
      if (url.pathname === '/__sim/inbound' && apiWebhookUrl) {
        const body = inboundBody(JSON.parse(raw.toString()) as { from: string; text?: string; image?: boolean });
        void fetch(apiWebhookUrl, { method: 'POST', headers: { 'content-type': 'application/json', 'x-hub-signature-256': sign(body) }, body })
          .then((r) => json(r.status, { ok: r.ok }))
          .catch((e: Error) => json(502, { error: e.message }));
        return;
      }
      if (url.pathname.startsWith('/__media/')) {
        res.writeHead(200, { 'content-type': 'image/png' });
        return res.end(PNG);
      }
      // --- Graph API ---
      if (req.headers.authorization !== `Bearer ${META_TOKEN}`) return json(401, { error: { message: 'Invalid OAuth access token', code: 190 } });
      if (req.method === 'POST' && parts[1] === 'messages') {
        const mode = pending.shift();
        if (mode === '500') return json(500, { error: { message: 'Error interno simulado', code: 1 } });
        if (mode === 'window') return json(400, { error: { message: 'Re-engagement message', code: 131047 } });
        const body = JSON.parse(raw.toString()) as SentMessage;
        sent.push(body);
        return json(200, { messaging_product: 'whatsapp', contacts: [{ input: body.to, wa_id: body.to }], messages: [{ id: `wamid.out.${++seq}` }] });
      }
      if (req.method === 'POST' && parts[1] === 'media') {
        state.uploads++;
        return json(200, { id: `media-out-${++seq}` });
      }
      if (req.method === 'GET' && parts[1] === 'message_templates') return json(200, { data: [{ name: 'pedido_confirmado', language: 'es_AR', status: 'APPROVED' }] });
      if (req.method === 'GET' && parts.length === 1) {
        const port = (server.address() as AddressInfo).port;
        return json(200, { url: `http://127.0.0.1:${port}/__media/${parts[0]}`, mime_type: 'image/png', file_size: PNG.length });
      }
      json(404, { error: { message: 'No existe' } });
    });
  });
  await new Promise<void>((r) => server.listen(port, '127.0.0.1', r));
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  return {
    url,
    server,
    sent,
    get uploads() {
      return state.uploads;
    },
    failNext: (mode, times = 1) => {
      for (let i = 0; i < times; i++) pending.push(mode);
    },
    close: () => new Promise((r) => server.close(() => r())),
  };
}
