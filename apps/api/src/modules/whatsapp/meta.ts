import { config } from '../../common/config';

// Cliente mínimo de la Cloud API de WhatsApp (Meta Graph). En los tests apunta al simulador (META_GRAPH_URL).

export class MetaError extends Error {
  constructor(
    message: string,
    readonly status: number | null,
    /** 131047: fuera de la ventana de 24 h; 190: token vencido o inválido. */
    readonly code: number | null,
  ) {
    super(message);
  }
  /** Vale la pena reintentar: errores de red, 429 y 5xx. */
  get retryable() {
    return this.status === null || this.status === 429 || this.status >= 500;
  }
}

export type OutgoingMessage =
  | { type: 'text'; text: string }
  | { type: 'document'; mediaId: string; filename: string; caption: string }
  | { type: 'template'; name: string; language: string; bodyParams: string[]; document?: { mediaId: string; filename: string } };

export class MetaClient {
  constructor(
    private readonly token: string,
    private readonly phoneNumberId: string,
    private readonly timeoutMs = 20_000,
  ) {}

  private async call(path: string, init: RequestInit = {}): Promise<Response> {
    let res: Response;
    try {
      res = await fetch(`${config().META_GRAPH_URL}/${path}`, { ...init, headers: { authorization: `Bearer ${this.token}`, ...init.headers }, signal: AbortSignal.timeout(this.timeoutMs) });
    } catch (e) {
      throw new MetaError(`Sin conexión con WhatsApp: ${(e as Error).message}`, null, null);
    }
    if (!res.ok) {
      const body = (await res.json().catch(() => ({}))) as { error?: { message?: string; code?: number } };
      throw new MetaError(body.error?.message ?? `WhatsApp respondió ${res.status}`, res.status, body.error?.code ?? null);
    }
    return res;
  }

  async send(to: string, m: OutgoingMessage): Promise<string> {
    const payload: Record<string, unknown> = { messaging_product: 'whatsapp', recipient_type: 'individual', to };
    if (m.type === 'text') Object.assign(payload, { type: 'text', text: { body: m.text, preview_url: false } });
    else if (m.type === 'document') Object.assign(payload, { type: 'document', document: { id: m.mediaId, filename: m.filename, caption: m.caption } });
    else {
      const components: unknown[] = [];
      if (m.document) components.push({ type: 'header', parameters: [{ type: 'document', document: { id: m.document.mediaId, filename: m.document.filename } }] });
      if (m.bodyParams.length) components.push({ type: 'body', parameters: m.bodyParams.map((text) => ({ type: 'text', text })) });
      Object.assign(payload, { type: 'template', template: { name: m.name, language: { code: m.language }, components } });
    }
    const res = await this.call(`${this.phoneNumberId}/messages`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(payload) });
    const body = (await res.json()) as { messages?: { id: string }[] };
    return body.messages?.[0]?.id ?? '';
  }

  async upload(data: Buffer, mime: string, filename: string): Promise<string> {
    const form = new FormData();
    form.append('messaging_product', 'whatsapp');
    form.append('type', mime);
    form.append('file', new Blob([new Uint8Array(data)], { type: mime }), filename);
    const res = await this.call(`${this.phoneNumberId}/media`, { method: 'POST', body: form });
    return ((await res.json()) as { id: string }).id;
  }

  /** Descarga un archivo recibido: primero la URL temporal, después el contenido (con el mismo token). */
  async download(mediaId: string, maxBytes: number): Promise<{ data: Buffer; mime: string }> {
    const meta = (await (await this.call(mediaId)).json()) as { url: string; mime_type: string; file_size?: number };
    if (meta.file_size && meta.file_size > maxBytes) throw new MetaError('El archivo es demasiado grande', 413, null);
    let res: Response;
    try {
      res = await fetch(meta.url, { headers: { authorization: `Bearer ${this.token}` }, signal: AbortSignal.timeout(this.timeoutMs) });
    } catch (e) {
      throw new MetaError(`Sin conexión con WhatsApp: ${(e as Error).message}`, null, null);
    }
    if (!res.ok) throw new MetaError(`No se pudo descargar el archivo (${res.status})`, res.status, null);
    const data = Buffer.from(await res.arrayBuffer());
    if (data.length > maxBytes) throw new MetaError('El archivo es demasiado grande', 413, null);
    return { data, mime: meta.mime_type };
  }

  /** Estado de las plantillas en Meta (10.6.4: "mostrar si está aprobada"). */
  async templates(wabaId: string): Promise<{ name: string; language: string; status: string }[]> {
    const res = await this.call(`${wabaId}/message_templates?fields=name,language,status&limit=200`);
    return ((await res.json()) as { data: { name: string; language: string; status: string }[] }).data ?? [];
  }
}
