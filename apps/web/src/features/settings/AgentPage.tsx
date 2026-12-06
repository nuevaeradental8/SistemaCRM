import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useState } from 'react';
import { SectionHeader } from '../../app/Layout';
import { SETTINGS_TABS } from '../../app/nav';
import { errorText, Field, useToast } from '../../components/ui';
import { api } from '../../lib/api';
import { fmtDateTime } from '../../lib/format';
import { SettingsNotice } from './BusinessPage';
import { SettingsCard, ToConfirm, useSectionForm, useSettings, type Settings } from './common';

interface AiStatus {
  provider: string;
  visionModel: string;
  simulated: boolean;
  hasKey: boolean;
  keyFromEnv: boolean;
  last4: string | null;
  setAt: string | null;
  setBy: string | null;
}

/** 7.11.8 / 10.6 Agente e integraciones. Etapa 7: solo Inteligencia artificial para leer comprobantes de proveedores. */
export function AgentPage() {
  const { data } = useSettings();
  return (
    <>
      <SectionHeader title="Configuración" tabs={SETTINGS_TABS} />
      <SettingsNotice />
      {data && (
        <div className="stack">
          <AiCard s={data} />
          <KeyCard />
        </div>
      )}
    </>
  );
}

function AiCard({ s }: { s: Settings }) {
  const f = useSectionForm('ai', s.ai);
  const v = f.value!;
  return (
    <SettingsCard title="Inteligencia artificial" locked historyOf="ai" onSubmit={f.save} saving={f.saving} error={f.error} dirty={f.isDirty} onReset={f.reset}>
      <div className="formgrid">
        <Field label={<>Proveedor <ToConfirm show={s.toConfirm.includes('ai.provider')} /></>}>
          <select value={v.provider} onChange={(e) => f.set('provider', e.target.value as 'anthropic')}>
            <option value="anthropic">Anthropic (Claude)</option>
          </select>
        </Field>
        <Field label={<>Modelo para leer comprobantes <ToConfirm show={s.toConfirm.includes('ai.visionModel')} /></>} hint="Lee fotos y PDF de remitos y facturas de proveedores.">
          <input value={v.visionModel} onChange={(e) => f.set('visionModel', e.target.value.trim())} />
        </Field>
        <Field label="Tiempo límite por lectura (segundos)">
          <input type="number" inputMode="numeric" min={5} max={300} value={v.visionTimeoutMs / 1000} onChange={(e) => f.set('visionTimeoutMs', Math.round(Number(e.target.value) * 1000))} />
        </Field>
      </div>
    </SettingsCard>
  );
}

function KeyCard() {
  const toast = useToast();
  const qc = useQueryClient();
  const st = useQuery({ queryKey: ['ai-status'], queryFn: () => api<AiStatus>('/settings/ai/status') }).data;
  const [key, setKey] = useState('');
  const [test, setTest] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const save = async () => {
    setBusy(true);
    setError(null);
    try {
      await api('/settings/ai/api-key', { method: 'PUT', body: { apiKey: key.trim() } });
      setKey('');
      await qc.invalidateQueries({ queryKey: ['ai-status'] });
      toast('Clave guardada (cifrada)');
    } catch (e) {
      setError(errorText(e));
    } finally {
      setBusy(false);
    }
  };
  const probe = async () => {
    setBusy(true);
    try {
      const r = await api<{ ok: boolean; model?: string; latencyMs?: number; message?: string }>('/settings/ai/test', { method: 'POST' });
      setTest(r.ok ? `Funciona: respondió ${r.model} en ${r.latencyMs} ms.` : `No funciona: ${r.message}`);
    } catch (e) {
      setTest(errorText(e));
    } finally {
      setBusy(false);
    }
  };
  return (
    <SettingsCard title="Clave de API" locked error={error} hideSave>
      {st && (
        <div className={`banner ${st.hasKey || st.simulated ? 'info' : 'warn'}`} role="status">
          {st.simulated
            ? 'Modo de prueba: se usa un lector simulado, sin llamar al proveedor.'
            : st.last4
              ? `Clave cargada que termina en …${st.last4}, el ${fmtDateTime(st.setAt).split(' ')[0]}${st.setBy ? ` por ${st.setBy}` : ''}.`
              : st.keyFromEnv
                ? 'Se usa la clave inicial del servidor. Reemplazala acá para administrarla desde la pantalla.'
                : 'Todavía no hay clave: el ingreso de mercadería se carga a mano.'}
        </div>
      )}
      <Field label="Nueva clave" hint="Se guarda cifrada y nunca se vuelve a mostrar. Reemplazarla pide tu contraseña.">
        <input type="password" autoComplete="off" value={key} onChange={(e) => setKey(e.target.value)} placeholder="sk-ant-…" />
      </Field>
      <div className="row" style={{ gap: 8 }}>
        <button type="button" className="btn pri" onClick={save} disabled={busy || key.trim().length < 20} data-write>
          Reemplazar clave
        </button>
        <button type="button" className="btn" onClick={probe} disabled={busy}>
          Probar conexión
        </button>
      </div>
      {test && (
        <p className="sub" role="status">
          {test}
        </p>
      )}
    </SettingsCard>
  );
}
