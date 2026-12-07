import type { AiModelConfig } from '@ned/shared';
import OpenAI from 'openai';
import { AppError } from '../../common/errors';
import { EXTRACTION_JSON_SCHEMA, INSTRUCTIONS_READ, parseExtraction, providerError, SYSTEM_READ, type AgentMessage, type ChatResult, type DocFile, type LlmProvider, type ReadResult, type ToolDef } from './types';

/** Adaptador de OpenAI (ChatGPT) con Chat Completions: herramientas como funciones y salida JSON con esquema. */
export class OpenAiProvider implements LlmProvider {
  readonly name = 'OpenAI';
  constructor(
    private readonly apiKey: string,
    /** Solo para los tests de traducción contra un servidor local. */
    private readonly baseURL?: string,
  ) {}

  private client(cfg: AiModelConfig) {
    return new OpenAI({ apiKey: this.apiKey, timeout: cfg.timeoutMs, maxRetries: 1, ...(this.baseURL && { baseURL: this.baseURL }) });
  }

  private params(cfg: AiModelConfig) {
    return {
      model: cfg.model,
      max_completion_tokens: cfg.maxTokens,
      ...(cfg.temperature !== null && { temperature: cfg.temperature }),
      ...(cfg.effort && { reasoning_effort: cfg.effort }),
    };
  }

  private wrap(e: unknown): never {
    if (e instanceof AppError) throw e;
    if (e instanceof OpenAI.APIConnectionTimeoutError) throw providerError(this.name, undefined, true);
    if (e instanceof OpenAI.APIError) throw providerError(this.name, e.status, false);
    throw e;
  }

  async chat(req: { system: string; messages: AgentMessage[]; tools: ToolDef[] }, cfg: AiModelConfig): Promise<ChatResult> {
    const messages: OpenAI.Chat.ChatCompletionMessageParam[] = [{ role: 'system', content: req.system }];
    for (const m of req.messages) {
      if (m.role === 'user') messages.push({ role: 'user', content: m.text });
      else if (m.role === 'tool') for (const r of m.results) messages.push({ role: 'tool', tool_call_id: r.id, content: r.output });
      else if (m.raw && m.provider === 'openai') messages.push(m.raw as OpenAI.Chat.ChatCompletionAssistantMessageParam);
      else messages.push({ role: 'assistant', content: m.text || '…' });
    }
    try {
      const res = await this.client(cfg).chat.completions.create({
        ...this.params(cfg),
        messages,
        tools: req.tools.map((t) => ({ type: 'function' as const, function: { name: t.name, description: t.description, parameters: t.schema, strict: true } })),
      });
      const msg = res.choices[0]?.message;
      if (!msg) throw new AppError('VALIDATION_ERROR', 502, 'OpenAI no devolvió respuesta.');
      if (msg.refusal) throw new AppError('VALIDATION_ERROR', 422, 'El modelo no quiso responder este mensaje.');
      const toolCalls = (msg.tool_calls ?? []).flatMap((c) => {
        if (c.type !== 'function') return [];
        let input: unknown = null;
        try {
          input = JSON.parse(c.function.arguments);
        } catch {
          input = null; // la herramienta lo rechaza al validar
        }
        return [{ id: c.id, name: c.function.name, input }];
      });
      return { text: msg.content ?? '', toolCalls, raw: { role: 'assistant', content: msg.content, tool_calls: msg.tool_calls }, model: res.model, inputTokens: res.usage?.prompt_tokens ?? 0, outputTokens: res.usage?.completion_tokens ?? 0 };
    } catch (e) {
      this.wrap(e);
    }
  }

  async readDocument(file: DocFile, cfg: AiModelConfig): Promise<ReadResult> {
    const b64 = file.data.toString('base64');
    const part: OpenAI.Chat.ChatCompletionContentPart =
      file.kind === 'pdf' ? { type: 'file', file: { filename: 'comprobante.pdf', file_data: `data:application/pdf;base64,${b64}` } } : { type: 'image_url', image_url: { url: `data:image/${file.kind};base64,${b64}` } };
    try {
      const res = await this.client(cfg).chat.completions.create({
        ...this.params(cfg),
        messages: [
          { role: 'system', content: SYSTEM_READ },
          { role: 'user', content: [part, { type: 'text', text: INSTRUCTIONS_READ }] },
        ],
        response_format: { type: 'json_schema', json_schema: { name: 'comprobante', schema: EXTRACTION_JSON_SCHEMA, strict: true } },
      });
      const choice = res.choices[0];
      if (choice?.finish_reason === 'length') throw new AppError('VALIDATION_ERROR', 422, 'El comprobante tiene demasiados renglones para leerlo de una vez. Cargalo a mano o en partes.');
      return { extraction: parseExtraction(choice?.message.content ?? ''), model: res.model, inputTokens: res.usage?.prompt_tokens ?? 0, outputTokens: res.usage?.completion_tokens ?? 0 };
    } catch (e) {
      this.wrap(e);
    }
  }

  async ping(cfg: AiModelConfig) {
    const t = Date.now();
    try {
      const r = await this.client(cfg).chat.completions.create({ ...this.params({ ...cfg, maxTokens: 256 }), messages: [{ role: 'user', content: 'Respondé solo: ok' }] });
      return { model: r.model, latencyMs: Date.now() - t };
    } catch (e) {
      this.wrap(e);
    }
  }
}
