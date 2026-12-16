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
  at?: number;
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
  /** Lo que "escribieron los clientes" desde la página del simulador (para mostrar la conversación). */
  const received: { from: string; text: string; image: boolean; at: number }[] = [];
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
      if (url.pathname === '/' || url.pathname === '/__sim') {
        res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
        return res.end(PHONE_PAGE);
      }
      if (url.pathname === '/__sim/chat') {
        const to = url.searchParams.get('to') ?? '';
        const out = sent.map((m, i) => ({ ...m, i })).filter((m) => m.to === to);
        return json(200, { received: received.filter((m) => m.from === to), sent: out });
      }
      if (url.pathname === '/__sim/inbound' && apiWebhookUrl) {
        const msg = JSON.parse(raw.toString()) as { from: string; text?: string; image?: boolean; caption?: string };
        received.push({ from: msg.from, text: msg.text ?? msg.caption ?? '', image: !!msg.image, at: Date.now() });
        const body = inboundBody(msg);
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
        sent.push({ ...body, at: Date.now() });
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

/** Página del simulador: escribirle al negocio como un cliente y ver lo que responde (bot, persona o avisos). */
const PHONE_PAGE = `<!doctype html><html lang="es"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Simulador de WhatsApp</title><style>
body{font-family:system-ui,sans-serif;margin:0;background:#e9e4dc;color:#13232b}
header{background:#1f6f5b;color:#fff;padding:12px 16px}header b{font-size:17px}header small{display:block;opacity:.8}
.bar{display:flex;gap:8px;padding:10px;background:#f6f3ee;border-bottom:1px solid #ddd;flex-wrap:wrap;align-items:center}
.bar select,.bar input{padding:7px;border:1px solid #ccc;border-radius:6px;font:inherit}
#chat{display:flex;flex-direction:column;gap:6px;padding:14px;height:calc(100vh - 210px);overflow:auto;max-width:720px;margin:0 auto}
.m{max-width:78%;padding:8px 11px;border-radius:10px;white-space:pre-wrap;box-shadow:0 1px 0 rgba(0,0,0,.08);font-size:14px}
.in{align-self:flex-end;background:#d9fdd3}.out{align-self:flex-start;background:#fff}.m small{display:block;color:#777;font-size:11px;margin-top:3px}
form{display:flex;gap:8px;padding:10px;background:#f6f3ee;border-top:1px solid #ddd;position:fixed;bottom:0;left:0;right:0}
form input{flex:1;padding:10px;border:1px solid #ccc;border-radius:20px;font:inherit}button{padding:9px 14px;border:0;border-radius:20px;background:#1f6f5b;color:#fff;font:inherit;cursor:pointer}
button.alt{background:#fff;color:#1f6f5b;border:1px solid #1f6f5b}</style></head><body>
<header><b>Simulador de WhatsApp</b><small>Escribile al negocio como si fueras el cliente. El bot responde con el proveedor de IA simulado.</small></header>
<div class="bar"><label>Cliente <select id="who">
<option value="5492235123344">Dra. Valeria Sosa</option><option value="5492234001188">Clínica Dental Atlántica (cuenta corriente, sobre el tope)</option>
<option value="5492234881029">Dr. Martín Iturralde (tope $0)</option><option value="5492236007781">Od. Lucía Ferreyra</option>
<option value="5492235330921">Consultorio Sonrisas</option><option value="5492234559002">Dr. Esteban Ruiz</option>
<option value="5491150000000">Número desconocido (sin cliente)</option></select></label>
<label>u otro número <input id="other" placeholder="549223…" size="14"></label></div>
<div id="chat"></div>
<form id="f"><input id="t" autocomplete="off" placeholder="Ej.: 2 cajas de guantes M a la cuenta corriente · presupuesto de 3 cajas de guantes S"><button>Enviar</button><button type="button" class="alt" id="photo" title="Manda una foto (por ejemplo, un comprobante de transferencia)">📷 Foto</button></form>
<script>
const $=s=>document.querySelector(s);const num=()=>($('#other').value.replace(/\\D/g,'')||$('#who').value);
const esc=s=>String(s).replace(/[&<>]/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;'}[c]));
const t=ms=>new Date(ms).toLocaleTimeString('es-AR',{hour:'2-digit',minute:'2-digit'});
async function send(body){await fetch('/__sim/inbound',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({from:num(),...body})});load()}
$('#f').onsubmit=e=>{e.preventDefault();const v=$('#t').value.trim();if(!v)return;$('#t').value='';send({text:v})};
$('#photo').onclick=()=>send({image:true,caption:$('#t').value.trim()||'Te paso el comprobante de la transferencia'});
let last='';async function load(){const r=await (await fetch('/__sim/chat?to='+num())).json();
const items=[...r.received.map(m=>({at:m.at,dir:'in',html:(m.image?'📷 <i>foto</i> ':'')+esc(m.text)})),
...r.sent.map(m=>({at:m.at||0,dir:'out',html:m.text?esc(m.text.body):m.template?'📋 <i>plantilla '+esc(m.template.name)+'</i>':m.document?'📄 '+esc(m.document.filename)+(m.document.caption?'<br>'+esc(m.document.caption):''):esc(m.type)}))].sort((a,b)=>a.at-b.at);
const h=items.map(m=>'<div class="m '+m.dir+'">'+m.html+'<small>'+t(m.at)+'</small></div>').join('')||'<p style="text-align:center;color:#777">Sin mensajes todavía.</p>';
if(h!==last){last=h;$('#chat').innerHTML=h;$('#chat').scrollTop=1e9}}
$('#who').onchange=load;$('#other').oninput=load;setInterval(load,1000);load();
</script></body></html>`;
