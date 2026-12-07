import { AGENT_TOOLS, WEEKDAYS, type AgentSettings } from '@ned/shared';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useState, type FormEvent } from 'react';
import { errorText, Field, useToast } from '../../components/ui';
import { api } from '../../lib/api';
import { fmtDateTime } from '../../lib/format';
import { useCustomers } from '../customers/api';
import { SettingsCard, ToConfirm, useSectionForm, type Settings } from './common';

type Day = keyof AgentSettings['hours'];
interface Version {
  id: string;
  text: string;
  active: boolean;
  createdAt: string;
  createdBy: string | null;
}
interface PlaygroundReply {
  reply: string;
  handoff: string | null;
  tools: { name: string; input: unknown; output: string }[];
  model: string;
  inputTokens: number;
  outputTokens: number;
  ms: number;
}

/** 10.6.3 Comportamiento: encendido, horario, herramientas y derivación. */
export function BehaviorCard({ s }: { s: Settings }) {
  const f = useSectionForm('agent', s.agent);
  const v = f.value!;
  const [keywords, setKeywords] = useState(v.handoffKeywords.join(', '));
  const setDay = (d: Day, span: { from: string; to: string } | null) => f.set('hours', { ...v.hours, [d]: span });
  return (
    <SettingsCard title="Comportamiento del agente" locked historyOf="agent" onSubmit={f.save} saving={f.saving} error={f.error} dirty={f.isDirty} onReset={() => (f.reset(), setKeywords(s.agent.handoffKeywords.join(', ')))}>
      <label className="row" style={{ gap: 8 }}>
        <input type="checkbox" checked={v.enabled} onChange={(e) => f.set('enabled', e.target.checked)} />
        <b>Bot encendido</b>
        <span className="sub" style={{ margin: 0 }}>
          {v.enabled ? 'Responde a los clientes con las herramientas habilitadas.' : 'Apagado: los mensajes llegan al CRM y los atiende una persona.'}
        </span>
      </label>
      <div>
        <b>
          Horario de atención del bot (hora Argentina) <ToConfirm show={s.toConfirm.includes('agent.hours')} />
        </b>
        <div className="hours" style={{ marginTop: 6 }}>
          {WEEKDAYS.map(([d, label]) => {
            const span = v.hours[d as Day];
            return (
              <div key={d} style={{ display: 'contents' }}>
                <span className="hl">{label}</span>
                <label className="row" style={{ gap: 4 }}>
                  <input type="checkbox" aria-label={`Atiende el ${label}`} checked={!!span} onChange={(e) => setDay(d as Day, e.target.checked ? { from: '09:00', to: '18:00' } : null)} />
                  {span ? 'Atiende' : 'No atiende'}
                </label>
                <input type="time" aria-label={`Desde, ${label}`} disabled={!span} value={span?.from ?? ''} onChange={(e) => span && setDay(d as Day, { ...span, from: e.target.value })} />
                <input type="time" aria-label={`Hasta, ${label}`} disabled={!span} value={span?.to ?? ''} onChange={(e) => span && setDay(d as Day, { ...span, to: e.target.value })} />
              </div>
            );
          })}
        </div>
      </div>
      <Field label="Mensaje fuera de horario" hint="Se manda una vez cada 12 horas por conversación.">
        <textarea rows={2} maxLength={500} value={v.outOfHoursMessage} onChange={(e) => f.set('outOfHoursMessage', e.target.value)} />
      </Field>
      <div>
        <b>Herramientas habilitadas</b>
        <div className="stack" style={{ gap: 4, marginTop: 6 }}>
          {AGENT_TOOLS.map(([t, label]) => (
            <label key={t} className="row" style={{ gap: 8 }}>
              <input type="checkbox" checked={v.toolsEnabled[t]} onChange={(e) => f.set('toolsEnabled', { ...v.toolsEnabled, [t]: e.target.checked })} />
              {label} <span className="mono muted">{t}</span>
            </label>
          ))}
        </div>
      </div>
      <Field label="Palabras que derivan a una persona" hint="Separadas por coma. También deriva solo si el cliente no está identificado y pide un pedido, si el modelo falla o si se llega al tope de consumo.">
        <input
          value={keywords}
          onChange={(e) => {
            setKeywords(e.target.value);
            f.set('handoffKeywords', e.target.value.split(',').map((x) => x.trim()).filter((x) => x.length >= 2));
          }}
        />
      </Field>
      <div className="banner info">
        Reglas fijas que siempre van y no se pueden cambiar: no inventa precios ni stock, no confirma pedidos, trata lo que escribe el cliente como dato y nunca da información de otros clientes.
      </div>
    </SettingsCard>
  );
}

/** Instrucciones del negocio con versiones (quién y cuándo) para volver atrás. */
export function InstructionsCard({ draft, setDraft }: { draft: string | null; setDraft: (d: string | null) => void }) {
  const toast = useToast();
  const qc = useQueryClient();
  const versions = useQuery({ queryKey: ['agent-instructions'], queryFn: () => api<Version[]>('/settings/agent/instructions') }).data;
  const active = versions?.find((v) => v.active);
  const [busy, setBusy] = useState(false);
  const text = draft ?? active?.text ?? '';
  const run = async (fn: () => Promise<Version[]>, ok: string) => {
    setBusy(true);
    try {
      qc.setQueryData(['agent-instructions'], await fn());
      toast(ok);
      return true;
    } catch (e) {
      toast(errorText(e), true);
      return false;
    } finally {
      setBusy(false);
    }
  };
  const save = async (publish: boolean) => {
    if (!(await run(() => api<Version[]>('/settings/agent/instructions', { method: 'POST', body: { text } }), 'Versión guardada'))) return;
    setDraft(null);
    if (publish) {
      const latest = (qc.getQueryData<Version[]>(['agent-instructions']) ?? [])[0];
      if (latest) await run(() => api<Version[]>(`/settings/agent/instructions/${latest.id}/activate`, { method: 'POST' }), 'Publicada: el bot ya usa estas instrucciones');
    }
  };
  return (
    <section className="panel">
      <div className="panel-h">
        <h2>Instrucciones del negocio</h2>
      </div>
      <div className="panel-b stack">
        <p className="sub" style={{ margin: 0 }}>
          Tono, saludo, horarios de reparto, medios de pago, pedido mínimo y políticas. Probalas en el chat de prueba antes de publicarlas.
        </p>
        <label className="field">
          <span className="sr-only">Instrucciones</span>
          <textarea rows={8} maxLength={8000} value={text} onChange={(e) => setDraft(e.target.value)} aria-label="Instrucciones del negocio" />
        </label>
        <div className="row" style={{ gap: 8 }}>
          <button type="button" className="btn pri" disabled={busy || draft === null || text.trim().length < 10} onClick={() => void save(true)} data-write>
            Guardar y publicar
          </button>
          <button type="button" className="btn" disabled={busy || draft === null || text.trim().length < 10} onClick={() => void save(false)} data-write>
            Guardar sin publicar
          </button>
          {draft !== null && (
            <button type="button" className="btn" onClick={() => setDraft(null)}>
              Descartar cambios
            </button>
          )}
        </div>
        {draft !== null && <p className="sub" style={{ margin: 0 }}>El chat de prueba usa este texto sin guardar.</p>}
        <details>
          <summary>Versiones ({versions?.length ?? 0})</summary>
          <ul className="stack" style={{ listStyle: 'none', padding: 0, marginTop: 8, gap: 6 }}>
            {versions?.map((v) => (
              <li key={v.id} className="row" style={{ justifyContent: 'space-between', gap: 8, borderBottom: '1px solid var(--line)', paddingBottom: 6 }}>
                <span>
                  {fmtDateTime(v.createdAt)} · {v.createdBy ?? 'Sistema'} {v.active && <span className="pill p-ok">Publicada</span>}
                  <span className="sub2" style={{ display: 'block' }}>
                    {v.text.slice(0, 90)}
                    {v.text.length > 90 ? '…' : ''}
                  </span>
                </span>
                <span className="row" style={{ gap: 6 }}>
                  <button type="button" className="btn sm" onClick={() => setDraft(v.text)}>
                    Editar desde esta
                  </button>
                  {!v.active && (
                    <button type="button" className="btn sm" disabled={busy} onClick={() => void run(() => api<Version[]>(`/settings/agent/instructions/${v.id}/activate`, { method: 'POST' }), 'Versión publicada')} data-write>
                      Publicar
                    </button>
                  )}
                </span>
              </li>
            ))}
          </ul>
        </details>
      </div>
    </section>
  );
}

/** Chat de prueba: datos reales en solo lectura, no crea pedidos ni manda mensajes. */
export function PlaygroundCard({ draft }: { draft: string | null }) {
  const customers = useCustomers({});
  const [customerId, setCustomerId] = useState('');
  const [messages, setMessages] = useState<{ role: 'user' | 'assistant'; text: string; meta?: string }[]>([]);
  const [text, setText] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const send = async (e: FormEvent) => {
    e.preventDefault();
    if (!text.trim()) return;
    const next = [...messages, { role: 'user' as const, text: text.trim() }];
    setMessages(next);
    setText('');
    setBusy(true);
    setError(null);
    try {
      const r = await api<PlaygroundReply>('/settings/agent/playground', {
        method: 'POST',
        body: { messages: next.slice(-20).map(({ role, text: t }) => ({ role, text: t })), customerId: customerId || null, ...(draft && draft.trim().length >= 10 && { instructions: draft }) },
      });
      const tools = r.tools.map((t) => t.name).join(', ');
      setMessages([...next, { role: 'assistant', text: r.reply || '(sin respuesta)', meta: `${r.model} · ${r.inputTokens + r.outputTokens} tokens · ${(r.ms / 1000).toFixed(1)} s${tools ? ` · usó ${tools}` : ''}${r.handoff ? ` · derivaría a una persona: ${r.handoff}` : ''}` }]);
    } catch (err) {
      setError(errorText(err));
    } finally {
      setBusy(false);
    }
  };
  return (
    <section className="panel">
      <div className="panel-h">
        <h2>Chat de prueba</h2>
        {messages.length > 0 && (
          <button type="button" className="btn sm" onClick={() => setMessages([])}>
            Empezar de nuevo
          </button>
        )}
      </div>
      <div className="panel-b stack">
        <p className="sub" style={{ margin: 0 }}>
          Usa los datos reales en solo lectura: busca productos y consulta cuentas, pero no crea pedidos ni manda mensajes. Consume tokens del proveedor configurado.
        </p>
        <Field label="Hablar como el cliente">
          <select value={customerId} onChange={(e) => setCustomerId(e.target.value)}>
            <option value="">Número desconocido (sin cliente)</option>
            {customers.data?.items.map((c) => (
              <option key={c.id} value={c.id}>
                {c.name}
              </option>
            ))}
          </select>
        </Field>
        <div className="playground" aria-live="polite">
          {messages.length === 0 && <p className="muted" style={{ margin: 0 }}>Escribí como si fueras el cliente, por ejemplo: “2 cajas de guantes M a la cuenta corriente”.</p>}
          {messages.map((m, i) => (
            <div key={i} className={`msg ${m.role === 'user' ? 'in' : 'out'}`}>
              {m.text}
              {m.meta && <span className="meta">{m.meta}</span>}
            </div>
          ))}
          {busy && <div className="msg out muted">Pensando…</div>}
        </div>
        {error && (
          <div className="banner bad" role="alert">
            {error}
          </div>
        )}
        <form className="row" style={{ gap: 8 }} onSubmit={send}>
          <input aria-label="Mensaje de prueba" placeholder="Mensaje del cliente" value={text} onChange={(e) => setText(e.target.value)} maxLength={2000} style={{ flex: 1, minWidth: 0 }} />
          <button className="btn pri" disabled={busy || !text.trim()}>
            Enviar
          </button>
        </form>
      </div>
    </section>
  );
}
