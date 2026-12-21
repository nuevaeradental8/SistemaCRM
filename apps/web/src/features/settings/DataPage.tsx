import { EXPORT_KINDS, IMPORT_COLUMNS, IMPORT_ENTITIES, type ExportKind, type ImportEntity } from '@ned/shared';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useEffect, useRef, useState, type ReactNode } from 'react';
import { Link } from 'react-router';
import { SectionHeader } from '../../app/Layout';
import { useAuth } from '../../app/auth';
import { SETTINGS_TABS } from '../../app/nav';
import { errorText, Field, Modal, useToast } from '../../components/ui';
import { api, downloadPdf } from '../../lib/api';
import { fmtDateTime, formatARS } from '../../lib/format';
import { SettingsCard, useSectionForm, useSettings, type Settings } from './common';

// 7.11.9 Configuración → Datos y sistema: copias de seguridad, estado, exportaciones e importación inicial (19 y 20).

interface BackupRow {
  id: string;
  kindLabel: string;
  status: 'pendiente' | 'en_curso' | 'ok' | 'error';
  note: string;
  requestedBy: string;
  requestedAt: string;
  durationMs: number | null;
  sizeBytes: number | null;
  remote: string[];
  step: string;
  error: string | null;
  downloadable: boolean;
}
interface Status {
  version: string;
  db: string;
  jobs: string;
  whatsapp: { verified: boolean; lastWebhookAt: string | null };
  arca: { mode: string; env: string; hasCertificate: boolean; certExpiresAt: string | null; daysLeft: number | null; caeErrors: number };
  disk: { totalBytes: number; freeBytes: number; usedPct: number };
  backup: { enabled: boolean; last: { at: string; status: string; error: string | null } | null; lastOkAt: string | null; next: string | null; running: boolean };
}
interface ImportView {
  id: string;
  entity: ImportEntity;
  status: 'vista_previa' | 'aplicada';
  cutoff: string;
  filename: string;
  summary: { rows: number; apply: number; skip: number; errors: number };
  createdAt: string;
  appliedAt: string | null;
  rows: { line: number; action: 'crear' | 'ajustar' | 'omitir' | 'error'; note: string; data: Record<string, string> }[];
}
interface Control {
  products: number;
  variants: number;
  units: number;
  customers: number;
  balanceCents: number;
  balances: { code: string; name: string; balanceCents: number }[];
}

const size = (b: number | null) => (b === null ? '—' : b < 1e6 ? `${Math.max(1, Math.round(b / 1e3))} kB` : b < 1e9 ? `${(b / 1e6).toFixed(1)} MB` : `${(b / 1e9).toFixed(1)} GB`);
const STATUS_PILL = { ok: ['p-ok', 'Bien'], error: ['p-bad', 'Falló'], en_curso: ['p-info', 'En curso'], pendiente: ['p-mute', 'En cola'] } as const;
const thisMonth = () => new Date(Date.now() - 3 * 3_600_000).toISOString().slice(0, 7);

export function DataPage() {
  const { me } = useAuth();
  const perms = me?.effectivePermissions ?? [];
  const { data: settings } = useSettings();
  return (
    <>
      <SectionHeader title="Configuración" tabs={SETTINGS_TABS} />
      <div className="stack">
        <StatusCard />
        {(perms.includes('backups.run') || perms.includes('backups.download')) && <BackupsCard canRun={perms.includes('backups.run')} canDownload={perms.includes('backups.download')} />}
        {settings && <ScheduleCard s={settings} />}
        {perms.includes('exports.run') && <ExportsCard />}
        {perms.includes('imports.run') && <ImportCard />}
      </div>
    </>
  );
}

function StatusCard() {
  const { data: s } = useQuery({ queryKey: ['system-status'], queryFn: () => api<Status>('/system/status'), refetchInterval: 60_000 });
  const row = (label: string, value: ReactNode, tone?: 'ok' | 'warn' | 'bad') => (
    <div>
      <span>{label}</span>
      {tone ? <b className={`pill p-${tone}`}>{value}</b> : value}
    </div>
  );
  return (
    <SettingsCard title="Estado del sistema" hideSave>
      {!s ? (
        <p className="muted">Cargando…</p>
      ) : (
        <div className="kv">
          {row('Versión', s.version)}
              {row('Base de datos', s.db === 'ok' ? 'Conectada' : s.db, s.db === 'ok' ? 'ok' : 'bad')}
              {row('Tareas programadas', s.jobs === 'ok' ? 'Funcionando' : 'Detenidas', s.jobs === 'ok' ? 'ok' : 'bad')}
              {row('Último mensaje de WhatsApp', s.whatsapp.lastWebhookAt ? fmtDateTime(s.whatsapp.lastWebhookAt) : 'Nunca')}
              {row(
                'Certificado de ARCA',
                !s.arca.hasCertificate ? 'Sin certificado' : `Vence el ${fmtDateTime(s.arca.certExpiresAt).slice(0, 10)} (${s.arca.daysLeft} días)`,
                !s.arca.hasCertificate || (s.arca.daysLeft ?? 0) < 30 ? 'warn' : 'ok',
              )}
              {s.arca.caeErrors > 0 && row('Comprobantes sin CAE', s.arca.caeErrors, 'bad')}
              {row('Disco', `${s.disk.usedPct} % usado · quedan ${size(s.disk.freeBytes)}`, s.disk.usedPct >= 80 ? 'bad' : 'ok')}
              {row(
                'Última copia de seguridad',
                !s.backup.enabled ? 'Sin configurar en este servidor' : s.backup.last ? `${fmtDateTime(s.backup.last.at)} · ${s.backup.last.status === 'ok' ? 'bien' : 'falló'}` : 'Todavía ninguna',
                !s.backup.enabled ? 'warn' : s.backup.last?.status === 'ok' ? 'ok' : 'bad',
              )}
              {s.backup.next && row('Próxima copia', fmtDateTime(s.backup.next))}
        </div>
      )}
    </SettingsCard>
  );
}

function BackupsCard({ canRun, canDownload }: { canRun: boolean; canDownload: boolean }) {
  const qc = useQueryClient();
  const toast = useToast();
  const { data = [] } = useQuery({ queryKey: ['backups'], queryFn: () => api<BackupRow[]>('/backups') });
  const [note, setNote] = useState('');
  const [error, setError] = useState<string | null>(null);
  const running = data.some((b) => b.status === 'pendiente' || b.status === 'en_curso');
  // 19.3: al terminar, avisa con el resultado y el tamaño (el avance llega por socket).
  const seen = useRef(new Map<string, string>());
  useEffect(() => {
    for (const b of data) {
      const prev = seen.current.get(b.id);
      if ((prev === 'pendiente' || prev === 'en_curso') && b.status === 'ok') toast(`Copia de seguridad lista (${size(b.sizeBytes)}).`);
      if ((prev === 'pendiente' || prev === 'en_curso') && b.status === 'error') toast(`Falló la copia de seguridad: ${b.error ?? ''}`);
      seen.current.set(b.id, b.status);
    }
  }, [data, toast]);
  const run = async () => {
    setError(null);
    try {
      await api('/backups', { method: 'POST', body: { note: note.trim() || undefined } });
      setNote('');
      await qc.invalidateQueries({ queryKey: ['backups'] });
      toast('Copia pedida: el avance se ve en la lista.');
    } catch (e) {
      setError(errorText(e));
    }
  };
  const download = (id: string) => downloadPdf(`/backups/${id}/download`).catch((e) => setError(errorText(e)));
  return (
    <SettingsCard title="Copias de seguridad" locked hideSave error={error}>
      {canRun && (
        <div className="row" style={{ alignItems: 'end' }}>
          <Field label="Nota (opcional)" hint="Por ejemplo: antes de cambiar la lista de precios.">
            <input type="text" maxLength={200} value={note} onChange={(e) => setNote(e.target.value)} />
          </Field>
          <button type="button" className="btn pri" onClick={() => void run()} disabled={running} data-write>
            {running ? 'Copia en curso…' : 'Hacer copia ahora'}
          </button>
        </div>
      )}
      <p className="muted">Las copias se cifran y se suben fuera del servidor. Acá se pueden bajar las de las últimas 48 h (cifradas: solo se abren con la clave que guarda el técnico).</p>
      <div className="tablewrap">
        <table className="rt">
          <thead>
            <tr>
              <th>Fecha</th>
              <th>Tipo</th>
              <th>Estado</th>
              <th>Tamaño</th>
              <th>Detalle</th>
              <th />
            </tr>
          </thead>
          <tbody>
            {data.length === 0 && (
              <tr>
                <td colSpan={6} className="muted">
                  Todavía no hay copias.
                </td>
              </tr>
            )}
            {data.map((b) => (
              <tr key={b.id}>
                <td data-label="Fecha">{fmtDateTime(b.requestedAt)}</td>
                <td data-label="Tipo">{b.kindLabel}</td>
                <td data-label="Estado">
                  <span className={`pill ${STATUS_PILL[b.status][0]}`}>{STATUS_PILL[b.status][1]}</span>
                </td>
                <td data-label="Tamaño">{size(b.sizeBytes)}</td>
                <td data-label="Detalle">
                  {b.status === 'error' ? <span style={{ color: 'var(--bad)' }}>{b.error}</span> : b.step || [b.note, b.requestedBy, b.remote.join(', ')].filter(Boolean).join(' · ')}
                </td>
                <td>
                  {canDownload && b.downloadable && (
                    <button type="button" className="btn sm" onClick={() => void download(b.id)}>
                      Descargar 🔒
                    </button>
                  )}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </SettingsCard>
  );
}

function ScheduleCard({ s }: { s: Settings }) {
  const f = useSectionForm('backup', s.backup);
  const v = f.value!;
  const [times, setTimes] = useState(v.schedule.join(', '));
  const r = v.retention;
  const setRet = (k: keyof typeof r, n: number) => f.set('retention', { ...r, [k]: n });
  return (
    <SettingsCard title="Horarios y conservación de copias" historyOf="backup" onSubmit={f.save} saving={f.saving} error={f.error} dirty={f.isDirty} onReset={() => (f.reset(), setTimes(s.backup.schedule.join(', ')))}>
      <div className="formgrid">
        <Field label="Horarios de la copia de la base" hint="Hora de Argentina, separadas por coma. La primera del día es la diaria.">
          <input
            type="text"
            value={times}
            onChange={(e) => {
              setTimes(e.target.value);
              f.set('schedule', e.target.value.split(/[,\s]+/).filter(Boolean));
            }}
          />
        </Field>
        <Field label="Copia de archivos y configuración">
          <input type="time" value={v.filesSchedule} onChange={(e) => f.set('filesSchedule', e.target.value)} />
        </Field>
        <Field label="Intradía (días)">
          <input type="number" inputMode="numeric" min={1} max={30} value={r.intraday} onChange={(e) => setRet('intraday', Number(e.target.value))} />
        </Field>
        <Field label="Diarias (días)">
          <input type="number" inputMode="numeric" min={1} max={90} value={r.daily} onChange={(e) => setRet('daily', Number(e.target.value))} />
        </Field>
        <Field label="Semanales (semanas)">
          <input type="number" inputMode="numeric" min={1} max={52} value={r.weekly} onChange={(e) => setRet('weekly', Number(e.target.value))} />
        </Field>
        <Field label="Mensuales (meses)">
          <input type="number" inputMode="numeric" min={1} max={120} value={r.monthly} onChange={(e) => setRet('monthly', Number(e.target.value))} />
        </Field>
        <Field label="Manuales y previas a operaciones (días)">
          <input type="number" inputMode="numeric" min={7} max={365} value={r.manual} onChange={(e) => setRet('manual', Number(e.target.value))} />
        </Field>
        <label className="check full">
          <input type="checkbox" checked={v.beforeRiskyOps} onChange={(e) => f.set('beforeRiskyOps', e.target.checked)} />
          Hacer una copia antes del cambio masivo de precios y de las importaciones
        </label>
        <p className="muted full">La conservación la aplica el almacenamiento externo (reglas de vencimiento por carpeta): si la cambiás acá, avisale al técnico para que la actualice allá.</p>
      </div>
    </SettingsCard>
  );
}

function ExportsCard() {
  const [period, setPeriod] = useState(thisMonth());
  const [error, setError] = useState<string | null>(null);
  const needsPeriod = (k: ExportKind) => k === 'comprobantes' || k.startsWith('iva-');
  const go = (k: ExportKind) => downloadPdf(`/exports/${k}${needsPeriod(k) ? `?period=${period}` : ''}`).catch((e) => setError(errorText(e)));
  return (
    <SettingsCard title="Exportaciones" hideSave error={error}>
      <Field label="Período (para comprobantes y libro IVA)">
        <input type="month" value={period} onChange={(e) => setPeriod(e.target.value)} />
      </Field>
      <div className="row">
        {EXPORT_KINDS.map(([k, label]) => (
          <button key={k} type="button" className="btn" onClick={() => void go(k)} disabled={needsPeriod(k) && !period}>
            {label}
          </button>
        ))}
      </div>
      <p className="muted">Planillas CSV que abren directo en Excel. El libro IVA sale en el formato de importación de ARCA (pasáselo al contador para que lo revise).</p>
    </SettingsCard>
  );
}

function ImportCard() {
  const qc = useQueryClient();
  const toast = useToast();
  const [entity, setEntity] = useState<ImportEntity>('clientes');
  const [cutoff, setCutoff] = useState(new Date(Date.now() - 3 * 3_600_000).toISOString().slice(0, 10));
  const [preview, setPreview] = useState<ImportView | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [control, setControl] = useState(false);
  const upload = async (file: File | undefined) => {
    if (!file) return;
    setError(null);
    setPreview(null);
    const body = new FormData();
    body.append('cutoff', cutoff);
    body.append('file', file);
    try {
      setPreview(await api<ImportView>(`/imports/${entity}`, { method: 'POST', body }));
    } catch (e) {
      setError(errorText(e));
    }
  };
  const apply = async () => {
    if (!preview) return;
    setBusy(true);
    setError(null);
    try {
      const r = await api<ImportView>(`/imports/${preview.id}/apply`, { method: 'POST' });
      setPreview(r);
      await qc.invalidateQueries();
      toast(`Importación aplicada: ${r.summary.apply} filas.`);
    } catch (e) {
      setError(errorText(e));
    } finally {
      setBusy(false);
    }
  };
  const ACTION = { crear: ['p-ok', 'Crear'], ajustar: ['p-info', 'Ajustar'], omitir: ['p-mute', 'Omitir'], error: ['p-bad', 'Error'] } as const;
  return (
    <SettingsCard title="Importación inicial" locked hideSave error={error}>
      <p className="muted">
        Orden: 1) productos (desde <Link to="/inventario/productos">Inventario → Productos → Importar CSV</Link>), 2) clientes, 3) stock, 4) saldos. Antes de aplicar se hace una copia de seguridad; cada archivo se aplica una sola vez y todo junto. Para que la numeración siga la que ya usan, ajustá los contadores en <Link to="/configuracion/negocio">Negocio y comprobantes</Link>.
      </p>
      <div className="formgrid">
        <Field label="Qué importás">
          <select value={entity} onChange={(e) => (setEntity(e.target.value as ImportEntity), setPreview(null))}>
            {IMPORT_ENTITIES.map(([k, label]) => (
              <option key={k} value={k}>
                {label}
              </option>
            ))}
          </select>
        </Field>
        <Field label="Fecha de corte">
          <input type="date" value={cutoff} onChange={(e) => setCutoff(e.target.value)} />
        </Field>
        <Field label="Archivo CSV" hint={`Columnas: ${IMPORT_COLUMNS[entity].join(', ')} (* obligatoria).`} className="full">
          <input type="file" accept=".csv,text/csv" onChange={(e) => void upload(e.target.files?.[0])} onClick={(e) => (e.currentTarget.value = '')} />
        </Field>
      </div>
      {preview && (
        <>
          <div className="row">
            <span className="pill p-mute">{preview.summary.rows} filas</span>
            <span className="pill p-ok">{preview.summary.apply} para aplicar</span>
            <span className="pill p-mute">{preview.summary.skip} omitidas</span>
            {preview.summary.errors > 0 && <span className="pill p-bad">{preview.summary.errors} con error</span>}
            {preview.status === 'aplicada' && <span className="pill p-ok">Aplicada {fmtDateTime(preview.appliedAt)}</span>}
          </div>
          <div className="tablewrap" style={{ maxHeight: 360, overflow: 'auto' }}>
            <table className="rt">
              <thead>
                <tr>
                  <th>Fila</th>
                  <th>Qué pasa</th>
                  <th>Datos</th>
                  <th>Detalle</th>
                </tr>
              </thead>
              <tbody>
                {preview.rows.map((r) => (
                  <tr key={r.line}>
                    <td data-label="Fila">{r.line}</td>
                    <td data-label="Qué pasa">
                      <span className={`pill ${ACTION[r.action][0]}`}>{ACTION[r.action][1]}</span>
                    </td>
                    <td data-label="Datos">{Object.values(r.data).filter(Boolean).slice(0, 4).join(' · ')}</td>
                    <td data-label="Detalle">{r.note}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          {preview.status === 'vista_previa' && (
            <div className="row">
              <button type="button" className="btn pri" disabled={busy || preview.summary.errors > 0 || preview.summary.apply === 0} onClick={() => void apply()} data-write>
                {busy ? 'Haciendo copia e importando…' : `Aplicar ${preview.summary.apply} filas`}
              </button>
              {preview.summary.errors > 0 && <span className="muted">Corregí las filas con error y volvé a subir el archivo.</span>}
            </div>
          )}
        </>
      )}
      <div className="row">
        <button type="button" className="btn" onClick={() => setControl(true)}>
          Planilla de control
        </button>
      </div>
      {control && <ControlModal onClose={() => setControl(false)} />}
    </SettingsCard>
  );
}

function ControlModal({ onClose }: { onClose: () => void }) {
  const { data: c } = useQuery({ queryKey: ['import-control'], queryFn: () => api<Control>('/imports/control') });
  return (
    <Modal title="Planilla de control" onClose={onClose}>
      {!c ? (
        <p className="muted">Cargando…</p>
      ) : (
        <div className="stack">
          <p className="muted">Comparala con tus números. Si coinciden, bajala, firmala y guardala: con eso arranca el sistema.</p>
          <div className="kv">
            <div>
              <span>Productos activos</span>
              {c.products} ({c.variants} variantes)
            </div>
            <div>
              <span>Unidades en stock</span>
              {c.units}
            </div>
            <div>
              <span>Clientes</span>
              {c.customers}
            </div>
            <div>
              <span>Suma de saldos</span>
              {formatARS(c.balanceCents)}
            </div>
          </div>
          <div className="tablewrap" style={{ maxHeight: 280, overflow: 'auto' }}>
            <table className="rt">
              <tbody>
                {c.balances.map((b) => (
                  <tr key={b.code}>
                    <td data-label="Cliente">
                      {b.code} {b.name}
                    </td>
                    <td data-label="Saldo" className="num">
                      {formatARS(b.balanceCents)}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          <button type="button" className="btn pri" onClick={() => void downloadPdf('/imports/control.csv')}>
            Bajar planilla para firmar
          </button>
        </div>
      )}
    </Modal>
  );
}
