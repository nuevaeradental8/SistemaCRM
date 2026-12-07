import { RETENTION_OPTIONS, TEMPLATE_KINDS, WEBHOOK_EVENTS, type RetentionSettings, type TemplateKind } from '@ned/shared';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useState, type FormEvent } from 'react';
import { errorText, Field, Modal, useToast } from '../../components/ui';
import { api } from '../../lib/api';
import { fmtDateTime } from '../../lib/format';
import { SettingsCard, ToConfirm, useSectionForm, type Settings } from './common';

interface SecretView {
  set: boolean;
  fromEnv: boolean;
  last4: string | null;
  setAt: string | null;
  setBy: string | null;
}
interface WaStatus {
  configured: boolean;
  webhookUrl: string;
  verifyToken: string;
  accessToken: SecretView;
  appSecret: SecretView;
  webhookVerified: boolean;
  verifiedAt: string | null;
  lastWebhookAt: string | null;
  signatureErrors: { at: string; ip: string }[];
  templates: { kind: TemplateKind; label: string; template: { name: string; language: string } | null; approval: string | null }[];
}
interface Webhook {
  id: string;
  url: string;
  events: string[];
  active: boolean;
  description: string;
  createdAt: string;
}
interface Delivery {
  id: string;
  deliveryId: string;
  event: string;
  attempt: number;
  status: 'pendiente' | 'ok' | 'error';
  responseCode: number | null;
  error: string | null;
  nextRetryAt: string | null;
  at: string;
}

const APPROVAL: Record<string, [string, string]> = { approved: ['p-ok', 'Aprobada'], pending: ['p-warn', 'En revisión'], rejected: ['p-bad', 'Rechazada'], no_existe: ['p-bad', 'No existe en Meta'], desconocido: ['p-mute', 'Sin verificar'] };
const secretText = (x: SecretView) => (x.last4 ? `Cargado: …${x.last4} · ${fmtDateTime(x.setAt).split(' ')[0]}${x.setBy ? ` · ${x.setBy}` : ''}` : x.fromEnv ? 'Valor inicial del servidor' : 'Sin cargar');

function Copy({ label, value }: { label: string; value: string }) {
  const toast = useToast();
  return (
    <Field label={label}>
      <div className="row" style={{ gap: 6 }}>
        <input readOnly value={value} className="mono" style={{ flex: 1, minWidth: 0 }} onFocus={(e) => e.target.select()} />
        <button type="button" className="btn sm" onClick={() => void navigator.clipboard?.writeText(value).then(() => toast('Copiado'))}>
          Copiar
        </button>
      </div>
    </Field>
  );
}

/** 10.6.4 WhatsApp (Meta): cuenta, plantillas, secretos, estado de la conexión y mensaje de prueba. */
export function WhatsappCards({ s }: { s: Settings }) {
  const f = useSectionForm('whatsapp', s.whatsapp);
  const v = f.value!;
  const toast = useToast();
  const qc = useQueryClient();
  const st = useQuery({ queryKey: ['whatsapp-status'], queryFn: () => api<WaStatus>('/settings/whatsapp/status') }).data;
  const [secrets, setSecrets] = useState({ accessToken: '', appSecret: '' });
  const [to, setTo] = useState('');
  const [busy, setBusy] = useState(false);
  const setTemplate = (k: TemplateKind, t: { name: string; language: string } | null) => f.set('templates', { ...v.templates, [k]: t });
  const saveSecrets = async () => {
    setBusy(true);
    try {
      await api('/settings/whatsapp/secrets', { method: 'PUT', body: { ...(secrets.accessToken.trim() && { accessToken: secrets.accessToken.trim() }), ...(secrets.appSecret.trim() && { appSecret: secrets.appSecret.trim() }) } });
      setSecrets({ accessToken: '', appSecret: '' });
      await qc.invalidateQueries({ queryKey: ['whatsapp-status'] });
      toast('Guardado (cifrado)');
    } catch (e) {
      toast(errorText(e), true);
    } finally {
      setBusy(false);
    }
  };
  const test = async () => {
    setBusy(true);
    try {
      const r = await api<{ ok: boolean; message?: string }>('/settings/whatsapp/test-message', { method: 'POST', body: { to } });
      toast(r.ok ? 'Mensaje de prueba enviado' : `No se pudo: ${r.message}`, !r.ok);
    } catch (e) {
      toast(errorText(e), true);
    } finally {
      setBusy(false);
    }
  };
  return (
    <>
      <section className="panel">
        <div className="panel-h">
          <h2>Estado de la conexión</h2>
          {st && <span className={`pill ${st.configured ? (st.webhookVerified ? 'p-ok' : 'p-warn') : 'p-mute'}`}>{!st.configured ? 'Sin configurar' : st.webhookVerified ? 'Webhook verificado' : 'Falta verificar el webhook'}</span>}
        </div>
        {st && (
          <div className="panel-b stack">
            <Copy label="URL del webhook (pegala en Meta → WhatsApp → Configuración → Webhook)" value={st.webhookUrl} />
            <Copy label="Verify token (en el mismo lugar, «Token de verificación»)" value={st.verifyToken} />
            <p className="sub" style={{ margin: 0 }}>
              Suscribí el campo <b>messages</b>. Último mensaje recibido: {st.lastWebhookAt ? fmtDateTime(st.lastWebhookAt) : 'todavía ninguno'}.
            </p>
            {st.signatureErrors.length > 0 && (
              <div className="banner warn" role="status">
                {st.signatureErrors.length} pedidos al webhook con firma inválida (el último el {fmtDateTime(st.signatureErrors[0]!.at)} desde {st.signatureErrors[0]!.ip}). Se rechazaron sin procesar nada. Si son de Meta, revisá el App Secret.
              </div>
            )}
          </div>
        )}
      </section>
      <SettingsCard title="Cuenta y plantillas" locked historyOf="whatsapp" onSubmit={f.save} saving={f.saving} error={f.error} dirty={f.isDirty} onReset={f.reset}>
        <div className="formgrid">
          <Field label={<>Phone Number ID <ToConfirm show={s.toConfirm.includes('whatsapp.phoneNumberId')} /></>}>
            <input inputMode="numeric" value={v.phoneNumberId} onChange={(e) => f.set('phoneNumberId', e.target.value.trim())} />
          </Field>
          <Field label="WABA ID" hint="Para ver si las plantillas están aprobadas.">
            <input inputMode="numeric" value={v.wabaId} onChange={(e) => f.set('wabaId', e.target.value.trim())} />
          </Field>
        </div>
        <div>
          <b>
            Plantillas aprobadas por Meta <ToConfirm show={s.toConfirm.includes('whatsapp.templates')} />
          </b>
          <p className="sub" style={{ margin: '4px 0 8px' }}>
            Pasadas 24 horas desde el último mensaje del cliente, Meta solo deja mandar plantillas. Sin plantilla, ese aviso no sale y queda el motivo.
          </p>
          <div className="stack" style={{ gap: 8 }}>
            {TEMPLATE_KINDS.map(([k, label]) => {
              const t = v.templates[k];
              const remote = st?.templates.find((x) => x.kind === k)?.approval;
              const [cls, txt] = remote ? (APPROVAL[remote] ?? ['p-mute', remote]) : ['p-mute', 'Sin plantilla'];
              return (
                <div key={k} className="row" style={{ gap: 8, flexWrap: 'wrap' }}>
                  <span style={{ minWidth: 170 }}>{label}</span>
                  <input aria-label={`Nombre de la plantilla: ${label}`} placeholder="nombre_de_plantilla" value={t?.name ?? ''} onChange={(e) => setTemplate(k, e.target.value.trim() ? { name: e.target.value.trim(), language: t?.language ?? 'es_AR' } : null)} style={{ flex: 1, minWidth: 140 }} />
                  <input aria-label={`Idioma: ${label}`} placeholder="es_AR" value={t?.language ?? ''} disabled={!t} onChange={(e) => t && setTemplate(k, { ...t, language: e.target.value.trim() })} style={{ width: 80 }} />
                  <span className={`pill ${cls}`}>{txt}</span>
                </div>
              );
            })}
          </div>
        </div>
      </SettingsCard>
      <SettingsCard title="Token de acceso y App Secret" locked hideSave>
        {st && (
          <ul className="sub" style={{ margin: 0 }}>
            <li>Token de acceso: {secretText(st.accessToken)}</li>
            <li>App Secret (verifica la firma de cada mensaje): {secretText(st.appSecret)}</li>
          </ul>
        )}
        <div className="formgrid">
          <Field label="Nuevo token de acceso">
            <input type="password" autoComplete="off" value={secrets.accessToken} onChange={(e) => setSecrets((x) => ({ ...x, accessToken: e.target.value }))} />
          </Field>
          <Field label="Nuevo App Secret">
            <input type="password" autoComplete="off" value={secrets.appSecret} onChange={(e) => setSecrets((x) => ({ ...x, appSecret: e.target.value }))} />
          </Field>
        </div>
        <div className="row">
          <button type="button" className="btn pri" disabled={busy || (secrets.accessToken.trim().length < 20 && secrets.appSecret.trim().length < 16)} onClick={() => void saveSecrets()} data-write>
            Reemplazar
          </button>
        </div>
        <hr style={{ border: 0, borderTop: '1px solid var(--line)', width: '100%' }} />
        <Field label="Enviar mensaje de prueba a" hint="Con código de país. Solo llega si ese número escribió en las últimas 24 h.">
          <div className="row" style={{ gap: 6 }}>
            <input inputMode="tel" placeholder="+54 9 223 …" value={to} onChange={(e) => setTo(e.target.value)} style={{ flex: 1, minWidth: 0 }} />
            <button type="button" className="btn" disabled={busy || to.replace(/\D/g, '').length < 10} onClick={() => void test()}>
              Enviar
            </button>
          </div>
        </Field>
      </SettingsCard>
    </>
  );
}

/** 10.6.5 Webhooks salientes: avisos firmados a otros sistemas. */
export function WebhooksCard() {
  const toast = useToast();
  const qc = useQueryClient();
  const hooks = useQuery({ queryKey: ['webhooks'], queryFn: () => api<Webhook[]>('/settings/webhooks') }).data;
  const [editing, setEditing] = useState<Webhook | 'new' | null>(null);
  const [secret, setSecret] = useState<string | null>(null);
  const [log, setLog] = useState<Webhook | null>(null);
  const act = async (fn: () => Promise<unknown>, ok: string) => {
    try {
      const r = await fn();
      await qc.invalidateQueries({ queryKey: ['webhooks'] });
      toast(ok);
      return r;
    } catch (e) {
      toast(errorText(e), true);
      return null;
    }
  };
  return (
    <section className="panel">
      <div className="panel-h">
        <h2>Webhooks salientes 🔒</h2>
        <button type="button" className="btn sm pri" onClick={() => setEditing('new')} data-write>
          Nuevo webhook
        </button>
      </div>
      <div className="panel-b stack">
        <p className="sub" style={{ margin: 0 }}>
          Opcional: avisa a otro sistema (una planilla, un sistema contable) con un POST firmado cuando pasan cosas. Cada envío lleva <span className="mono">X-NED-Signature: sha256=…</span> (HMAC del cuerpo con el secreto), <span className="mono">X-NED-Event</span> y <span className="mono">X-NED-Delivery-Id</span>. Si falla, se reintenta hasta 24 horas.
        </p>
        {hooks?.length === 0 && <p className="muted">No hay webhooks configurados.</p>}
        {hooks?.map((h) => (
          <div key={h.id} className="panel" style={{ padding: 12, margin: 0 }}>
            <div className="row" style={{ justifyContent: 'space-between', gap: 8 }}>
              <b className="mono" style={{ overflowWrap: 'anywhere' }}>
                {h.url}
              </b>
              <span className={`pill ${h.active ? 'p-ok' : 'p-mute'}`}>{h.active ? 'Activo' : 'Pausado'}</span>
            </div>
            {h.description && <div className="sub2">{h.description}</div>}
            <div className="sub2">{h.events.join(', ')}</div>
            <div className="row" style={{ gap: 6, marginTop: 8 }}>
              <button type="button" className="btn sm" onClick={() => setLog(h)}>
                Registro de envíos
              </button>
              <button type="button" className="btn sm" onClick={() => setEditing(h)} data-write>
                Editar
              </button>
              <button type="button" className="btn sm" onClick={() => void act(() => api<{ secret: string }>(`/settings/webhooks/${h.id}/rotate-secret`, { method: 'POST' }), 'Secreto nuevo generado').then((r) => r && setSecret((r as { secret: string }).secret))} data-write>
                Regenerar secreto
              </button>
              <button type="button" className="btn sm danger" onClick={() => confirm(`¿Eliminar el webhook a ${h.url}?`) && void act(() => api(`/settings/webhooks/${h.id}`, { method: 'DELETE' }), 'Webhook eliminado')} data-write>
                Eliminar
              </button>
            </div>
          </div>
        ))}
      </div>
      {editing && (
        <WebhookModal
          hook={editing === 'new' ? null : editing}
          onClose={() => setEditing(null)}
          onSaved={(s) => {
            setEditing(null);
            void qc.invalidateQueries({ queryKey: ['webhooks'] });
            if (s) setSecret(s);
          }}
        />
      )}
      {secret && (
        <Modal title="Secreto del webhook" onClose={() => setSecret(null)}>
          <p>Copialo ahora en el sistema que recibe los avisos: no se vuelve a mostrar.</p>
          <Copy label="Secreto" value={secret} />
          <button type="button" className="btn pri" onClick={() => setSecret(null)}>
            Listo
          </button>
        </Modal>
      )}
      {log && <DeliveriesModal hook={log} onClose={() => setLog(null)} />}
    </section>
  );
}

function WebhookModal({ hook, onClose, onSaved }: { hook: Webhook | null; onClose: () => void; onSaved: (secret: string | null) => void }) {
  const [f, setF] = useState({ url: hook?.url ?? 'https://', events: hook?.events ?? ['order.created'], active: hook?.active ?? true, description: hook?.description ?? '' });
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const submit = async (e: FormEvent) => {
    e.preventDefault();
    setBusy(true);
    setError(null);
    try {
      const body = { ...f, url: f.url.trim(), description: f.description.trim() || undefined };
      const r = hook ? await api(`/settings/webhooks/${hook.id}`, { method: 'PATCH', body }) : await api<{ secret: string }>('/settings/webhooks', { method: 'POST', body });
      onSaved(hook ? null : (r as { secret: string }).secret);
    } catch (err) {
      setError(errorText(err));
    } finally {
      setBusy(false);
    }
  };
  return (
    <Modal title={hook ? 'Editar webhook' : 'Nuevo webhook'} onClose={onClose}>
      <form className="stack" onSubmit={submit}>
        <Field label="URL (solo https)">
          <input type="url" required value={f.url} onChange={(e) => setF({ ...f, url: e.target.value })} />
        </Field>
        <Field label="Descripción (opcional)">
          <input maxLength={120} value={f.description} onChange={(e) => setF({ ...f, description: e.target.value })} />
        </Field>
        <fieldset style={{ border: 0, padding: 0, margin: 0 }}>
          <legend style={{ fontWeight: 600 }}>Eventos</legend>
          <div className="stack" style={{ gap: 4, marginTop: 4 }}>
            {WEBHOOK_EVENTS.map((ev) => (
              <label key={ev} className="row mono" style={{ gap: 8 }}>
                <input type="checkbox" checked={f.events.includes(ev)} onChange={(e) => setF({ ...f, events: e.target.checked ? [...f.events, ev] : f.events.filter((x) => x !== ev) })} />
                {ev}
              </label>
            ))}
          </div>
        </fieldset>
        <label className="row" style={{ gap: 8 }}>
          <input type="checkbox" checked={f.active} onChange={(e) => setF({ ...f, active: e.target.checked })} /> Activo
        </label>
        {error && (
          <div className="banner bad" role="alert">
            {error}
          </div>
        )}
        <div className="row">
          <button className="btn pri" disabled={busy || !f.events.length} data-write>
            {busy ? 'Guardando…' : 'Guardar'}
          </button>
          <button type="button" className="btn" onClick={onClose}>
            Cancelar
          </button>
        </div>
      </form>
    </Modal>
  );
}

function DeliveriesModal({ hook, onClose }: { hook: Webhook; onClose: () => void }) {
  const toast = useToast();
  const q = useQuery({ queryKey: ['webhook-deliveries', hook.id], queryFn: () => api<Delivery[]>(`/settings/webhooks/${hook.id}/deliveries`), refetchInterval: 5_000 });
  const resend = async (id: string) => {
    try {
      await api(`/settings/webhooks/deliveries/${id}/resend`, { method: 'POST' });
      toast('Reenvío en cola');
      await q.refetch();
    } catch (e) {
      toast(errorText(e), true);
    }
  };
  return (
    <Modal title="Registro de envíos" onClose={onClose} wide>
      {q.data?.length === 0 && <p className="muted">Todavía no hubo envíos.</p>}
      <div className="tablewrap">
        <table className="rt">
          <tbody>
            {q.data?.map((d) => (
              <tr key={d.id}>
                <td data-label="Fecha">{fmtDateTime(d.at)}</td>
                <td data-label="Evento" className="mono">
                  {d.event}
                </td>
                <td data-label="Estado">
                  <span className={`pill ${d.status === 'ok' ? 'p-ok' : d.status === 'error' ? 'p-bad' : 'p-warn'}`}>{d.status === 'ok' ? 'Entregado' : d.status === 'error' ? 'Falló' : 'Pendiente'}</span>
                  <span className="sub2">
                    {' '}
                    {d.responseCode ?? ''} {d.error ?? ''} · intento {d.attempt}
                    {d.nextRetryAt && ` · reintenta ${fmtDateTime(d.nextRetryAt)}`}
                  </span>
                </td>
                <td className="r full">
                  <button type="button" className="btn sm" onClick={() => void resend(d.id)} data-write>
                    Reenviar
                  </button>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </Modal>
  );
}

const monthsLabel = (m: number | null) => (m === null ? 'Sin límite' : m === 1 ? 'Solo el último mes' : `${m} meses`);
const shorter = (a: number | null, b: number | null) => a !== null && (b === null || a < b);

/** 10.6.7 Conservación de conversaciones. */
export function RetentionCard({ s }: { s: Settings }) {
  const f = useSectionForm('retention', s.retention);
  const v = f.value!;
  const [preview, setPreview] = useState<{ conversations: number; messages: number; files: number; mb: number } | null>(null);
  const sel = (k: 'textMonths' | 'mediaMonths' | 'agentRunMonths', label: string, hint?: string) => (
    <Field label={label} hint={hint}>
      <select value={v[k] ?? ''} onChange={(e) => f.set(k, e.target.value === '' ? null : (Number(e.target.value) as RetentionSettings['textMonths']))}>
        {RETENTION_OPTIONS.map((m) => (
          <option key={m} value={m}>
            {monthsLabel(m)}
          </option>
        ))}
        <option value="">Sin límite</option>
      </select>
    </Field>
  );
  const submit = async (e: FormEvent) => {
    e.preventDefault();
    // Antes de acortar un plazo, mostrar qué se eliminaría en la próxima limpieza.
    if (!preview && (shorter(v.textMonths, s.retention.textMonths) || shorter(v.mediaMonths, s.retention.mediaMonths))) {
      setPreview(await api(`/settings/retention/preview?textMonths=${v.textMonths ?? ''}&mediaMonths=${v.mediaMonths ?? ''}`));
      return;
    }
    setPreview(null);
    await f.save();
  };
  return (
    <SettingsCard title="Conservación de conversaciones" locked historyOf="retention" onSubmit={submit} saving={f.saving} error={f.error} dirty={f.isDirty} onReset={f.reset}>
      <p className="sub" style={{ margin: 0 }}>
        Una limpieza automática corre todas las noches a las 04:00. Los pedidos, comprobantes e historial de consumo se guardan aparte y no se pierden. <ToConfirm show={s.toConfirm.includes('retention.textMonths')} />
      </p>
      <div className="formgrid">
        {sel('textMonths', 'Texto de las conversaciones', v.textMonths !== null && v.textMonths <= 3 ? 'Con plazos cortos se pierde antes lo que pidió cada cliente por WhatsApp (no sus pedidos).' : 'Desde el último mensaje.')}
        {sel('mediaMonths', 'Fotos, audios y documentos', 'Nunca más que el texto. Las fotos de comprobantes ya asociados a un cobro se conservan con el cobro.')}
        {sel('agentRunMonths', 'Detalle técnico del agente', 'Herramientas usadas y tokens. El consumo mensual se conserva.')}
        <Field label="Al vencer">
          <select value={v.action} onChange={(e) => f.set('action', e.target.value as 'anonimizar')}>
            <option value="anonimizar">Anonimizar (queda que hubo una conversación, su fecha y su pedido)</option>
            <option value="borrar">Borrar por completo</option>
          </select>
        </Field>
      </div>
      <p className="sub" style={{ margin: 0 }}>
        No se tocan las conversaciones abiertas, las que tienen un pedido sin entregar ni las marcadas «Conservar hasta…». Lo eliminado sigue en las copias de seguridad viejas hasta que vencen (como máximo 12 meses).
      </p>
      {preview && (
        <div className="banner warn" role="alert">
          En la próxima limpieza se eliminarían <b>{preview.conversations}</b> conversaciones ({preview.messages} mensajes) y <b>{preview.files}</b> archivos ({preview.mb} MB). Tocá «Guardar» de nuevo para confirmar.
        </div>
      )}
    </SettingsCard>
  );
}
