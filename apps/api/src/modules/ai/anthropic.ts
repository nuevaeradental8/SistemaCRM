import Anthropic from '@anthropic-ai/sdk';
import type { AiModelConfig } from '@ned/shared';
import { AppError } from '../../common/errors';
import { EXTRACTION_JSON_SCHEMA, INSTRUCTIONS_READ, parseExtraction, providerError, SYSTEM_READ, type AgentMessage, type ChatResult, type DocFile, type LlmProvider, type ReadResult, type ToolDef } from './types';

/** Modelos con reintento del lado del servidor ante un rechazo (`fallbacks: "default"`). */
const FALLBACK_MODELS = new Set(['claude-fable-5-2', 'claude-fable-5-1', 'claude-opus-5-5', 'claude-opus-5', 'claude-sonnet-5-5']);

export class AnthropicProvider implements LlmProvider {
  readonly name = 'Anthropic';
  constructor(
    private readonly apiKey: string,
    /** Solo para los tests de traducción contra un servidor local. */
    private readonly baseURL?: string,
  ) {}

  private client(cfg: AiModelConfig) {
    return new Anthropic({ apiKey: this.apiKey, timeout: cfg.timeoutMs, maxRetries: 1, ...(this.baseURL && { baseURL: this.baseURL }) });
  }

  private extras(cfg: AiModelConfig) {
    return {
      ...(FALLBACK_MODELS.has(cfg.model) && { betas: ['server-side-fallback-2026-07-01'] as Anthropic.Beta.AnthropicBeta[], fallbacks: 'default' as const }),
    };
  }

  private wrap(e: unknown): never {
    if (e instanceof AppError) throw e;
    if (e instanceof Anthropic.APIConnectionTimeoutError) throw providerError(this.name, undefined, true);
    if (e instanceof Anthropic.APIError) throw providerError(this.name, e.status, false);
    throw e;
  }

  async chat(req: { system: string; messages: AgentMessage[]; tools: ToolDef[] }, cfg: AiModelConfig): Promise<ChatResult> {
    const messages: Anthropic.Beta.BetaMessageParam[] = req.messages.map((m) => {
      if (m.role === 'user') return { role: 'user', content: m.text };
      if (m.role === 'tool') return { role: 'user', content: m.results.map((r) => ({ type: 'tool_result' as const, tool_use_id: r.id, content: r.output })) };
      // Dentro de la vuelta de herramientas se reenvía el contenido original (con los bloques de razonamiento).
      if (m.raw && m.provider === 'anthropic') return { role: 'assistant', content: m.raw as Anthropic.Beta.BetaContentBlockParam[] };
      return { role: 'assistant', content: m.text || '…' };
    });
    try {
      const res = await this.client(cfg).beta.messages.create({
        model: cfg.model,
        max_tokens: cfg.maxTokens,
        system: req.system,
        messages,
        tools: req.tools.map((t) => ({ name: t.name, description: t.description, input_schema: t.schema as Anthropic.Beta.BetaTool.InputSchema, strict: true })),
        ...(cfg.effort && { output_config: { effort: cfg.effort } }),
        ...this.extras(cfg),
      });
      if (res.stop_reason === 'refusal') throw new AppError('VALIDATION_ERROR', 422, 'El modelo no quiso responder este mensaje.');
      return {
        text: res.content.flatMap((b) => (b.type === 'text' ? [b.text] : [])).join(''),
        toolCalls: res.content.flatMap((b) => (b.type === 'tool_use' ? [{ id: b.id, name: b.name, input: b.input }] : [])),
        raw: res.content,
        model: res.model,
        inputTokens: res.usage.input_tokens,
        outputTokens: res.usage.output_tokens,
      };
    } catch (e) {
      this.wrap(e);
    }
  }

  async readDocument(file: DocFile, cfg: AiModelConfig): Promise<ReadResult> {
    const data = file.data.toString('base64');
    const source: Anthropic.Beta.BetaContentBlockParam =
      file.kind === 'pdf'
        ? { type: 'document', source: { type: 'base64', media_type: 'application/pdf', data } }
        : { type: 'image', source: { type: 'base64', media_type: `image/${file.kind}` as 'image/png', data } };
    try {
      const res = await this.client(cfg).beta.messages.create({
        model: cfg.model,
        max_tokens: cfg.maxTokens,
        system: SYSTEM_READ,
        messages: [{ role: 'user', content: [source, { type: 'text', text: INSTRUCTIONS_READ }] }],
        output_config: { ...(cfg.effort && { effort: cfg.effort }), format: { type: 'json_schema', schema: EXTRACTION_JSON_SCHEMA } },
        ...this.extras(cfg),
      });
      if (res.stop_reason === 'refusal') throw new AppError('VALIDATION_ERROR', 422, 'El servicio de IA no pudo leer este archivo. Cargá los renglones a mano.');
      if (res.stop_reason === 'max_tokens') throw new AppError('VALIDATION_ERROR', 422, 'El comprobante tiene demasiados renglones para leerlo de una vez. Cargalo a mano o en partes.');
      const text = res.content.flatMap((b) => (b.type === 'text' ? [b.text] : [])).join('');
      return { extraction: parseExtraction(text), model: res.model, inputTokens: res.usage.input_tokens, outputTokens: res.usage.output_tokens };
    } catch (e) {
      this.wrap(e);
    }
  }

  async ping(cfg: AiModelConfig) {
    const t = Date.now();
    try {
      const r = await this.client(cfg).messages.create({ model: cfg.model, max_tokens: 64, messages: [{ role: 'user', content: 'Respondé solo: ok' }] });
      return { model: r.model, latencyMs: Date.now() - t };
    } catch (e) {
      this.wrap(e);
    }
  }
}
