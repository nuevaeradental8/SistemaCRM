import { formatARS, parseARS, VAT_RATES } from '@ned/shared';
import { useState } from 'react';
import { SectionHeader } from '../../app/Layout';
import { SETTINGS_TABS } from '../../app/nav';
import { Field } from '../../components/ui';
import { vatLabel } from '../inventory/api';
import { SettingsNotice } from './BusinessPage';
import { SettingsCard, ToConfirm, useSectionForm, useSettings, type Settings } from './common';

/** 7.11 Configuración → Ventas y cobros. El Círculo (cuotas y recargos) se suma en la Etapa 6. */
export function SalesPage() {
  const { data } = useSettings();
  return (
    <>
      <SectionHeader title="Configuración" tabs={SETTINGS_TABS} />
      <SettingsNotice />
      {data && (
        <div className="stack">
          <CreditCard s={data} />
          <PaymentMethodsCard s={data} />
          <SalesCard s={data} />
          <PosCard s={data} />
        </div>
      )}
    </>
  );
}

function CreditCard({ s }: { s: Settings }) {
  const f = useSectionForm('credit', s.credit);
  const v = f.value!;
  const [limit, setLimit] = useState(String(v.defaultLimitCents / 100));
  const limitCents = limit.trim() === '' ? 0 : parseARS(limit);
  return (
    <SettingsCard title="Cuenta corriente" historyOf="credit" onSubmit={f.save} saving={f.saving} error={f.error} dirty={f.isDirty} onReset={f.reset}>
      <div className="formgrid">
        <Field label={<>Plazo por defecto (días) <ToConfirm show={s.toConfirm.includes('credit.defaultTermDays')} /></>} hint="Después de este plazo, la deuda impaga figura como vencida.">
          <input type="number" inputMode="numeric" min={0} max={365} value={v.defaultTermDays} onChange={(e) => f.set('defaultTermDays', Number(e.target.value))} />
        </Field>
        <Field label="Días de gracia antes de marcar vencido">
          <input type="number" inputMode="numeric" min={0} max={90} value={v.overdueGraceDays} onChange={(e) => f.set('overdueGraceDays', Number(e.target.value))} />
        </Field>
        <Field label="Tope por defecto para clientes nuevos (ARS)" hint={limitCents !== null ? `${formatARS(limitCents)}${limitCents === 0 ? ' · sin cuenta corriente hasta que se autorice un tope' : ''}` : undefined} error={limitCents === null ? 'Monto inválido' : null}>
          <input
            type="text"
            inputMode="decimal"
            value={limit}
            onChange={(e) => {
              setLimit(e.target.value);
              const c = e.target.value.trim() === '' ? 0 : parseARS(e.target.value);
              if (c !== null && c >= 0) f.set('defaultLimitCents', c);
            }}
          />
        </Field>
        <Field label="Al superar el tope">
          <select value={v.overLimitPolicy} onChange={(e) => f.set('overLimitPolicy', e.target.value as 'autorizar' | 'bloquear')}>
            <option value="autorizar">Pedir autorización</option>
            <option value="bloquear">Bloquear siempre</option>
          </select>
        </Field>
      </div>
    </SettingsCard>
  );
}

function PaymentMethodsCard({ s }: { s: Settings }) {
  const f = useSectionForm('sales', s.sales);
  const v = f.value!;
  const update = (i: number, patch: Partial<Settings['sales']['paymentMethods'][number]>) => f.set('paymentMethods', v.paymentMethods.map((m, k) => (k === i ? { ...m, ...patch } : m)));
  const toggle = (i: number, ch: 'mostrador' | 'pedido', on: boolean) => {
    const cur = v.paymentMethods[i]!.channels;
    update(i, { channels: on ? [...cur, ch] : cur.filter((c) => c !== ch) });
  };
  return (
    <SettingsCard title="Medios de pago" historyOf="sales" onSubmit={f.save} saving={f.saving} error={f.error} dirty={f.isDirty} onReset={f.reset}>
      <div className="tablewrap">
        <table className="rt">
          <thead>
            <tr>
              <th>Nombre</th>
              <th>Activo</th>
              <th>Mostrador</th>
              <th>Pedidos</th>
            </tr>
          </thead>
          <tbody>
            {v.paymentMethods.map((m, i) => (
              <tr key={m.key}>
                <td data-label="Nombre">
                  <input type="text" aria-label={`Nombre de ${m.key}`} value={m.label} onChange={(e) => update(i, { label: e.target.value })} />
                </td>
                <td data-label="Activo">
                  <input type="checkbox" aria-label={`${m.label} activo`} checked={m.active} onChange={(e) => update(i, { active: e.target.checked })} />
                </td>
                <td data-label="Mostrador">
                  <input type="checkbox" aria-label={`${m.label} en mostrador`} checked={m.channels.includes('mostrador')} onChange={(e) => toggle(i, 'mostrador', e.target.checked)} />
                </td>
                <td data-label="Pedidos">
                  <input type="checkbox" aria-label={`${m.label} en pedidos`} checked={m.channels.includes('pedido')} onChange={(e) => toggle(i, 'pedido', e.target.checked)} />
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      <div className="formgrid">
        <Field label="Alícuota de IVA por defecto">
          <select value={v.defaultVatRate} onChange={(e) => f.set('defaultVatRate', Number(e.target.value))}>
            {VAT_RATES.map((r) => (
              <option key={r} value={r}>
                {vatLabel(r)}
              </option>
            ))}
          </select>
        </Field>
        <Field label="Redondeo de precios">
          <select value={v.priceRounding} onChange={(e) => f.set('priceRounding', Number(e.target.value))}>
            {[1, 10, 100, 500].map((r) => (
              <option key={r} value={r}>
                A ${r}
              </option>
            ))}
          </select>
        </Field>
        <label className="check full">
          <input type="checkbox" checked={v.allowBelowCost} onChange={(e) => f.set('allowBelowCost', e.target.checked)} />
          Permitir vender por debajo del costo
        </label>
      </div>
      <p className="sub" style={{ margin: 0 }}>
        Se usan desde la Etapa 4 (pedidos) y la 5 (mostrador).
      </p>
    </SettingsCard>
  );
}

function SalesCard({ s }: { s: Settings }) {
  const f = useSectionForm('limits', s.limits);
  const v = f.value!;
  return (
    <SettingsCard title="Descuentos" historyOf="limits" onSubmit={f.save} saving={f.saving} error={f.error} dirty={f.isDirty} onReset={f.reset}>
      <Field label={<>Descuento máximo sin autorización (%) <ToConfirm show={s.toConfirm.includes('limits.maxDiscountPct')} /></>} hint="Ventas puede descontar hasta este porcentaje en un renglón (Etapa 4).">
        <input type="number" inputMode="decimal" min={0} max={100} step={0.5} value={v.maxDiscountPct} onChange={(e) => f.set('maxDiscountPct', Number(e.target.value))} />
      </Field>
    </SettingsCard>
  );
}

/** Mostrador (5.7): monto desde el cual se identifica al consumidor final. Se guarda en la sección ARCA (🔒). */
function PosCard({ s }: { s: Settings }) {
  const f = useSectionForm('arca', s.arca);
  const v = f.value!;
  const [text, setText] = useState(v.cfIdentificationThresholdCents === null ? '' : String(v.cfIdentificationThresholdCents / 100));
  const cents = text.trim() === '' ? null : parseARS(text);
  return (
    <SettingsCard title="Mostrador" locked historyOf="arca" onSubmit={f.save} saving={f.saving} error={f.error} dirty={f.isDirty} onReset={f.reset}>
      <Field
        label={<>Identificar al consumidor final desde (ARS) <ToConfirm show={s.toConfirm.includes('arca.cfIdentificationThresholdCents')} /></>}
        hint={text.trim() === '' ? 'Sin definir: no se piden nombre ni DNI. Confirmá el monto vigente de ARCA con el contador.' : cents !== null ? `Las ventas a consumidor final de más de ${formatARS(cents)} piden nombre y DNI.` : undefined}
        error={text.trim() !== '' && cents === null ? 'Monto inválido' : null}
      >
        <input
          type="text"
          inputMode="decimal"
          value={text}
          onChange={(e) => {
            setText(e.target.value);
            const c = e.target.value.trim() === '' ? null : parseARS(e.target.value);
            if (c === null ? e.target.value.trim() === '' : c >= 0) f.set('cfIdentificationThresholdCents', c);
          }}
        />
      </Field>
    </SettingsCard>
  );
}
