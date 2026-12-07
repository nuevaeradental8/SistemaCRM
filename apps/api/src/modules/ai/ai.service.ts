import { Body, Controller, Get, Injectable, Logger, Post, Put, Query, Req } from '@nestjs/common';
import { InjectConnection, InjectModel } from '@nestjs/mongoose';
import { AI_PROVIDERS, aiKeySchema, aiTestSchema, type AiModelConfig, type AiProvider, type AiUse } from '@ned/shared';
import type { Request } from 'express';
import { Types, type Connection, type Model } from 'mongoose';
import { z } from 'zod';
import { Auth, clientIp, RequirePermission, RequireRecentAuth, type AuthContext } from '../../common/auth-context';
import { config } from '../../common/config';
import { decryptField, encryptField, type EncryptedField } from '../../common/crypto';
import { AppError } from '../../common/errors';
import { Zod } from '../../common/validation';
import { AuditService } from '../audit/audit.service';
import { notify } from '../invoicing/arca.service';
import { MailService } from '../mail/mail.service';
import { SettingsService } from '../settings/settings.service';
import { AnthropicProvider } from './anthropic';
import { FakeLlm } from './fake';
import { GeminiProvider } from './gemini';
import { OpenAiProvider } from './openai';
import type { AgentMessage, ChatResult, DocFile, LlmProvider, ToolDef } from './types';

type AiKey = { keyEnc: EncryptedField; last4: string; setAt: Date; setBy: string | null };
type Usage = { at: Date; kind: string; use: string; provider: string; model: string; inputTokens: number; outputTokens: number; costUsd: number; userId: Types.ObjectId | null; ok: boolean; detail: string };

const PROVIDER_NAME = Object.fromEntries(AI_PROVIDERS) as Record<AiProvider, string>;
const month = (d = new Date()) => new Intl.DateTimeFormat('sv-SE', { timeZone: 'America/Argentina/Buenos_Aires', year: 'numeric', month: '2-digit' }).format(d);
/** Primer instante del mes (hora Argentina, UTC-3) en UTC. */
const monthStart = (m: string) => new Date(`${m}-01T03:00:00.000Z`);
const nextMonth = (m: string) => {
  const [y, mm] = m.split('-').map(Number) as [number, number];
  return mm === 12 ? `${y + 1}-01` : `${y}-${String(mm + 1).padStart(2, '0')}`;
};

/**
 * 10.6.1–10.6.2 y 10.6.6: un modelo por uso (conversación, lectura de comprobantes, rápido), cada uno de cualquier
 * proveedor; una clave cifrada por proveedor; consumo con costo estimado y tope mensual. Todo se lee de la base en
 * cada llamada, así un cambio en Configuración rige sin reiniciar.
 */
@Injectable()
export class AiService {
  private readonly log = new Logger('IA');

  constructor(
    @InjectModel('AiUsage') private readonly usage: Model<Usage>,
    @InjectConnection() private readonly conn: Connection,
    private readonly settings: SettingsService,
    private readonly audit: AuditService,
    private readonly mail: MailService,
  ) {}

  private async keys(): Promise<Partial<Record<AiProvider, AiKey>>> {
    const s = (await this.settings.get()) as unknown as { aiKeys?: Partial<Record<AiProvider, AiKey>>; aiKey?: AiKey };
    // La clave de la Etapa 7 (solo Anthropic) sigue sirviendo hasta que se reemplace.
    return { ...(s.aiKey && { anthropic: s.aiKey }), ...s.aiKeys };
  }

  /** LLM_API_KEY del .env es solo el valor inicial (17) del proveedor de LLM_PROVIDER; si hay clave guardada, manda esa. */
  private envKey(p: AiProvider) {
    const c = config();
    return c.LLM_PROVIDER === p ? (c.LLM_API_KEY ?? null) : null;
  }

  async modelFor(use: AiUse): Promise<AiModelConfig> {
    return (await this.settings.get()).ai.models[use] as AiModelConfig;
  }

  async provider(use: AiUse): Promise<{ p: LlmProvider; cfg: AiModelConfig }> {
    const cfg = await this.modelFor(use);
    if (config().LLM_PROVIDER === 'fake') return { p: new FakeLlm(), cfg };
    const stored = (await this.keys())[cfg.provider];
    const apiKey = stored ? decryptField(stored.keyEnc) : this.envKey(cfg.provider);
    if (!apiKey) throw new AppError('VALIDATION_ERROR', 400, `Falta la clave de ${PROVIDER_NAME[cfg.provider]}. Cargala en Configuración → Agente e integraciones.`);
    const p = cfg.provider === 'openai' ? new OpenAiProvider(apiKey) : cfg.provider === 'gemini' ? new GeminiProvider(apiKey) : new AnthropicProvider(apiKey);
    return { p, cfg };
  }

  private price(model: string, inTok: number, outTok: number, prices: { model: string; inputUsdPerMTok: number; outputUsdPerMTok: number }[]) {
    const p = prices.find((x) => x.model === model) ?? prices.find((x) => model.startsWith(x.model));
    return p ? (inTok * p.inputUsdPerMTok + outTok * p.outputUsdPerMTok) / 1e6 : 0;
  }

  /** Registra el consumo, avisa al 80% del tope y, si la clave falló, avisa al admin (10.6.2). Nunca guarda la clave. */
  private async record(kind: string, use: AiUse, cfg: AiModelConfig, r: { model: string; inputTokens: number; outputTokens: number } | null, userId: string | null, error: unknown, detail: string) {
    const s = (await this.settings.get()).ai;
    const before = await this.monthSpend();
    const costUsd = r ? this.price(r.model, r.inputTokens, r.outputTokens, s.prices) || this.price(cfg.model, r.inputTokens, r.outputTokens, s.prices) : 0;
    await this.usage.create({
      at: new Date(),
      kind,
      use,
      provider: cfg.provider,
      model: r?.model ?? cfg.model,
      inputTokens: r?.inputTokens ?? 0,
      outputTokens: r?.outputTokens ?? 0,
      costUsd,
      userId: userId ? new Types.ObjectId(userId) : null,
      ok: !error,
      detail: (error ? (error as Error).message : detail).slice(0, 300),
    });
    const budget = s.monthlyBudgetUsd;
    if (budget && before < (budget * s.alertAtPct) / 100 && before + costUsd >= (budget * s.alertAtPct) / 100) {
      await notify(this.conn, await this.settings.get(), this.mail, 'ai.budget', `Consumo de IA al ${s.alertAtPct}% del tope`, `El consumo estimado de IA del mes llegó a US$ ${(before + costUsd).toFixed(2)} de un tope de US$ ${budget}. Al 100% el bot deriva las conversaciones a una persona.`).catch(() => undefined);
    }
    if (error instanceof AppError && (error.details as { keyError?: boolean } | undefined)?.keyError) {
      await notify(this.conn, await this.settings.get(), this.mail, 'ai.key_error', 'La clave de IA falló', `${error.message}`).catch(() => undefined);
    }
  }

  async monthSpend(m = month()) {
    const [r] = await this.usage.aggregate<{ usd: number }>([{ $match: { at: { $gte: monthStart(m), $lt: monthStart(nextMonth(m)) } } }, { $group: { _id: null, usd: { $sum: '$costUsd' } } }]);
    return r?.usd ?? 0;
  }

  /** Tope mensual alcanzado: el bot deriva todo a una persona en lugar de cortar la atención (10.6.1). */
  async overBudget() {
    const b = (await this.settings.get()).ai.monthlyBudgetUsd;
    return b !== null && (await this.monthSpend()) >= b;
  }

  async chat(req: { system: string; messages: AgentMessage[]; tools: ToolDef[] }, meta: { kind: string; userId?: string | null; dryRun?: boolean }): Promise<ChatResult & { provider: AiProvider }> {
    const { p, cfg } = await this.provider('chat');
    try {
      const r = await p.chat(req, cfg);
      await this.record(meta.kind, 'chat', cfg, r, meta.userId ?? null, null, r.toolCalls.map((t) => t.name).join(', '));
      return { ...r, provider: cfg.provider };
    } catch (e) {
      await this.record(meta.kind, 'chat', cfg, null, meta.userId ?? null, e, '');
      throw e;
    }
  }

  /** Lee un comprobante de proveedor (7.7) y registra el consumo. */
  async readDocument(file: DocFile, userId: string | null) {
    const { p, cfg } = await this.provider('vision');
    try {
      const r = await p.readDocument(file, cfg);
      await this.record('vision.goods_receipt', 'vision', cfg, r, userId, null, `${file.kind}, ${file.data.length} bytes`);
      return r;
    } catch (e) {
      await this.record('vision.goods_receipt', 'vision', cfg, null, userId, e, '');
      if (!(e instanceof AppError)) this.log.error(`Lectura de comprobante: ${(e as Error).message}`);
      throw e;
    }
  }

  async status() {
    const s = (await this.settings.get()).ai;
    const keys = await this.keys();
    const names = new Map<string, string>();
    for (const k of Object.values(keys)) {
      if (k?.setBy && !names.has(k.setBy)) names.set(k.setBy, (await this.conn.model('User').findById(k.setBy, { name: 1 }).lean<{ name: string }>())?.name ?? '');
    }
    const lastErr = await this.usage.findOne({ ok: false }, { at: 1, detail: 1, provider: 1 }).sort({ at: -1 }).lean();
    const lastOk = await this.usage.findOne({ ok: true }, { at: 1 }).sort({ at: -1 }).lean();
    return {
      ...s,
      simulated: config().LLM_PROVIDER === 'fake',
      // Solo los últimos 4 caracteres, la fecha y quién la cargó: la clave nunca vuelve al frontend (10.6.2).
      keys: Object.fromEntries(
        AI_PROVIDERS.map(([p]) => {
          const k = keys[p];
          return [p, k ? { hasKey: true, fromEnv: false, last4: k.last4, setAt: k.setAt, setBy: k.setBy ? (names.get(k.setBy) ?? null) : null } : { hasKey: !!this.envKey(p), fromEnv: !!this.envKey(p), last4: null, setAt: null, setBy: null }];
        }),
      ),
      lastError: lastErr && (!lastOk || lastErr.at > lastOk.at) ? { at: lastErr.at, message: lastErr.detail, provider: lastErr.provider } : null,
    };
  }

  /** Reemplazar la clave: explícito, con contraseña reciente; queda en la auditoría sin el valor (10.6.2). */
  async setKey(provider: AiProvider, apiKey: string, who: { userId: string; ip?: string }) {
    const info: AiKey = { keyEnc: encryptField(apiKey), last4: apiKey.slice(-4), setAt: new Date(), setBy: who.userId };
    await this.conn.collection('settings').updateOne({ _id: 'main' as never }, { $set: { [`aiKeys.${provider}`]: info }, ...(provider === 'anthropic' && { $unset: { aiKey: '' } }), $inc: { version: 1 } });
    this.settings.invalidate();
    await this.audit.record(who, { action: 'settings.ai_key', entity: 'settings', entityId: 'ai', details: { provider, last4: info.last4 } });
    return this.status();
  }

  /** "Probar conexión": llamada mínima con el modelo de ese uso; muestra latencia y el modelo que respondió. */
  async test(use: AiUse) {
    const cfg = await this.modelFor(use);
    try {
      const { p } = await this.provider(use);
      return { ok: true, provider: cfg.provider, ...(await p.ping(cfg)) };
    } catch (e) {
      await this.record('test', use, cfg, null, null, e, '');
      return { ok: false, provider: cfg.provider, message: (e as Error).message };
    }
  }

  /** 10.6.6: consumo del mes por modelo, costo estimado y conversaciones atendidas o derivadas. */
  async monthUsage(m = month()) {
    if (!/^\d{4}-\d{2}$/.test(m)) throw new AppError('VALIDATION_ERROR', 400, 'Mes inválido (AAAA-MM)');
    const range = { $gte: monthStart(m), $lt: monthStart(nextMonth(m)) };
    const byModel = await this.usage.aggregate<{ _id: { provider: string; model: string }; calls: number; errors: number; inputTokens: number; outputTokens: number; costUsd: number }>([
      { $match: { at: range } },
      { $group: { _id: { provider: '$provider', model: '$model' }, calls: { $sum: 1 }, errors: { $sum: { $cond: ['$ok', 0, 1] } }, inputTokens: { $sum: '$inputTokens' }, outputTokens: { $sum: '$outputTokens' }, costUsd: { $sum: '$costUsd' } } },
      { $sort: { costUsd: -1 } },
    ]);
    const msgs = this.conn.collection('whatsappMessages');
    const [attended, handoffs] = await Promise.all([
      msgs.distinct('conversationId', { at: range, 'agentRun.model': { $exists: true } }).then((x) => x.length),
      msgs.distinct('conversationId', { at: range, direction: 'system', kind: 'handoff' }).then((x) => x.length),
    ]);
    const s = (await this.settings.get()).ai;
    const total = byModel.reduce((a, r) => a + r.costUsd, 0);
    return {
      month: m,
      models: byModel.map((r) => ({ provider: r._id.provider, model: r._id.model, calls: r.calls, errors: r.errors, inputTokens: r.inputTokens, outputTokens: r.outputTokens, costUsd: r.costUsd })),
      totalUsd: total,
      budgetUsd: s.monthlyBudgetUsd,
      pct: s.monthlyBudgetUsd ? Math.round((total / s.monthlyBudgetUsd) * 100) : null,
      conversationsAttended: attended,
      handoffs,
    };
  }
}

@Controller('settings/ai')
export class AiController {
  constructor(private readonly ai: AiService) {}

  @Get('status')
  @RequirePermission('settings.agent')
  status() {
    return this.ai.status();
  }

  @Put('api-key')
  @RequirePermission('settings.agent')
  @RequireRecentAuth()
  setKey(@Body(new Zod(aiKeySchema)) body: z.infer<typeof aiKeySchema>, @Auth() a: AuthContext, @Req() req: Request) {
    return this.ai.setKey(body.provider, body.apiKey, { userId: a.userId, ip: clientIp(req) });
  }

  @Post('test')
  @RequirePermission('settings.agent')
  test(@Body(new Zod(aiTestSchema)) body: z.infer<typeof aiTestSchema>) {
    return this.ai.test(body.use);
  }

  @Get('usage')
  @RequirePermission('settings.agent')
  usage(@Query('month') m?: string) {
    return this.ai.monthUsage(m || undefined);
  }
}
