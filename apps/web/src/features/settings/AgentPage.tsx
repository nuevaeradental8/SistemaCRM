import { AI_PROVIDERS, AI_USES, MODEL_EXAMPLES, type AiModelConfig, type AiProvider, type AiUse } from '@ned/shared';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useState } from 'react';
import { useSearchParams } from 'react-router';
import { SectionHeader } from '../../app/Layout';
import { SETTINGS_TABS } from '../../app/nav';
import { errorText, Field, useToast } from '../../components/ui';
import { api } from '../../lib/api';
import { fmtDateTime } from '../../lib/format';
import { BehaviorCard, InstructionsCard, PlaygroundCard } from './AgentBehavior';
import { SettingsNotice } from './BusinessPage';
import { SettingsCard, ToConfirm, useSectionForm, useSettings, type Settings } from './common';
import { RetentionCard, WebhooksCard, WhatsappCards } from './Integrations';

interface KeyInfo {
  hasKey: boolean;
  fromEnv: boolean;
  last4: string | null;
  setAt: string | null;
  setBy: string | null;
}
interface AiStatus {
  simulated: boolean;
  keys: Record<AiProvider, KeyInfo>;
  lastError: { at: string; message: string; provider: string } | null;
}
interface Usage {
  month: string;
  models: { provider: string; model: string; calls: number; errors: number; inputTokens: number; outputTokens: number; costUsd: number }[];
  totalUsd: number;
  budgetUsd: number | null;
  pct: number | null;
  conversationsAttended: number;
  handoffs: number;
}

const PARTS = [
  ['ia', 'Inteligencia artificial'],
  ['agente', 'Agente'],
  ['whatsapp', 'WhatsApp'],
  ['webhooks', 'Webhooks'],
  ['conservacion', 'Conservación'],
] as const;
const providerName = (p: string) => AI_PROVIDERS.find(([k]) => k === p)?.[1] ?? p;
const usd = (n: number) => `US$ ${n.toLocaleString('es-AR', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;

/** 10.6 Configuración → Agente e integraciones: todo se cambia desde acá y rige sin reiniciar el servidor. */
export function AgentPage() {
  const { data } = useSettings();
  const [params, setParams] = useSearchParams();
  const part = params.get('p') ?? 'ia';
  // Instrucciones sin guardar: el chat de prueba las usa antes de publicarlas.
  const [draft, setDraft] = useState<string | null>(null);
  return (
    <>
      <SectionHeader title="Configuración" tabs={SETTINGS_TABS} />
      <SettingsNotice />
      <div className="seg" role="group" aria-label="Partes de Agente e integraciones" style={{ marginBottom: 14, maxWidth: '100%', overflowX: 'auto' }}>
        {PARTS.map(([k, l]) => (
          <button key={k} type="button" aria-pressed={part === k} onClick={() => setParams({ p: k }, { replace: true })}>
            {l}
          </button>
        ))}
      </div>
      {data && (
        <div className="stack">
          {part === 'ia' && (
            <>
              <ModelsCard s={data} />
              <KeysCard />
              <UsageCard />
            </>
          )}
          {part === 'agente' && (
            <>
              <BehaviorCard s={data} />
              <InstructionsCard draft={draft} setDraft={setDraft} />
              <PlaygroundCard draft={draft} />
            </>
          )}
          {part === 'whatsapp' && <WhatsappCards s={data} />}
          {part === 'webhooks' && <WebhooksCard />}
          {part === 'conservacion' && <RetentionCard s={data} />}
        </div>
      )}
    </>
  );
}

function ModelsCard({ s }: { s: Settings }) {
  const f = useSectionForm('ai', s.ai);
  const toast = useToast();
  const [testing, setTesting] = useState<AiUse | null>(null);
  const v = f.value!;
  const setModel = (use: AiUse, patch: Partial<AiModelConfig>) => f.set('models', { ...v.models, [use]: { ...v.models[use], ...patch } });
  const test = async (use: AiUse) => {
    setTesting(use);
    try {
      const r = await api<{ ok: boolean; provider: string; model?: string; latencyMs?: number; message?: string }>('/settings/ai/test', { method: 'POST', body: { use } });
      toast(r.ok ? `Funciona: respondió ${r.model} en ${r.latencyMs} ms` : `No funciona: ${r.message}`, !r.ok);
    } catch (e) {
      toast(errorText(e), true);
    } finally {
      setTesting(null);
    }
  };
  return (
    <SettingsCard title="Modelos de IA" locked historyOf="ai" onSubmit={f.save} saving={f.saving} error={f.error} dirty={f.isDirty} onReset={f.reset}>
      <p className="sub" style={{ margin: 0 }}>
        Cada uso puede ir con un proveedor distinto: Anthropic (Claude), OpenAI (ChatGPT) o Google (Gemini). Cargá la clave de cada proveedor que uses. <ToConfirm show={s.toConfirm.includes('ai.models')} />
      </p>
      {AI_USES.map(([use, label]) => {
        const m = v.models[use];
        return (
          <fieldset key={use} className="panel" style={{ padding: 12, margin: 0 }}>
            <legend style={{ fontWeight: 600, padding: '0 4px' }}>{label}</legend>
            <div className="formgrid">
              <Field label="Proveedor">
                <select value={m.provider} onChange={(e) => setModel(use, { provider: e.target.value as AiProvider, model: MODEL_EXAMPLES[e.target.value as AiProvider][0]!, temperature: null, effort: e.target.value === 'anthropic' ? 'medium' : null })}>
                  {AI_PROVIDERS.map(([k, l]) => (
                    <option key={k} value={k}>
                      {l}
                    </option>
                  ))}
                </select>
              </Field>
              <Field label="Modelo" hint="Cualquier modelo que ofrezca el proveedor.">
                <input list={`models-${use}`} value={m.model} onChange={(e) => setModel(use, { model: e.target.value.trim() })} />
                <datalist id={`models-${use}`}>
                  {MODEL_EXAMPLES[m.provider].map((x) => (
                    <option key={x} value={x} />
                  ))}
                </datalist>
              </Field>
              <Field label="Esfuerzo de razonamiento" hint={m.provider === 'gemini' ? 'Gemini no lo usa.' : 'Más esfuerzo: mejores respuestas, más lentas y caras.'}>
                <select value={m.effort ?? ''} onChange={(e) => setModel(use, { effort: (e.target.value || null) as AiModelConfig['effort'] })} disabled={m.provider === 'gemini'}>
                  <option value="">Por defecto</option>
                  <option value="low">Bajo</option>
                  <option value="medium">Medio</option>
                  <option value="high">Alto</option>
                </select>
              </Field>
              <Field label="Temperatura" hint={m.provider === 'anthropic' ? 'Los modelos actuales de Claude no la aceptan: se usa el esfuerzo.' : 'Vacía: la del modelo. Algunos modelos de razonamiento no la aceptan.'}>
                <input type="number" step="0.1" min={0} max={2} inputMode="decimal" disabled={m.provider === 'anthropic'} value={m.temperature ?? ''} onChange={(e) => setModel(use, { temperature: e.target.value === '' ? null : Number(e.target.value) })} />
              </Field>
              <Field label="Máximo de tokens de respuesta">
                <input type="number" min={256} max={64000} inputMode="numeric" value={m.maxTokens} onChange={(e) => setModel(use, { maxTokens: Math.round(Number(e.target.value)) })} />
              </Field>
              <Field label="Tiempo límite (segundos)">
                <input type="number" min={5} max={300} inputMode="numeric" value={m.timeoutMs / 1000} onChange={(e) => setModel(use, { timeoutMs: Math.round(Number(e.target.value) * 1000) })} />
              </Field>
            </div>
            <button type="button" className="btn sm" style={{ marginTop: 8 }} disabled={testing !== null || f.isDirty} title={f.isDirty ? 'Guardá antes de probar' : undefined} onClick={() => void test(use)}>
              {testing === use ? 'Probando…' : 'Probar conexión'}
            </button>
          </fieldset>
        );
      })}
      <div className="formgrid">
        <Field label={<>Tope mensual (US$) <ToConfirm show={s.toConfirm.includes('ai.monthlyBudgetUsd')} /></>} hint="Vacío: sin tope. Al llegar al tope, el bot deriva todo a una persona en lugar de cortar la atención.">
          <input type="number" min={0} step="1" inputMode="decimal" value={v.monthlyBudgetUsd ?? ''} onChange={(e) => f.set('monthlyBudgetUsd', e.target.value === '' ? null : Number(e.target.value))} />
        </Field>
        <Field label="Avisar al llegar al (%)">
          <input type="number" min={50} max={99} inputMode="numeric" value={v.alertAtPct} onChange={(e) => f.set('alertAtPct', Math.round(Number(e.target.value)))} />
        </Field>
      </div>
      <div>
        <b>
          Precios para estimar el costo (US$ por millón de tokens) <ToConfirm show={s.toConfirm.includes('ai.prices')} />
        </b>
        <div className="tablewrap" style={{ marginTop: 6 }}>
          <table className="rt">
            <thead>
              <tr>
                <th>Modelo</th>
                <th className="r">Entrada</th>
                <th className="r">Salida</th>
                <th />
              </tr>
            </thead>
            <tbody>
              {v.prices.map((p, i) => {
                const upd = (patch: Partial<typeof p>) => f.set('prices', v.prices.map((x, j) => (j === i ? { ...x, ...patch } : x)));
                return (
                  <tr key={i}>
                    <td data-label="Modelo">
                      <input aria-label="Modelo" value={p.model} onChange={(e) => upd({ model: e.target.value.trim() })} />
                    </td>
                    <td data-label="Entrada" className="r">
                      <input aria-label={`Precio de entrada de ${p.model}`} type="number" min={0} step="0.01" inputMode="decimal" value={p.inputUsdPerMTok} onChange={(e) => upd({ inputUsdPerMTok: Number(e.target.value) })} />
                    </td>
                    <td data-label="Salida" className="r">
                      <input aria-label={`Precio de salida de ${p.model}`} type="number" min={0} step="0.01" inputMode="decimal" value={p.outputUsdPerMTok} onChange={(e) => upd({ outputUsdPerMTok: Number(e.target.value) })} />
                    </td>
                    <td className="r full">
                      <button type="button" className="btn sm" onClick={() => f.set('prices', v.prices.filter((_, j) => j !== i))}>
                        Quitar
                      </button>
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
        <button type="button" className="btn sm" style={{ marginTop: 6 }} onClick={() => f.set('prices', [...v.prices, { model: '', inputUsdPerMTok: 0, outputUsdPerMTok: 0 }])}>
          Agregar precio
        </button>
      </div>
    </SettingsCard>
  );
}

function KeysCard() {
  const toast = useToast();
  const qc = useQueryClient();
  const st = useQuery({ queryKey: ['ai-status'], queryFn: () => api<AiStatus>('/settings/ai/status') }).data;
  const [keys, setKeys] = useState<Record<string, string>>({});
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const save = async (provider: AiProvider) => {
    setBusy(provider);
    setError(null);
    try {
      await api('/settings/ai/api-key', { method: 'PUT', body: { provider, apiKey: (keys[provider] ?? '').trim() } });
      setKeys((k) => ({ ...k, [provider]: '' }));
      await qc.invalidateQueries({ queryKey: ['ai-status'] });
      toast(`Clave de ${providerName(provider)} guardada (cifrada)`);
    } catch (e) {
      setError(errorText(e));
    } finally {
      setBusy(null);
    }
  };
  return (
    <SettingsCard title="Claves de API" locked error={error} hideSave>
      {st?.simulated && (
        <div className="banner info" role="status">
          Modo de prueba: se usa un proveedor simulado, sin llamar a ningún servicio.
        </div>
      )}
      {st?.lastError && (
        <div className="banner bad" role="alert">
          Último error ({providerName(st.lastError.provider)}, {fmtDateTime(st.lastError.at)}): {st.lastError.message}
        </div>
      )}
      <p className="sub" style={{ margin: 0 }}>
        Se guardan cifradas y nunca se vuelven a mostrar: solo los últimos 4 caracteres. Reemplazar una pide tu contraseña y queda en la auditoría.
      </p>
      {AI_PROVIDERS.map(([p, label]) => {
        const k = st?.keys[p];
        return (
          <div key={p} className="stack" style={{ gap: 6 }}>
            <div className="row" style={{ justifyContent: 'space-between', gap: 8 }}>
              <b>{label}</b>
              <span className={`pill ${k?.hasKey ? 'p-ok' : 'p-mute'}`}>
                {k?.last4 ? `…${k.last4} · ${fmtDateTime(k.setAt).split(' ')[0]}${k.setBy ? ` · ${k.setBy}` : ''}` : k?.fromEnv ? 'Clave inicial del servidor' : 'Sin clave'}
              </span>
            </div>
            <div className="row" style={{ gap: 8 }}>
              <input type="password" autoComplete="off" aria-label={`Nueva clave de ${label}`} placeholder="Nueva clave" value={keys[p] ?? ''} onChange={(e) => setKeys((x) => ({ ...x, [p]: e.target.value }))} style={{ flex: 1, minWidth: 0 }} />
              <button type="button" className="btn pri" onClick={() => void save(p)} disabled={busy !== null || (keys[p] ?? '').trim().length < 20} data-write>
                {busy === p ? 'Guardando…' : 'Reemplazar'}
              </button>
            </div>
          </div>
        );
      })}
    </SettingsCard>
  );
}

function UsageCard() {
  const [month, setMonth] = useState(() => new Date().toLocaleDateString('sv-SE', { timeZone: 'America/Argentina/Buenos_Aires' }).slice(0, 7));
  const u = useQuery({ queryKey: ['ai-usage', month], queryFn: () => api<Usage>(`/settings/ai/usage?month=${month}`) }).data;
  return (
    <section className="panel">
      <div className="panel-h" style={{ flexWrap: 'wrap', gap: 8 }}>
        <h2>Consumo del mes</h2>
        <input type="month" aria-label="Mes" value={month} onChange={(e) => e.target.value && setMonth(e.target.value)} style={{ width: 'auto' }} />
      </div>
      <div className="panel-b stack">
        <div className="strip" style={{ margin: 0 }}>
          <div className="stat">
            <div className="l">Costo estimado</div>
            <div className="v num" style={{ color: u?.pct !== null && (u?.pct ?? 0) >= 80 ? 'var(--bad)' : undefined }}>
              {u ? usd(u.totalUsd) : '—'}
            </div>
            {u?.budgetUsd !== null && u && <div className="sub2">{u.pct}% de {usd(u.budgetUsd)}</div>}
          </div>
          <div className="stat">
            <div className="l">Conversaciones del bot</div>
            <div className="v num">{u?.conversationsAttended ?? '—'}</div>
          </div>
          <div className="stat">
            <div className="l">Derivadas a una persona</div>
            <div className="v num">{u?.handoffs ?? '—'}</div>
          </div>
        </div>
        {u && u.models.length > 0 && (
          <div className="tablewrap">
            <table className="rt">
              <thead>
                <tr>
                  <th>Modelo</th>
                  <th className="r">Llamadas</th>
                  <th className="r">Tokens (entrada / salida)</th>
                  <th className="r">Costo</th>
                </tr>
              </thead>
              <tbody>
                {u.models.map((m) => (
                  <tr key={`${m.provider}-${m.model}`}>
                    <td data-label="Modelo">
                      {m.model} <span className="muted">· {providerName(m.provider)}</span>
                    </td>
                    <td data-label="Llamadas" className="r num">
                      {m.calls}
                      {m.errors > 0 && <span style={{ color: 'var(--bad)' }}> ({m.errors} con error)</span>}
                    </td>
                    <td data-label="Tokens" className="r num">
                      {m.inputTokens.toLocaleString('es-AR')} / {m.outputTokens.toLocaleString('es-AR')}
                    </td>
                    <td data-label="Costo" className="r num">
                      {usd(m.costUsd)}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
        {u && u.models.length === 0 && <p className="muted">Sin consumo en este mes.</p>}
      </div>
    </section>
  );
}
