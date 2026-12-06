import { IVA_CONDITIONS } from '@ned/shared';
import { useQueryClient } from '@tanstack/react-query';
import { useState, type ChangeEvent } from 'react';
import { SectionHeader } from '../../app/Layout';
import { SETTINGS_TABS } from '../../app/nav';
import { errorText, Field, useToast } from '../../components/ui';
import { api, downloadPdf } from '../../lib/api';
import { SettingsCard, ToConfirm, useSectionForm, useSettings, type Settings } from './common';

export function SettingsNotice() {
  return (
    <div className="banner info" role="note">
      Cada bloque se guarda por separado y se aplica al instante en todas las computadoras. Los cambios no modifican comprobantes ni pedidos ya emitidos.
    </div>
  );
}

export function BusinessPage() {
  const { data } = useSettings();
  return (
    <>
      <SectionHeader title="Configuración" tabs={SETTINGS_TABS} />
      <SettingsNotice />
      {data && (
        <div className="stack">
          <BusinessCard s={data} />
          <LogoCard s={data} />
          <BankCard s={data} />
          <DocumentsCard s={data} />
          <PreviewCard />
          <QuotesCard s={data} />
          <RemitoCard s={data} />
          <CountersCard s={data} />
        </div>
      )}
    </>
  );
}

const text = (v: string | undefined) => v ?? '';

function BusinessCard({ s }: { s: Settings }) {
  const f = useSectionForm('business', s.business);
  const v = f.value!;
  const tc = (k: string) => s.toConfirm.includes(`business.${k}`);
  const input = (k: keyof Settings['business'], label: string, props: Record<string, unknown> = {}, wide = false) => (
    <Field label={<>{label} <ToConfirm show={tc(k)} /></>} className={wide ? 'full' : undefined}>
      <input type="text" value={text(v[k])} onChange={(e) => f.set(k, e.target.value)} {...props} />
    </Field>
  );
  return (
    <SettingsCard title="Datos del negocio" locked historyOf="business" onSubmit={f.save} saving={f.saving} error={f.error} dirty={f.isDirty} onReset={f.reset}>
      <div className="formgrid">
        {input('name', 'Nombre de fantasía')}
        {input('legalName', 'Razón social')}
        {input('cuit', 'CUIT (11 dígitos, sin guiones)', { inputMode: 'numeric', maxLength: 11 })}
        <Field label="Condición frente al IVA">
          <select value={v.ivaCondition} onChange={(e) => f.set('ivaCondition', e.target.value)}>
            {IVA_CONDITIONS.map((c) => (
              <option key={c}>{c}</option>
            ))}
          </select>
        </Field>
        {input('iibb', 'Ingresos Brutos')}
        <Field label={<>Inicio de actividades <ToConfirm show={tc('activityStart')} /></>}>
          <input type="date" value={text(v.activityStart)} onChange={(e) => f.set('activityStart', e.target.value)} />
        </Field>
        {input('address', 'Domicilio', {}, true)}
        {input('phone', 'Teléfono', { type: 'tel', inputMode: 'tel' })}
        <Field label="Email">
          <input type="email" inputMode="email" value={text(v.email)} onChange={(e) => f.set('email', e.target.value)} />
        </Field>
      </div>
    </SettingsCard>
  );
}

function LogoCard({ s }: { s: Settings }) {
  const qc = useQueryClient();
  const toast = useToast();
  const [error, setError] = useState<string | null>(null);
  const upload = async (e: ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    e.target.value = '';
    if (!file) return;
    setError(null);
    const body = new FormData();
    body.append('file', file);
    try {
      await api('/settings/logo', { method: 'POST', body });
      await qc.invalidateQueries({ queryKey: ['settings'] });
      toast('Logo actualizado.');
    } catch (err) {
      setError(errorText(err));
    }
  };
  const remove = async () => {
    try {
      await api('/settings/logo', { method: 'DELETE' });
      await qc.invalidateQueries({ queryKey: ['settings'] });
    } catch (err) {
      setError(errorText(err));
    }
  };
  return (
    <SettingsCard title="Logo" locked historyOf="logo" error={error} hideSave>
      <div className="row" style={{ gap: 16 }}>
        <div style={{ width: 160, height: 80, border: '1px dashed var(--line)', borderRadius: 8, display: 'grid', placeItems: 'center', background: '#fff' }}>
          {s.logoUrl ? <img src={s.logoUrl} alt="Logo actual" style={{ maxHeight: 72, maxWidth: 150 }} /> : <span className="muted">Sin logo</span>}
        </div>
        <div className="stack" style={{ gap: 8 }}>
          <label className="btn" data-write>
            Subir PNG o SVG
            <input type="file" accept="image/png,image/svg+xml" onChange={upload} className="sr-only" />
          </label>
          {s.logoUrl && (
            <button type="button" className="btn danger" onClick={remove} data-write>
              Quitar logo
            </button>
          )}
          <span className="muted">Hasta 1 MB. Sale en el membrete de remitos, facturas y presupuestos.</span>
        </div>
      </div>
    </SettingsCard>
  );
}

function BankCard({ s }: { s: Settings }) {
  const f = useSectionForm('bank', s.bank);
  const v = f.value!;
  return (
    <SettingsCard title="Datos bancarios para transferencias" historyOf="bank" onSubmit={f.save} saving={f.saving} error={f.error} dirty={f.isDirty} onReset={f.reset}>
      <p className="sub">Salen en presupuestos y remitos.</p>
      <div className="formgrid">
        <Field label="Alias">
          <input type="text" value={text(v.alias)} onChange={(e) => f.set('alias', e.target.value)} />
        </Field>
        <Field label="CBU (22 dígitos)">
          <input type="text" inputMode="numeric" maxLength={22} value={text(v.cbu)} onChange={(e) => f.set('cbu', e.target.value)} />
        </Field>
        <Field label="Banco">
          <input type="text" value={text(v.bankName)} onChange={(e) => f.set('bankName', e.target.value)} />
        </Field>
        <Field label="Titular">
          <input type="text" value={text(v.holder)} onChange={(e) => f.set('holder', e.target.value)} />
        </Field>
      </div>
    </SettingsCard>
  );
}

function DocumentsCard({ s }: { s: Settings }) {
  const f = useSectionForm('documents', s.documents);
  const v = f.value!;
  return (
    <SettingsCard title="Textos de los comprobantes" historyOf="documents" onSubmit={f.save} saving={f.saving} error={f.error} dirty={f.isDirty} onReset={f.reset}>
      <div className="formgrid">
        <Field label="Pie del remito" className="full">
          <textarea rows={2} value={text(v.remitoFooter)} onChange={(e) => f.set('remitoFooter', e.target.value)} />
        </Field>
        <Field label="Pie de la factura" className="full">
          <textarea rows={2} value={text(v.invoiceFooter)} onChange={(e) => f.set('invoiceFooter', e.target.value)} />
        </Field>
        <Field label="Pie del presupuesto" className="full">
          <textarea rows={2} value={text(v.quoteFooter)} onChange={(e) => f.set('quoteFooter', e.target.value)} />
        </Field>
        {v.remitoCopies.map((c, i) => (
          <Field key={i} label={`Copia ${i + 1} del remito`}>
            <input type="text" value={c} onChange={(e) => f.set('remitoCopies', v.remitoCopies.map((x, j) => (j === i ? e.target.value : x)))} />
          </Field>
        ))}
        <label className="check full">
          <input type="checkbox" checked={v.showCcBox} onChange={(e) => f.set('showCcBox', e.target.checked)} />
          Mostrar el recuadro de cuenta corriente (saldo anterior, compra y saldo total)
        </label>
      </div>
    </SettingsCard>
  );
}

function QuotesCard({ s }: { s: Settings }) {
  // Solo la vigencia: el pie del presupuesto está en Textos de los comprobantes (documents.quoteFooter).
  const f = useSectionForm('quotes', { defaultValidityDays: s.quotes.defaultValidityDays });
  return (
    <SettingsCard title="Presupuestos" historyOf="quotes" onSubmit={f.save} saving={f.saving} error={f.error} dirty={f.isDirty} onReset={f.reset}>
      <Field label="Vigencia por defecto (días)">
        <input
          type="number"
          inputMode="numeric"
          min={1}
          max={365}
          value={f.value!.defaultValidityDays}
          onChange={(e) => f.set('defaultValidityDays', Number(e.target.value))}
          style={{ maxWidth: 140 }}
        />
      </Field>
    </SettingsCard>
  );
}

function RemitoCard({ s }: { s: Settings }) {
  const f = useSectionForm('remito', s.remito);
  const v = f.value!;
  const tc = (k: string) => s.toConfirm.includes(`remito.${k}`);
  return (
    <SettingsCard title="Remitos" locked historyOf="remito" onSubmit={f.save} saving={f.saving} error={f.error} dirty={f.isDirty} onReset={f.reset}>
      <div className="formgrid">
        <Field label={<>Punto de venta <ToConfirm show={tc('pointOfSale')} /></>}>
          <input type="number" inputMode="numeric" min={1} value={v.pointOfSale} onChange={(e) => f.set('pointOfSale', Number(e.target.value))} />
        </Field>
        <Field label={<>Numeración <ToConfirm show={tc('mode')} /></>} hint="Pendiente de confirmar con el contador (interna, CAI de imprenta o remito electrónico).">
          <select value={v.mode} onChange={(e) => f.set('mode', e.target.value as 'interno' | 'cai')}>
            <option value="interno">Interna</option>
            <option value="cai">Con CAI</option>
          </select>
        </Field>
        {v.mode === 'cai' && (
          <>
            <Field label="Número de CAI (14 dígitos)">
              <input type="text" inputMode="numeric" maxLength={14} value={text(v.cai)} onChange={(e) => f.set('cai', e.target.value)} />
            </Field>
            <Field label="Vencimiento del CAI">
              <input type="date" value={text(v.caiExpiry)} onChange={(e) => f.set('caiExpiry', e.target.value)} />
            </Field>
          </>
        )}
      </div>
    </SettingsCard>
  );
}

const COUNTER_LABELS: Record<keyof Settings['counters'], string> = {
  remito: 'Próximo remito',
  quote: 'Próximo presupuesto',
  return: 'Próxima devolución',
  po: 'Próximo pedido a distribuidor',
};

function CountersCard({ s }: { s: Settings }) {
  const qc = useQueryClient();
  const toast = useToast();
  const [values, setValues] = useState<Record<string, string>>({});
  const [error, setError] = useState<string | null>(null);
  const advance = async (key: keyof Settings['counters']) => {
    setError(null);
    try {
      await api(`/settings/counters/${key}/advance`, { method: 'POST', body: { next: Number(values[key]) } });
      setValues((v) => ({ ...v, [key]: '' }));
      await qc.invalidateQueries({ queryKey: ['settings'] });
      toast('Numeración actualizada.');
    } catch (err) {
      setError(errorText(err));
    }
  };
  return (
    <SettingsCard title="Numeración" locked error={error} hideSave>
      <p className="sub">Para continuar la numeración que ya usan. Solo se puede avanzar, nunca retroceder.</p>
      <div className="tablewrap">
        <table className="rt">
          <thead>
            <tr>
              <th>Comprobante</th>
              <th className="r">Próximo número</th>
              <th>Avanzar a</th>
              <th />
            </tr>
          </thead>
          <tbody>
            {(Object.keys(COUNTER_LABELS) as (keyof Settings['counters'])[]).map((k) => (
              <tr key={k}>
                <td data-label="Comprobante">{COUNTER_LABELS[k]}</td>
                <td data-label="Próximo" className="r mono num">
                  {s.counters[k]}
                </td>
                <td data-label="Avanzar a">
                  <input
                    type="number"
                    inputMode="numeric"
                    min={s.counters[k] + 1}
                    aria-label={`Avanzar ${COUNTER_LABELS[k]} a`}
                    value={values[k] ?? ''}
                    onChange={(e) => setValues((v) => ({ ...v, [k]: e.target.value }))}
                    style={{ maxWidth: 140 }}
                  />
                </td>
                <td className="r">
                  <button type="button" className="btn sm" disabled={!values[k] || Number(values[k]) <= s.counters[k]} onClick={() => void advance(k)} data-write>
                    Avanzar
                  </button>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </SettingsCard>
  );
}

/** 7.11.1 "Vista previa": remito y presupuesto de prueba en PDF con la configuración guardada. La factura se suma con ARCA (Etapa 6). */
function PreviewCard() {
  const toast = useToast();
  const [busy, setBusy] = useState(false);
  const go = async (kind: 'remito' | 'presupuesto') => {
    setBusy(true);
    try {
      await downloadPdf('/settings/documents/preview', { kind });
    } catch (e) {
      toast(errorText(e), true);
    } finally {
      setBusy(false);
    }
  };
  return (
    <SettingsCard title="Vista previa de comprobantes" hideSave>
      <p className="sub" style={{ marginTop: 0 }}>
        Genera un comprobante de prueba con los datos, el logo y los textos guardados.
      </p>
      <div className="row" style={{ gap: 8 }}>
        <button type="button" className="btn" onClick={() => go('remito')} disabled={busy}>
          Remito de prueba (PDF)
        </button>
        <button type="button" className="btn" onClick={() => go('presupuesto')} disabled={busy}>
          Presupuesto de prueba (PDF)
        </button>
      </div>
    </SettingsCard>
  );
}
