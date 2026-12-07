import { ApiError, GoogleGenAI, type Content, type GenerateContentConfig } from '@google/genai';
import type { AiModelConfig } from '@ned/shared';
import { AppError } from '../../common/errors';
import { EXTRACTION_JSON_SCHEMA, INSTRUCTIONS_READ, parseExtraction, providerError, SYSTEM_READ, type AgentMessage, type ChatResult, type DocFile, type LlmProvider, type ReadResult, type ToolDef } from './types';

/** Adaptador de Google (Gemini): herramientas como `functionDeclarations` y salida JSON con esquema. */
export class GeminiProvider implements LlmProvider {
  readonly name = 'Gemini';
  constructor(
    private readonly apiKey: string,
    /** Solo para los tests de traducción contra un servidor local. */
    private readonly baseUrl?: string,
  ) {}

  private client(cfg: AiModelConfig) {
    return new GoogleGenAI({ apiKey: this.apiKey, httpOptions: { timeout: cfg.timeoutMs, ...(this.baseUrl && { baseUrl: this.baseUrl }) } });
  }

  private config(cfg: AiModelConfig): GenerateContentConfig {
    return { maxOutputTokens: cfg.maxTokens, ...(cfg.temperature !== null && { temperature: cfg.temperature }) };
  }

  private wrap(e: unknown): never {
    if (e instanceof AppError) throw e;
    if (e instanceof ApiError) throw providerError(this.name, e.status, false);
    if ((e as Error)?.name === 'AbortError' || /timeout|timed out/i.test((e as Error)?.message ?? '')) throw providerError(this.name, undefined, true);
    throw e;
  }

  async chat(req: { system: string; messages: AgentMessage[]; tools: ToolDef[] }, cfg: AiModelConfig): Promise<ChatResult> {
    const contents: Content[] = req.messages.map((m) => {
      if (m.role === 'user') return { role: 'user', parts: [{ text: m.text }] };
      if (m.role === 'tool') return { role: 'user', parts: m.results.map((r) => ({ functionResponse: { id: r.id, name: r.name, response: { output: r.output } } })) };
      // Se reenvía el contenido original (con las firmas de razonamiento de las llamadas a funciones).
      if (m.raw && m.provider === 'gemini') return m.raw as Content;
      return { role: 'model', parts: [{ text: m.text || '…' }] };
    });
    try {
      const res = await this.client(cfg).models.generateContent({
        model: cfg.model,
        contents,
        config: { ...this.config(cfg), systemInstruction: req.system, tools: [{ functionDeclarations: req.tools.map((t) => ({ name: t.name, description: t.description, parametersJsonSchema: t.schema })) }] },
      });
      const raw = res.candidates?.[0]?.content ?? { role: 'model', parts: [] };
      const toolCalls = (res.functionCalls ?? []).map((c, i) => ({ id: c.id ?? `${c.name}-${i}`, name: c.name ?? '', input: c.args ?? {} }));
      const text = (raw.parts ?? []).flatMap((p) => (p.text && !p.thought ? [p.text] : [])).join('');
      return { text, toolCalls, raw, model: res.modelVersion ?? cfg.model, inputTokens: res.usageMetadata?.promptTokenCount ?? 0, outputTokens: res.usageMetadata?.candidatesTokenCount ?? 0 };
    } catch (e) {
      this.wrap(e);
    }
  }

  async readDocument(file: DocFile, cfg: AiModelConfig): Promise<ReadResult> {
    const mimeType = file.kind === 'pdf' ? 'application/pdf' : `image/${file.kind}`;
    try {
      const res = await this.client(cfg).models.generateContent({
        model: cfg.model,
        contents: [{ role: 'user', parts: [{ inlineData: { mimeType, data: file.data.toString('base64') } }, { text: INSTRUCTIONS_READ }] }],
        config: { ...this.config(cfg), systemInstruction: SYSTEM_READ, responseMimeType: 'application/json', responseJsonSchema: EXTRACTION_JSON_SCHEMA },
      });
      return { extraction: parseExtraction(res.text ?? ''), model: res.modelVersion ?? cfg.model, inputTokens: res.usageMetadata?.promptTokenCount ?? 0, outputTokens: res.usageMetadata?.candidatesTokenCount ?? 0 };
    } catch (e) {
      this.wrap(e);
    }
  }

  async ping(cfg: AiModelConfig) {
    const t = Date.now();
    try {
      const r = await this.client(cfg).models.generateContent({ model: cfg.model, contents: 'Respondé solo: ok', config: { maxOutputTokens: 256 } });
      return { model: r.modelVersion ?? cfg.model, latencyMs: Date.now() - t };
    } catch (e) {
      this.wrap(e);
    }
  }
}
