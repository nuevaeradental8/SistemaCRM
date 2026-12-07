import type { AiModelConfig } from '@ned/shared';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { AnthropicProvider } from '../src/modules/ai/anthropic';
import { GeminiProvider } from '../src/modules/ai/gemini';
import { OpenAiProvider } from '../src/modules/ai/openai';
import type { AgentMessage, LlmProvider, ToolDef } from '../src/modules/ai/types';

// Traducción de cada adaptador (10.6.1) contra un servidor local que responde con el formato de cada proveedor:
// herramientas, llamadas, resultados, reenvío del mensaje original, lectura de comprobantes y errores de clave.
// No llama a ningún servicio externo.

type Reply = { status?: number; body: unknown };
let server: Server;
let base = '';
const calls: { path: string; headers: Record<string, string | string[] | undefined>; body: Record<string, unknown> }[] = [];
let replies: Reply[] = [];

beforeAll(async () => {
  server = createServer((req, res) => {
    let raw = '';
    req.on('data', (c) => (raw += c));
    req.on('end', () => {
      calls.push({ path: req.url ?? '', headers: req.headers, body: raw ? (JSON.parse(raw) as Record<string, unknown>) : {} });
      const r = replies.shift() ?? { status: 500, body: { error: { message: 'sin respuesta preparada' } } };
      res.writeHead(r.status ?? 200, { 'content-type': 'application/json' });
      res.end(JSON.stringify(r.body));
    });
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
afterAll(() => new Promise<void>((r) => server.close(() => r())));
beforeEach(() => {
  calls.length = 0;
  replies = [];
});

const tool: ToolDef = { name: 'buscar_productos', description: 'Busca', schema: { type: 'object', properties: { texto: { type: 'string' } }, required: ['texto'], additionalProperties: false } };
const cfg = (model: string, extra: Partial<AiModelConfig> = {}): AiModelConfig => ({ provider: 'anthropic', model, effort: null, temperature: null, maxTokens: 1_000, timeoutMs: 5_000, ...extra });
const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==', 'base64');
const extraction = { supplierName: 'Prov', cuit: '30-1', docType: 'Remito', docNumber: '0001-00000001', docDate: '01/12/2026', items: [{ code: null, description: 'Guantes M', qty: 2, unitCost: 100 }] };

/** Un turno con herramienta y la vuelta con su resultado, igual para los tres. */
async function toolRound(p: LlmProvider, c: AiModelConfig, provider: string) {
  const first = await p.chat({ system: 'reglas', messages: [{ role: 'user', text: '¿tienen guantes?' }], tools: [tool] }, c);
  expect(first.toolCalls).toEqual([{ id: expect.any(String), name: 'buscar_productos', input: { texto: 'guantes' } }]);
  expect(first.inputTokens).toBe(10);
  const history: AgentMessage[] = [
    { role: 'user', text: '¿tienen guantes?' },
    { role: 'assistant', text: first.text, toolCalls: first.toolCalls, raw: first.raw, provider },
    { role: 'tool', results: [{ id: first.toolCalls[0]!.id, name: 'buscar_productos', output: '{"productos":[]}' }] },
  ];
  const second = await p.chat({ system: 'reglas', messages: history, tools: [tool] }, c);
  expect(second.text).toBe('No tenemos.');
  return first;
}

describe('Anthropic', () => {
  const p = () => new AnthropicProvider('sk-ant-test', base);

  it('herramientas estrictas, esfuerzo, reintento del lado del servidor y reenvío del contenido original', async () => {
    replies = [
      { body: { id: 'm1', type: 'message', role: 'assistant', model: 'claude-opus-5-5', content: [{ type: 'text', text: 'Busco.' }, { type: 'tool_use', id: 'toolu_1', name: 'buscar_productos', input: { texto: 'guantes' } }], stop_reason: 'tool_use', usage: { input_tokens: 10, output_tokens: 5 } } },
      { body: { id: 'm2', type: 'message', role: 'assistant', model: 'claude-opus-5-5', content: [{ type: 'text', text: 'No tenemos.' }], stop_reason: 'end_turn', usage: { input_tokens: 20, output_tokens: 3 } } },
    ];
    await toolRound(p(), cfg('claude-opus-5-5', { effort: 'medium' }), 'anthropic');
    expect(calls[0]!.body).toMatchObject({ model: 'claude-opus-5-5', system: 'reglas', tools: [{ name: 'buscar_productos', strict: true }], output_config: { effort: 'medium' }, fallbacks: 'default' });
    expect(calls[0]!.body).not.toHaveProperty('temperature');
    expect(String(calls[0]!.headers['anthropic-beta'])).toContain('server-side-fallback-2026-07-01');
    const msgs = calls[1]!.body.messages as { role: string; content: unknown }[];
    expect(msgs[1]).toEqual({ role: 'assistant', content: [{ type: 'text', text: 'Busco.' }, { type: 'tool_use', id: 'toolu_1', name: 'buscar_productos', input: { texto: 'guantes' } }] });
    expect(msgs[2]).toEqual({ role: 'user', content: [{ type: 'tool_result', tool_use_id: 'toolu_1', content: '{"productos":[]}' }] });
  });

  it('sin reintento del servidor en modelos que no lo soportan; lectura con salida JSON; clave inválida', async () => {
    replies = [{ body: { id: 'm', type: 'message', role: 'assistant', model: 'claude-haiku-5-5', content: [{ type: 'text', text: JSON.stringify(extraction) }], stop_reason: 'end_turn', usage: { input_tokens: 1, output_tokens: 1 } } }];
    const r = await p().readDocument({ kind: 'png', data: PNG }, cfg('claude-haiku-5-5'));
    expect(r.extraction.items[0]!.description).toBe('Guantes M');
    expect(calls[0]!.body).not.toHaveProperty('fallbacks');
    expect(calls[0]!.body).toMatchObject({ output_config: { format: { type: 'json_schema' } } });
    expect((calls[0]!.body.messages as { content: { type: string }[] }[])[0]!.content[0]!.type).toBe('image');
    replies = [{ status: 401, body: { type: 'error', error: { type: 'authentication_error', message: 'invalid x-api-key' } } }];
    await expect(p().ping(cfg('claude-haiku-5-5'))).rejects.toThrow(/clave de Anthropic no es válida/);
  });
});

describe('OpenAI', () => {
  const p = () => new OpenAiProvider('sk-test', base);

  it('funciones estrictas, mensaje original con tool_calls y resultados como mensajes "tool"', async () => {
    replies = [
      { body: { id: 'c1', object: 'chat.completion', created: 1, model: 'gpt-5', choices: [{ index: 0, finish_reason: 'tool_calls', message: { role: 'assistant', content: null, refusal: null, tool_calls: [{ id: 'call_1', type: 'function', function: { name: 'buscar_productos', arguments: '{"texto":"guantes"}' } }] } }], usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 } } },
      { body: { id: 'c2', object: 'chat.completion', created: 1, model: 'gpt-5', choices: [{ index: 0, finish_reason: 'stop', message: { role: 'assistant', content: 'No tenemos.', refusal: null } }], usage: { prompt_tokens: 20, completion_tokens: 3, total_tokens: 23 } } },
    ];
    await toolRound(p(), cfg('gpt-5', { provider: 'openai', effort: 'low', temperature: 0.3 }), 'openai');
    expect(calls[0]!.path).toContain('/chat/completions');
    expect(calls[0]!.body).toMatchObject({ model: 'gpt-5', max_completion_tokens: 1_000, reasoning_effort: 'low', temperature: 0.3, tools: [{ type: 'function', function: { name: 'buscar_productos', strict: true } }] });
    const msgs = calls[1]!.body.messages as Record<string, unknown>[];
    expect(msgs[0]).toEqual({ role: 'system', content: 'reglas' });
    expect(msgs[2]).toMatchObject({ role: 'assistant', tool_calls: [{ id: 'call_1' }] });
    expect(msgs[3]).toEqual({ role: 'tool', tool_call_id: 'call_1', content: '{"productos":[]}' });
  });

  it('lectura de un PDF con json_schema estricto; clave inválida', async () => {
    replies = [{ body: { id: 'c', object: 'chat.completion', created: 1, model: 'gpt-5', choices: [{ index: 0, finish_reason: 'stop', message: { role: 'assistant', content: JSON.stringify(extraction), refusal: null } }], usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 } } }];
    const r = await p().readDocument({ kind: 'pdf', data: Buffer.from('%PDF-1.4') }, cfg('gpt-5', { provider: 'openai' }));
    expect(r.extraction.docNumber).toBe('0001-00000001');
    expect(calls[0]!.body).toMatchObject({ response_format: { type: 'json_schema', json_schema: { strict: true } } });
    expect(JSON.stringify(calls[0]!.body.messages)).toContain('data:application/pdf;base64,');
    replies = [{ status: 401, body: { error: { message: 'Incorrect API key', type: 'invalid_request_error' } } }];
    await expect(p().ping(cfg('gpt-5', { provider: 'openai' }))).rejects.toThrow(/clave de OpenAI no es válida/);
  });
});

describe('Gemini', () => {
  const p = () => new GeminiProvider('gm-test', base);

  it('functionDeclarations, reenvío del contenido original y functionResponse', async () => {
    const modelTurn = { role: 'model', parts: [{ functionCall: { id: 'fc_1', name: 'buscar_productos', args: { texto: 'guantes' } }, thoughtSignature: 'firma' }] };
    replies = [
      { body: { candidates: [{ content: modelTurn, finishReason: 'STOP' }], usageMetadata: { promptTokenCount: 10, candidatesTokenCount: 5 }, modelVersion: 'gemini-2.5-flash' } },
      { body: { candidates: [{ content: { role: 'model', parts: [{ text: 'No tenemos.' }] }, finishReason: 'STOP' }], usageMetadata: { promptTokenCount: 20, candidatesTokenCount: 3 }, modelVersion: 'gemini-2.5-flash' } },
    ];
    await toolRound(p(), cfg('gemini-2.5-flash', { provider: 'gemini', temperature: 0.2 }), 'gemini');
    expect(calls[0]!.path).toContain('gemini-2.5-flash:generateContent');
    expect(calls[0]!.body).toMatchObject({ systemInstruction: { parts: [{ text: 'reglas' }] }, tools: [{ functionDeclarations: [{ name: 'buscar_productos' }] }], generationConfig: { temperature: 0.2, maxOutputTokens: 1_000 } });
    const contents = calls[1]!.body.contents as { role: string; parts: Record<string, unknown>[] }[];
    expect(contents[1]).toEqual(modelTurn); // con la firma de razonamiento
    expect(contents[2]).toEqual({ role: 'user', parts: [{ functionResponse: { id: 'fc_1', name: 'buscar_productos', response: { output: '{"productos":[]}' } } }] });
  });

  it('lectura con responseJsonSchema; clave inválida', async () => {
    replies = [{ body: { candidates: [{ content: { role: 'model', parts: [{ text: JSON.stringify(extraction) }] } }], usageMetadata: { promptTokenCount: 1, candidatesTokenCount: 1 } } }];
    const r = await p().readDocument({ kind: 'jpeg', data: PNG }, cfg('gemini-2.5-flash', { provider: 'gemini' }));
    expect(r.extraction.supplierName).toBe('Prov');
    expect(calls[0]!.body).toMatchObject({ generationConfig: { responseMimeType: 'application/json' } });
    expect(JSON.stringify(calls[0]!.body)).toContain('image/jpeg');
    replies = [{ status: 403, body: { error: { code: 403, message: 'API key not valid', status: 'PERMISSION_DENIED' } } }];
    await expect(p().ping(cfg('gemini-2.5-flash', { provider: 'gemini' }))).rejects.toThrow(/clave de Gemini no es válida/);
  });
});
