import { orderStatusLabel, TEMPLATE_KINDS } from '@ned/shared';
import { useQueryClient } from '@tanstack/react-query';
import { useEffect, useRef, useState, type FormEvent } from 'react';
import { Link, useNavigate, useParams } from 'react-router';
import { useAuth } from '../../app/auth';
import { SectionHeader } from '../../app/Layout';
import { Empty, errorText, useToast } from '../../components/ui';
import { api } from '../../lib/api';
import { fmtDateTime, fmtTime } from '../../lib/format';
import { useConversation, useConversations, useMessages, type ConversationRow, type MessageRow } from './api';

const FILTERS = [
  ['', 'Todas'],
  ['sin_leer', 'Sin leer'],
  ['bot', 'Bot'],
  ['humano', 'Persona'],
] as const;

const title = (c: Pick<ConversationRow, 'customer' | 'profileName' | 'phone'>) => c.customer?.name ?? (c.profileName || `+${c.phone}`);
const when = (d: string) => (new Date(d).toDateString() === new Date().toDateString() ? fmtTime(d) : fmtDateTime(d).split(' ')[0]!.replace(',', ''));
const STATUS: Record<string, string> = { en_cola: 'en cola', enviado: '✓', entregado: '✓✓', leido: 'leído', error: 'no se envió' };
const TOOL_LABEL: Record<string, string> = {
  buscar_productos: 'buscó productos',
  consultar_cliente: 'consultó la cuenta',
  consultar_pedido: 'consultó un pedido',
  proximas_tandas: 'consultó las tandas',
  crear_pedido: 'cargó un pedido',
  crear_presupuesto: 'mandó un presupuesto',
  registrar_comprobante_transferencia: 'registró un comprobante',
  avisar_cuando_ingrese: 'anotó un aviso de reposición',
  derivar_a_humano: 'derivó a una persona',
};

/** 10.5 Sección WhatsApp: conversaciones, chat, pedido detectado, tomar la conversación y devolverla al bot. */
export function WhatsappPage() {
  const { id } = useParams();
  const navigate = useNavigate();
  const [status, setStatus] = useState('');
  const [q, setQ] = useState('');
  const list = useConversations({ status: status || undefined, q: q.trim().length >= 2 ? q.trim() : undefined });

  return (
    <>
      <SectionHeader title="WhatsApp" />
      <p className="sub" style={{ marginTop: -6 }}>
        El asistente atiende con los datos del sistema: busca productos, consulta la cuenta y carga pedidos en <b>nuevo</b>. Una persona puede tomar la conversación cuando quiera.
      </p>
      <section className={`panel wa-grid${id ? ' sel' : ''}`}>
        <div className="chats">
          <div className="filters">
            <div className="seg compact" role="group" aria-label="Filtrar conversaciones">
              {FILTERS.map(([k, l]) => (
                <button key={k} type="button" aria-pressed={status === k} className={status === k ? 'on' : ''} onClick={() => setStatus(k)}>
                  {l}
                </button>
              ))}
            </div>
            <input type="search" placeholder="Buscar cliente o número" aria-label="Buscar conversación" value={q} onChange={(e) => setQ(e.target.value)} />
          </div>
          {list.data?.length === 0 && <Empty title="No hay conversaciones">Cuando un cliente escriba al WhatsApp del negocio, aparece acá.</Empty>}
          {list.data?.map((c) => (
            <button key={c.id} className={`chat-i${c.id === id ? ' on' : ''}`} onClick={() => navigate(`/whatsapp/${c.id}`)} aria-current={c.id === id}>
              <span className="t">
                {title(c)}
                <span>{when(c.lastMessageAt)}</span>
              </span>
              <span className="p">{c.lastPreview || '—'}</span>
              <span className="row" style={{ gap: 4, marginTop: 3 }}>
                {c.lastOrder ? <span className="pill p-ok">{c.lastOrder.number}</span> : <span className="pill p-mute">Consulta</span>}
                {c.status === 'humano' && <span className="pill p-info">Persona</span>}
                {!c.customer && <span className="pill p-warn">Sin cliente</span>}
                {c.unread > 0 && <span className="pill p-bad">{c.unread} sin leer</span>}
              </span>
            </button>
          ))}
        </div>
        {id ? <Conversation id={id} /> : <div className="conv desk" style={{ alignItems: 'center', justifyContent: 'center' }}><p className="muted">Elegí una conversación.</p></div>}
      </section>
    </>
  );
}

function Conversation({ id }: { id: string }) {
  const { can } = useAuth();
  const toast = useToast();
  const qc = useQueryClient();
  const conv = useConversation(id);
  const msgs = useMessages(id);
  const [text, setText] = useState('');
  const [template, setTemplate] = useState('');
  const [busy, setBusy] = useState(false);
  const end = useRef<HTMLDivElement>(null);
  const c = conv.data;

  // Al abrirla (o al llegar algo nuevo mientras está abierta), queda leída.
  useEffect(() => {
    if (c && c.unread > 0) void api(`/conversations/${id}/read`, { method: 'POST' }).then(() => qc.invalidateQueries({ queryKey: ['conversations'] }));
  }, [c, id, qc]);
  // Con llaves: en Chrome nuevo scrollIntoView devuelve una promesa y React la tomaría como limpieza del efecto.
  useEffect(() => {
    end.current?.scrollIntoView({ block: 'end' });
  }, [msgs.data?.length]);

  const act = async (fn: () => Promise<unknown>, ok: string) => {
    setBusy(true);
    try {
      await fn();
      await Promise.all([qc.invalidateQueries({ queryKey: ['conversation', id] }), qc.invalidateQueries({ queryKey: ['conversation-messages', id] }), qc.invalidateQueries({ queryKey: ['conversations'] })]);
      toast(ok);
      return true;
    } catch (e) {
      toast(errorText(e), true);
      return false;
    } finally {
      setBusy(false);
    }
  };
  const send = async (e: FormEvent) => {
    e.preventDefault();
    const body = c?.inWindow ? { text: text.trim() } : { template };
    if (await act(() => api(`/conversations/${id}/messages`, { method: 'POST', body }), 'Mensaje en cola para enviar')) {
      setText('');
      setTemplate('');
    }
  };
  if (!c) return <div className="conv" />;
  const lastRun = [...(msgs.data ?? [])].reverse().find((m) => m.agentRun)?.agentRun;

  return (
    <>
      <div className="conv">
        <div className="conv-h">
          <div className="row" style={{ gap: 8 }}>
            <Link to="/whatsapp" className="btn sm wa-back" aria-label="Volver a las conversaciones">
              ←
            </Link>
            <div>
              <b>{title(c)}</b>
              <div className="mono muted">+{c.phone}</div>
            </div>
          </div>
          <div className="row" style={{ gap: 6 }}>
            {c.status === 'humano' ? <span className="pill p-info">Atiende {c.assignedTo ?? 'una persona'}</span> : <span className="pill p-acc">Atiende el bot</span>}
            {can('whatsapp.takeover') &&
              (c.status === 'humano' ? (
                <button className="btn sm" disabled={busy} onClick={() => void act(() => api(`/conversations/${id}/release`, { method: 'POST' }), 'La conversación volvió al bot')} data-write>
                  Devolver al bot
                </button>
              ) : (
                <button className="btn sm pri" disabled={busy} onClick={() => void act(() => api(`/conversations/${id}/takeover`, { method: 'POST' }), 'Tomaste la conversación: el bot no responde')} data-write>
                  Tomar conversación
                </button>
              ))}
          </div>
        </div>
        <div className="msgs" aria-live="polite">
          {msgs.data?.map((m) => <Message key={m.id} m={m} />)}
          <div ref={end} />
        </div>
        <form className="composer" onSubmit={send}>
          {c.inWindow ? (
            <>
              <label className="sr-only" htmlFor="wa-text">
                Mensaje
              </label>
              <textarea id="wa-text" rows={1} placeholder={c.status === 'bot' ? 'Escribí para tomar la conversación…' : 'Escribí un mensaje…'} value={text} onChange={(e) => setText(e.target.value)} maxLength={4000} />
              <button className="btn pri" disabled={busy || !text.trim()} data-write>
                Enviar
              </button>
            </>
          ) : (
            <>
              <div className="stack" style={{ flex: 1, gap: 4 }}>
                <span className="sub" style={{ margin: 0 }}>
                  Pasaron más de 24 h desde el último mensaje del cliente: Meta solo deja mandar plantillas aprobadas.
                </span>
                <select aria-label="Plantilla" value={template} onChange={(e) => setTemplate(e.target.value)}>
                  <option value="">Elegí una plantilla…</option>
                  {TEMPLATE_KINDS.map(([k, l]) => (
                    <option key={k} value={k}>
                      {l}
                    </option>
                  ))}
                </select>
              </div>
              <button className="btn pri" disabled={busy || !template} data-write>
                Enviar
              </button>
            </>
          )}
        </form>
      </div>
      <aside className="extract">
        <div>
          <h3>Cliente</h3>
          {c.customer ? (
            <p style={{ margin: '6px 0 0' }}>
              <Link to={`/clientes/${c.customer.id}`}>{c.customer.name}</Link> <span className="mono muted">{c.customer.code}</span>
            </p>
          ) : (
            <p className="sub" style={{ margin: '6px 0 0' }}>
              El número no está en ninguna ficha. Cargalo en el cliente (o creá uno) para que el bot pueda tomar pedidos. {c.profileName && <>En WhatsApp figura como «{c.profileName}».</>}
            </p>
          )}
        </div>
        <div>
          <h3>Pedido detectado</h3>
          {c.lastOrder ? (
            <div className="row" style={{ gap: 6, marginTop: 6 }}>
              <b className="mono">{c.lastOrder.number}</b>
              <span className="pill p-info">{orderStatusLabel(c.lastOrder.status)}</span>
              <Link className="btn sm" to="/pedidos">
                Ver en el tablero
              </Link>
            </div>
          ) : (
            <p className="sub" style={{ margin: '6px 0 0' }}>Sin pedido: fueron consultas.</p>
          )}
        </div>
        {lastRun && (
          <div>
            <h3>Lo que hizo el agente</h3>
            <p className="sub" style={{ margin: '6px 0 0' }}>
              {lastRun.tools.length ? lastRun.tools.map((t) => TOOL_LABEL[t] ?? t).join(', ') : 'Respondió sin consultar datos'} · {lastRun.model} · {lastRun.inputTokens + lastRun.outputTokens} tokens
            </p>
          </div>
        )}
        {can('settings.agent') && <KeepUntil c={c} />}
      </aside>
    </>
  );
}

function Message({ m }: { m: MessageRow }) {
  if (m.direction === 'system') return <div className="msg sys">{m.body}</div>;
  const who = m.author === 'humano' ? (m.userName ?? 'Persona') : m.author === 'bot' ? 'Bot' : m.author === 'sistema' ? 'Aviso' : null;
  return (
    <div className={`msg ${m.direction === 'in' ? 'in' : 'out'}${m.author === 'humano' ? ' human' : ''}`}>
      {m.media && (m.media.purged ? <i className="muted">Archivo eliminado por antigüedad</i> : m.media.url && m.media.kind === 'image' ? <a href={m.media.url} target="_blank" rel="noopener noreferrer"><img src={m.media.url} alt="Foto enviada por el cliente" /></a> : m.media.url ? <a href={m.media.url} target="_blank" rel="noopener noreferrer">📄 {m.media.filename || 'Documento'}</a> : <i className="muted">[{m.media.kind === 'audio' ? 'audio' : m.media.kind === 'video' ? 'video' : m.media.kind}]</i>)}
      {m.templateName && <i className="muted">Plantilla «{m.templateName}» · </i>}
      {m.body}
      <span className="meta">
        {who && `${who} · `}
        {fmtTime(m.at)}
        {m.direction === 'out' && ` · ${STATUS[m.status] ?? m.status}`}
        {m.error && <span style={{ color: 'var(--bad)' }}> · {m.error}</span>}
      </span>
    </div>
  );
}

function KeepUntil({ c }: { c: ConversationRow }) {
  const toast = useToast();
  const qc = useQueryClient();
  const [until, setUntil] = useState(c.keepUntil ?? '');
  const save = async (value: string | null) => {
    try {
      await api(`/conversations/${c.id}/keep-until`, { method: 'POST', body: { until: value } });
      await qc.invalidateQueries({ queryKey: ['conversation', c.id] });
      toast(value ? `Se conserva hasta el ${value.split('-').reverse().join('/')}` : 'Vuelve al plazo general');
    } catch (e) {
      toast(errorText(e), true);
    }
  };
  return (
    <div>
      <h3>Conservar hasta…</h3>
      <p className="sub" style={{ margin: '6px 0' }}>Por ejemplo, ante un reclamo: la limpieza automática no la toca hasta esa fecha.</p>
      <div className="row" style={{ gap: 6 }}>
        <input type="date" aria-label="Conservar hasta" value={until} onChange={(e) => setUntil(e.target.value)} style={{ width: 'auto' }} />
        <button className="btn sm" disabled={!until || until === c.keepUntil} onClick={() => void save(until)} data-write>
          Guardar
        </button>
        {c.keepUntil && (
          <button className="btn sm" onClick={() => void save(null).then(() => setUntil(''))} data-write>
            Quitar
          </button>
        )}
      </div>
    </div>
  );
}
