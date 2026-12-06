import { formatARS, parseARS } from '@ned/shared';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useState, type ChangeEvent } from 'react';
import { SectionHeader } from '../../app/Layout';
import { SETTINGS_TABS } from '../../app/nav';
import { errorText, Field, useToast } from '../../components/ui';
import { api } from '../../lib/api';
import { fmtDateTime } from '../../lib/format';
import { SettingsNotice } from './BusinessPage';
import { SettingsCard, ToConfirm, useSectionForm, useSettings, type Settings } from './common';

interface CertStatus {
  hasCertificate: boolean;
  subject: string;
  expiresAt: string | null;
  daysLeft: number | null;
  pendingCsr: boolean;
  mode: string;
  env: string;
}

/** 7.11.2 Configuración → ARCA (🔒): modo, entorno, CUIT, puntos de venta, certificado, CSR y prueba de conexión. */
export function ArcaPage() {
  const { data } = useSettings();
  return (
    <>
      <SectionHeader title="Configuración" tabs={SETTINGS_TABS} />
      <SettingsNotice />
      {data && (
        <div className="stack">
          <ArcaCard s={data} />
          <CertificateCard />
          <ConnectionCard />
          <GuideCard />
        </div>
      )}
    </>
  );
}

function ArcaCard({ s }: { s: Settings }) {
  const f = useSectionForm('arca', s.arca);
  const v = f.value!;
  const tc = (k: string) => s.toConfirm.includes(`arca.${k}`);
  const [threshold, setThreshold] = useState(v.cfIdentificationThresholdCents === null ? '' : String(v.cfIdentificationThresholdCents / 100));
  const cents = threshold.trim() === '' ? null : parseARS(threshold);
  const setEnv = (env: 'homologacion' | 'produccion') => {
    // Confirmación explícita para pasar a producción (7.11.2).
    if (env === 'produccion' && !window.confirm('¿Pasar a PRODUCCIÓN? Las facturas que se emitan desde ahora son comprobantes reales ante ARCA.')) return;
    f.set('env', env);
  };
  return (
    <SettingsCard title="Facturación electrónica" locked historyOf="arca" onSubmit={f.save} saving={f.saving} error={f.error} dirty={f.isDirty} onReset={f.reset}>
      <div className="formgrid">
        <Field label={<>Modo <ToConfirm show={tc('mode')} /></>} hint={v.mode === 'manual' ? 'Las facturas quedan para cargarlas a mano en "Comprobantes en línea" (9.4).' : 'El CAE se pide solo, por webservice.'}>
          <select value={v.mode} onChange={(e) => f.set('mode', e.target.value as 'webservice' | 'manual')}>
            <option value="webservice">Webservice (automático)</option>
            <option value="manual">Manual (Comprobantes en línea)</option>
          </select>
        </Field>
        <Field label="Entorno" hint={v.env === 'produccion' ? 'Comprobantes reales.' : 'Pruebas: los comprobantes no tienen validez.'}>
          <select value={v.env} onChange={(e) => setEnv(e.target.value as 'homologacion' | 'produccion')}>
            <option value="homologacion">Homologación (pruebas)</option>
            <option value="produccion">Producción</option>
          </select>
        </Field>
        <Field label={<>CUIT del emisor <ToConfirm show={tc('cuit')} /></>}>
          <input inputMode="numeric" value={v.cuit} onChange={(e) => f.set('cuit', e.target.value.replace(/\D/g, '').slice(0, 11))} placeholder="11 dígitos" />
        </Field>
        <Field label={<>Punto de venta (webservice) <ToConfirm show={tc('pointOfSale')} /></>}>
          <input type="number" inputMode="numeric" min={1} value={v.pointOfSale} onChange={(e) => f.set('pointOfSale', Number(e.target.value))} />
        </Field>
        <Field label={<>Punto de venta (Comprobantes en línea) <ToConfirm show={tc('manualPointOfSale')} /></>} hint="Tiene que ser distinto del de webservice: ARCA no permite usar el mismo en los dos sistemas.">
          <input type="number" inputMode="numeric" min={1} value={v.manualPointOfSale} onChange={(e) => f.set('manualPointOfSale', Number(e.target.value))} />
        </Field>
        <Field
          label={<>Identificar al consumidor final desde (ARS) <ToConfirm show={tc('cfIdentificationThresholdCents')} /></>}
          hint={threshold.trim() === '' ? 'Sin definir: no se piden nombre ni DNI. Confirmá el monto vigente con el contador.' : cents !== null ? `Las ventas a consumidor final de más de ${formatARS(cents)} piden nombre y DNI.` : undefined}
          error={threshold.trim() !== '' && cents === null ? 'Monto inválido' : null}
        >
          <input
            inputMode="decimal"
            value={threshold}
            onChange={(e) => {
              setThreshold(e.target.value);
              const c = e.target.value.trim() === '' ? null : parseARS(e.target.value);
              if (c === null ? e.target.value.trim() === '' : c >= 0) f.set('cfIdentificationThresholdCents', c);
            }}
          />
        </Field>
      </div>
    </SettingsCard>
  );
}

const useCertStatus = () => useQuery({ queryKey: ['arca-status'], queryFn: () => api<CertStatus>('/settings/arca/status') });

function CertificateCard() {
  const toast = useToast();
  const qc = useQueryClient();
  const st = useCertStatus().data;
  const [certPem, setCertPem] = useState('');
  const [keyPem, setKeyPem] = useState('');
  const [org, setOrg] = useState('');
  const [cn, setCn] = useState('ned-crm');
  const [csr, setCsr] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const readFile = (set: (s: string) => void) => (e: ChangeEvent<HTMLInputElement>) => void e.target.files?.[0]?.text().then(set);
  const upload = async () => {
    setBusy(true);
    setError(null);
    try {
      await api('/settings/arca/certificate', { method: 'PUT', body: { certPem, ...(keyPem.trim() && { keyPem }) } });
      setCertPem('');
      setKeyPem('');
      await qc.invalidateQueries({ queryKey: ['arca-status'] });
      toast('Certificado guardado (la clave queda cifrada)');
    } catch (e) {
      setError(errorText(e));
    } finally {
      setBusy(false);
    }
  };
  const genCsr = async () => {
    setBusy(true);
    setError(null);
    try {
      const r = await api<{ csrPem: string }>('/settings/arca/csr', { method: 'POST', body: { organization: org, commonName: cn } });
      setCsr(r.csrPem);
      await qc.invalidateQueries({ queryKey: ['arca-status'] });
    } catch (e) {
      setError(errorText(e));
    } finally {
      setBusy(false);
    }
  };
  return (
    <SettingsCard title="Certificado digital" locked error={error} hideSave>
      {st && (
        <div className={`banner ${!st.hasCertificate ? 'warn' : st.daysLeft !== null && st.daysLeft <= 30 ? 'bad' : 'info'}`} role="status">
          {st.hasCertificate
            ? `Certificado cargado: ${st.subject}. Vence el ${fmtDateTime(st.expiresAt).split(' ')[0]} (${st.daysLeft} días).`
            : 'Todavía no hay certificado: se puede facturar en modo manual.'}
          {st.pendingCsr && ' Hay un pedido de certificado generado: subí el certificado que entregue ARCA (sin la clave).'}
        </div>
      )}
      <div className="formgrid">
        <Field label="Organización (para el pedido)">
          <input value={org} onChange={(e) => setOrg(e.target.value)} placeholder="Nueva Era Dental" />
        </Field>
        <Field label="Nombre del certificado">
          <input value={cn} onChange={(e) => setCn(e.target.value)} />
        </Field>
      </div>
      <button type="button" className="btn" onClick={genCsr} disabled={busy || !org.trim()} data-write>
        Generar clave y pedido de certificado (CSR)
      </button>
      {csr && (
        <Field label="Pedido de certificado (CSR): copialo en la web de ARCA">
          <textarea readOnly value={csr} rows={6} className="mono" onFocus={(e) => e.target.select()} />
        </Field>
      )}
      <Field label="Certificado (PEM)">
        <textarea value={certPem} onChange={(e) => setCertPem(e.target.value)} rows={4} className="mono" placeholder="-----BEGIN CERTIFICATE-----" />
        <input type="file" accept=".crt,.pem,.cer" aria-label="Archivo del certificado" onChange={readFile(setCertPem)} />
      </Field>
      <Field label="Clave privada (PEM, solo si no la generaste acá)">
        <textarea value={keyPem} onChange={(e) => setKeyPem(e.target.value)} rows={3} className="mono" placeholder="-----BEGIN PRIVATE KEY-----" />
        <input type="file" accept=".key,.pem" aria-label="Archivo de la clave privada" onChange={readFile(setKeyPem)} />
      </Field>
      <button type="button" className="btn pri" onClick={upload} disabled={busy || !certPem.trim()} data-write>
        Guardar certificado
      </button>
    </SettingsCard>
  );
}

function ConnectionCard() {
  const [result, setResult] = useState<string | null>(null);
  const [numbers, setNumbers] = useState<{ type: string; letter: string; cbteTipo: number; last: number }[] | null>(null);
  const [busy, setBusy] = useState(false);
  const test = async () => {
    setBusy(true);
    try {
      const r = await api<{ ok: boolean; env: string; message?: string; dummy?: { appServer: string; dbServer: string; authServer: string } }>('/settings/arca/test', { method: 'POST' });
      setResult(r.ok ? `Conexión correcta con ARCA (${r.env === 'produccion' ? 'producción' : 'homologación'}): servidores ${r.dummy?.appServer}/${r.dummy?.dbServer}/${r.dummy?.authServer} y credenciales vigentes.` : `No se pudo conectar: ${r.message}`);
      if (r.ok) setNumbers((await api<{ items: { type: string; letter: string; cbteTipo: number; last: number }[] }>('/settings/arca/last-numbers')).items);
    } catch (e) {
      setResult(errorText(e));
    } finally {
      setBusy(false);
    }
  };
  return (
    <SettingsCard title="Probar conexión" hideSave>
      <button type="button" className="btn" onClick={test} disabled={busy}>
        {busy ? 'Probando…' : 'Probar conexión con ARCA'}
      </button>
      {result && (
        <p className="sub" role="status">
          {result}
        </p>
      )}
      {numbers && (
        <ul style={{ margin: 0, paddingLeft: 18 }}>
          {numbers.map((n) => (
            <li key={n.cbteTipo}>
              {n.type === 'factura' ? 'Factura' : 'Nota de crédito'} {n.letter} (cód. {n.cbteTipo}): último autorizado <b className="num">{n.last}</b>
            </li>
          ))}
        </ul>
      )}
    </SettingsCard>
  );
}

function GuideCard() {
  return (
    <SettingsCard title="Cómo obtener el certificado" hideSave>
      <ol style={{ margin: 0, paddingLeft: 18 }} className="stack">
        <li>Cargá el CUIT arriba y tocá "Generar clave y pedido de certificado". La clave privada se guarda cifrada y nunca sale del servidor.</li>
        <li>
          Entrá a la web de ARCA con clave fiscal y abrí <b>Administración de Certificados Digitales</b> (en homologación: <b>WSASS</b>). Creá un alias, pegá el pedido (CSR) y descargá el certificado.
        </li>
        <li>
          En <b>Administrador de Relaciones de Clave Fiscal</b>, asociá el certificado al servicio <b>wsfe</b> (Facturación electrónica).
        </li>
        <li>Pegá o subí el certificado acá y tocá "Probar conexión". Si responde bien, pasá el modo a webservice.</li>
        <li>El punto de venta de webservice se da de alta en ARCA como "Factura electrónica - Web Services", distinto del de "Comprobantes en línea".</li>
      </ol>
    </SettingsCard>
  );
}
