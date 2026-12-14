import type { Extraction } from '@ned/shared';
import type { AgentMessage, ChatResult, LlmProvider, ReadResult, ToolCall } from './types';

/**
 * Proveedor simulado (`LLM_PROVIDER=fake`) para los tests y los E2E. No llama a ningún servicio.
 * - Lectura de comprobantes: un remito de ejemplo de Descartables del Atlántico (o lo que fije `FakeLlm.next`).
 * - Conversación: un "agente" con reglas simples que llama a las MISMAS herramientas que el agente real, así se
 *   prueban de verdad las herramientas, los permisos, el tope y los envíos. Ejemplos:
 *   "2 cajas de guantes M a la cuenta corriente" → buscar_productos + crear_pedido;
 *   "quiero hablar con alguien" → derivar_a_humano; una foto + "transferencia" → registrar_comprobante_transferencia.
 */
export class FakeLlm implements LlmProvider {
  readonly name = 'Simulado';
  static next: Extraction | null = null;
  static calls = 0;
  /** Para los tests: forzar un error del "modelo" en la próxima conversación. */
  static failNextChat = false;

  async readDocument(): Promise<ReadResult> {
    const n = ++FakeLlm.calls;
    const today = new Intl.DateTimeFormat('es-AR', { timeZone: 'America/Argentina/Buenos_Aires', day: '2-digit', month: '2-digit', year: 'numeric' }).format(new Date());
    const extraction: Extraction = FakeLlm.next ?? {
      supplierName: 'Descartables del Atlántico',
      cuit: '30-70988123-1',
      docType: 'Remito',
      docNumber: `0002-${String(31_990 + n).padStart(8, '0')}`,
      docDate: today,
      items: [
        { code: 'GUA-NIT-100', description: 'Guantes nitrilo s/polvo talle M caja x100', qty: 10, unitCost: 6_200 },
        { code: 'DA-4471', description: 'Barbijo triple capa celeste c/elástico caja x50', qty: 5, unitCost: 2_900 },
        { code: 'DA-9902', description: 'Cubrecalzado descartable x100', qty: 2, unitCost: 1_500 },
      ],
    };
    FakeLlm.next = null;
    return { extraction, model: 'simulado', inputTokens: 1_000, outputTokens: 200 };
  }

  async ping() {
    return { model: 'simulado', latencyMs: 1 };
  }

  async chat(req: { system: string; messages: AgentMessage[] }): Promise<ChatResult> {
    if (FakeLlm.failNextChat) {
      FakeLlm.failNextChat = false;
      const { AppError } = await import('../../common/errors');
      throw new AppError('VALIDATION_ERROR', 502, 'Simulado respondió con un error (500). Probá de nuevo.');
    }
    const reply = (text: string, toolCalls: ToolCall[] = []): ChatResult => ({ text, toolCalls, raw: null, model: 'simulado', inputTokens: 300, outputTokens: 60 });
    const call = (name: string, input: unknown) => reply('', [{ id: `${name}-${Date.now()}`, name, input }]);
    const lastUser = [...req.messages].reverse().find((m) => m.role === 'user') as { text: string } | undefined;
    const text = (lastUser?.text ?? '').toLowerCase();
    const last = req.messages.at(-1)!;

    if (last.role === 'tool') {
      const r = last.results[0]!;
      const out = JSON.parse(r.output) as Record<string, unknown>;
      if (out.error) return reply(`No pude hacerlo: ${String(out.error)}`);
      if (r.name === 'buscar_productos' && order(text)) {
        const o = order(text)!;
        const products = (out.productos as { sku: string; variantes: { nombre: string }[] }[]) ?? [];
        const p = products[0];
        const v = p?.variantes.find((x) => x.nombre.toLowerCase() === o.variant.toLowerCase());
        if (!p || !v) return reply('No encontré ese producto con esa variante. ¿Me decís el nombre como figura en la lista?');
        return call('crear_pedido', { items: [{ sku: p.sku, variante: v.nombre, cantidad: o.qty }], medio_pago: o.method, cuotas: null, nota: null });
      }
      if (r.name === 'buscar_productos' && quoteRequest(text)) {
        const o = quoteRequest(text)!;
        const products = (out.productos as { sku: string; variantes: { nombre: string }[] }[]) ?? [];
        const p = products[0];
        const v = p?.variantes.find((x) => x.nombre.toLowerCase() === o.variant.toLowerCase());
        if (!p || !v) return reply('No encontré ese producto con esa variante. ¿Me decís el nombre como figura en la lista?');
        return call('crear_presupuesto', { items: [{ sku: p.sku, variante: v.nombre, cantidad: o.qty }], nota: null });
      }
      if (r.name === 'buscar_productos') {
        const products = (out.productos as { nombre: string; precio_con_iva: string; variantes: { nombre: string; stock: number }[] }[]) ?? [];
        if (!products.length) return reply('No encontré ese producto. ¿Me lo describís de otra forma?');
        return reply(products.map((p) => `${p.nombre}: ${p.precio_con_iva} con IVA (${p.variantes.map((v) => `${v.nombre}: ${v.stock > 0 ? 'hay stock' : 'sin stock'}`).join(', ')})`).join('\n'));
      }
      if (typeof out.mensaje === 'string') return reply(out.mensaje);
      return reply('Listo.');
    }

    if (/hablar con|persona|humano|reclamo/.test(text)) return call('derivar_a_humano', { motivo: 'El cliente pidió hablar con una persona' });
    if (/comprobante|transferencia|\[imagen\]/.test(text) && /\[imagen\]/.test(text)) return call('registrar_comprobante_transferencia', { numero_pedido: null });
    if (quoteRequest(text)) return call('buscar_productos', { texto: quoteRequest(text)!.product });
    if (order(text)) return call('buscar_productos', { texto: order(text)!.product });
    if (/saldo|debo|cuenta/.test(text)) return call('consultar_cliente', {});
    if (/presupuesto/.test(text)) return reply('¡Dale! Decime qué productos, el talle o la variante y cuántos, y te armo el presupuesto.');
    if (/pedido|cuándo llega|cuando llega/.test(text)) return call('consultar_pedido', { numero: null });
    if (/tanda|reparto|entregan/.test(text)) return call('proximas_tandas', {});
    if (/precio|stock|tienen|cuánto|cuanto/.test(text)) return call('buscar_productos', { texto: text.replace(/precio|stock|tienen|cuánto|cuanto|sale|de|\?/g, ' ').trim() });
    return reply('¡Hola! Soy el asistente de Nueva Era Dental. ¿Qué necesitás?');
  }
}

/** "2 cajas de guantes M a la cuenta corriente" → cantidad, producto, variante y medio de pago. */
function order(text: string) {
  // eslint-disable-next-line security/detect-unsafe-regex -- solo el proveedor simulado de los tests, sobre 300 caracteres como máximo
  const m = /(\d+)\s+(?:cajas?|unidades?|bolsas?|jeringas?|kits?)?\s*(?:de\s+)?([a-záéíóúñ ]+?)\s+(?:talle\s+)?([a-z0-9.]{1,6})\s+(?:a la |por |con |en )?(cuenta corriente|transferencia|contra reembolso)/i.exec(text.slice(0, 300));
  if (!m) return null;
  const method = m[4]!.toLowerCase() === 'cuenta corriente' ? 'cuenta_corriente' : m[4]!.toLowerCase() === 'transferencia' ? 'transferencia' : 'contra_reembolso';
  return { qty: Number(m[1]), product: m[2]!.trim(), variant: m[3]!.toUpperCase(), method };
}

/** "presupuesto de 3 cajas de guantes M" → cantidad, producto y variante. */
function quoteRequest(text: string) {
  if (!/presupuesto|cotizaci/.test(text)) return null;
  // eslint-disable-next-line security/detect-unsafe-regex -- solo el proveedor simulado de los tests, sobre 300 caracteres como máximo
  const m = /(\d+)\s+(?:cajas?|unidades?|bolsas?|jeringas?|kits?)?\s*(?:de\s+)?([a-záéíóúñ ]+?)\s+(?:talle\s+)?([a-z0-9.]{1,6})\s*(?:[.,!?]|$)/i.exec(text.slice(0, 300));
  return m ? { qty: Number(m[1]), product: m[2]!.trim(), variant: m[3]!.toUpperCase() } : null;
}
