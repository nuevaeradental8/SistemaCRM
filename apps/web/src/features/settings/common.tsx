import type { AgentSettings, AiModelConfig, AiUse, RetentionSettings, TemplateKind, BackupSettings } from '@ned/shared';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useEffect, useRef, useState, type FormEvent, type ReactNode } from 'react';
import { errorText, Modal, useToast } from '../../components/ui';
import { api } from '../../lib/api';
import { fmtDateTime } from '../../lib/format';
import type { AuditEntry, DeliverySettings, UserRow } from '../../lib/types';

export interface Settings {
  version: number;
  toConfirm: string[];
  logoUrl: string | null;
  business: { name: string; legalName?: string; cuit?: string; ivaCondition: string; iibb?: string; activityStart?: string; address?: string; phone?: string; email?: string };
  bank: { alias?: string; cbu?: string; bankName?: string; holder?: string };
  documents: { remitoFooter?: string; invoiceFooter?: string; quoteFooter?: string; remitoCopies: string[]; showCcBox: boolean };
  quotes: { defaultValidityDays: number };
  remito: { pointOfSale: number; mode: 'interno' | 'cai'; cai?: string; caiExpiry?: string };
  arca: { mode: 'webservice' | 'manual'; env: 'homologacion' | 'produccion'; cuit: string; pointOfSale: number; manualPointOfSale: number; cfIdentificationThresholdCents: number | null };
  ai: { models: Record<AiUse, AiModelConfig>; monthlyBudgetUsd: number | null; alertAtPct: number; prices: { model: string; inputUsdPerMTok: number; outputUsdPerMTok: number }[] };
  agent: AgentSettings;
  whatsapp: { phoneNumberId: string; wabaId: string; templates: Record<TemplateKind, { name: string; language: string } | null> };
  retention: RetentionSettings;
  circulo: { surcharges: { '1': number; '3': number; '6': number }; closingDay: number; fileFormat: 'v1' };
  notifications: { rules: { event: string; inApp: string[]; email: string[] }[] };
  security: { idleLogoutHours: number; screenLockMinutes: number };
  inventory: { defaultMinPerVariant: number; replenishmentFactor: number; strictStock: boolean; barcodeScanner: { suffix: 'Enter' | 'Tab'; minLength: number } };
  sales: { paymentMethods: { key: string; label: string; active: boolean; channels: ('mostrador' | 'pedido')[] }[]; defaultVatRate: number; priceRounding: number; allowBelowCost: boolean };
  credit: { defaultTermDays: number; defaultLimitCents: number; overLimitPolicy: 'autorizar' | 'bloquear'; overdueGraceDays: number };
  limits: { maxDiscountPct: number };
  delivery: DeliverySettings;
  backup: BackupSettings;
  counters: Record<'quote' | 'return' | 'po' | 'remito', number>;
  devices: { id: string; name: string; registeredAt: string; registeredBy: string }[];
}

export type SectionKey = 'sales' | 'credit' | 'limits' | 'inventory' | 'business' | 'bank' | 'documents' | 'quotes' | 'remito' | 'arca' | 'circulo' | 'ai' | 'agent' | 'whatsapp' | 'retention' | 'notifications' | 'security' | 'delivery' | 'backup';

export const useSettings = () => useQuery({ queryKey: ['settings'], queryFn: () => api<Settings>('/settings') });
export const useUsers = () => useQuery({ queryKey: ['users'], queryFn: () => api<UserRow[]>('/users') });

/**
 * Estado local de una sección. Mientras no se edita, sigue al servidor: un cambio hecho en otra computadora
 * aparece solo (llega por websocket). Si se está editando, no pisa lo que escribió el usuario.
 */
export function useSectionForm<T extends object>(section: SectionKey, server: T | undefined) {
  const qc = useQueryClient();
  const toast = useToast();
  const [value, setValue] = useState<T | undefined>(server);
  const [error, setError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const dirty = useRef(false);
  const [isDirty, setIsDirty] = useState(false);
  const markDirty = (d: boolean) => {
    dirty.current = d;
    setIsDirty(d);
  };
  const serverJson = JSON.stringify(server);
  useEffect(() => {
    if (!dirty.current) setValue(server);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [serverJson]);

  const set = <K extends keyof T>(key: K, v: T[K]) => {
    markDirty(true);
    setValue((prev) => ({ ...(prev as T), [key]: v }));
  };
  const save = async (e?: FormEvent) => {
    e?.preventDefault();
    setSaving(true);
    setError(null);
    try {
      await api(`/settings/${section}`, { method: 'PATCH', body: value });
      markDirty(false);
      await qc.invalidateQueries({ queryKey: ['settings'] });
      toast('Guardado. Ya se ve en todas las computadoras.');
    } catch (err) {
      setError(errorText(err));
    } finally {
      setSaving(false);
    }
  };
  const reset = () => {
    markDirty(false);
    setValue(server);
    setError(null);
  };
  return { value, set, save, reset, error, saving, isDirty };
}

export function SettingsCard({
  title,
  locked,
  historyOf,
  onSubmit,
  saving,
  error,
  dirty,
  onReset,
  children,
  hideSave,
}: {
  title: string;
  locked?: boolean;
  historyOf?: string;
  onSubmit?: (e: FormEvent) => void;
  saving?: boolean;
  error?: string | null;
  dirty?: boolean;
  onReset?: () => void;
  children: ReactNode;
  hideSave?: boolean;
}) {
  const [history, setHistory] = useState(false);
  return (
    <form className="panel" onSubmit={onSubmit}>
      <div className="panel-h">
        <h2>
          {title} {locked && <span title="Pide reconfirmar la contraseña" aria-label="Pide reconfirmar la contraseña">🔒</span>}
        </h2>
        {historyOf && (
          <button type="button" className="btn sm" onClick={() => setHistory(true)}>
            Ver historial
          </button>
        )}
      </div>
      <div className="panel-b stack">
        {children}
        {error && (
          <div className="banner bad" role="alert">
            {error}
          </div>
        )}
        {!hideSave && (
          <div className="row">
            <button className="btn pri" disabled={saving || !dirty} data-write>
              {saving ? 'Guardando…' : 'Guardar'}
            </button>
            {dirty && (
              <button type="button" className="btn" onClick={onReset}>
                Descartar cambios
              </button>
            )}
          </div>
        )}
      </div>
      {history && historyOf && <HistoryModal section={historyOf} title={title} onClose={() => setHistory(false)} />}
    </form>
  );
}

export const ToConfirm = ({ show }: { show: boolean }) => (show ? <span className="pill p-warn">a confirmar</span> : null);

const show = (v: unknown) => (v === '' || v === null || v === undefined ? '(vacío)' : typeof v === 'object' ? JSON.stringify(v) : String(v));

/** Diferencias campo por campo entre dos versiones de una sección. */
export function diff(before: unknown, after: unknown): { key: string; from: string; to: string }[] {
  if (typeof before !== 'object' || typeof after !== 'object' || !before || !after) {
    return [{ key: '', from: show(before), to: show(after) }];
  }
  const keys = new Set([...Object.keys(before), ...Object.keys(after)]);
  return [...keys]
    .filter((k) => JSON.stringify((before as Record<string, unknown>)[k]) !== JSON.stringify((after as Record<string, unknown>)[k]))
    .map((k) => ({ key: k, from: show((before as Record<string, unknown>)[k]), to: show((after as Record<string, unknown>)[k]) }));
}

function HistoryModal({ section, title, onClose }: { section: string; title: string; onClose: () => void }) {
  const history = useQuery({ queryKey: ['settings-history', section], queryFn: () => api<AuditEntry[]>(`/settings/history?section=${section}`) });
  const users = useUsers();
  const name = (id: string | null) => users.data?.find((u) => u.id === id)?.name ?? '—';
  return (
    <Modal title={`Historial: ${title}`} onClose={onClose} wide>
      {history.data?.length === 0 && <p className="muted">Todavía no hubo cambios.</p>}
      {history.data?.map((h) => (
        <div key={h._id} className="panel panel-b" style={{ padding: 12 }}>
          <div className="row" style={{ justifyContent: 'space-between' }}>
            <b>{name(h.userId)}</b>
            <span className="muted">{fmtDateTime(h.at)}</span>
          </div>
          <ul style={{ margin: '6px 0 0', paddingLeft: 18 }}>
            {diff(h.before, h.after).map((d) => (
              <li key={d.key}>
                {d.key && <span className="mono">{d.key}: </span>}
                <s className="muted">{d.from}</s> → <b>{d.to}</b>
              </li>
            ))}
          </ul>
        </div>
      ))}
    </Modal>
  );
}
