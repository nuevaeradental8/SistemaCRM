import { WEEKDAYS } from '@ned/shared';
import { SectionHeader } from '../../app/Layout';
import { SETTINGS_TABS } from '../../app/nav';
import { Field } from '../../components/ui';
import { useDrivers } from '../orders/api';
import { SettingsNotice } from './BusinessPage';
import { SettingsCard, ToConfirm, useSectionForm, useSettings, type Settings } from './common';

/** 7.11 Configuración → Reparto: franjas, días, cupo, tolerancia y repartidor por defecto. */
export function DeliveryPage() {
  const { data } = useSettings();
  return (
    <>
      <SectionHeader title="Configuración" tabs={SETTINGS_TABS} />
      <SettingsNotice />
      {data && <DeliveryCard s={data} />}
    </>
  );
}

function DeliveryCard({ s }: { s: Settings }) {
  const f = useSectionForm('delivery', s.delivery);
  const drivers = useDrivers().data ?? [];
  const v = f.value!;
  const tc = (k: string) => s.toConfirm.includes(`delivery.${k}`);
  const setSlot = (i: number, patch: Partial<(typeof v.slots)[number]>) => f.set('slots', v.slots.map((x, k) => (k === i ? { ...x, ...patch } : x)));
  return (
    <SettingsCard title="Reparto" historyOf="delivery" onSubmit={f.save} saving={f.saving} error={f.error} dirty={f.isDirty} onReset={f.reset}>
      <div className="stack" style={{ gap: 14 }}>
        <div>
          <b>
            Franjas horarias <ToConfirm show={tc('slots')} />
          </b>
          <div className="stack" style={{ gap: 8, marginTop: 8 }}>
            {v.slots.map((sl, i) => (
              <div key={i} className="row" style={{ gap: 8, alignItems: 'flex-end' }}>
                <Field label="Nombre" className="grow">
                  <input type="text" value={sl.label} onChange={(e) => setSlot(i, { label: e.target.value })} maxLength={30} required />
                </Field>
                <Field label="Desde">
                  <input type="time" value={sl.from} onChange={(e) => setSlot(i, { from: e.target.value })} required />
                </Field>
                <Field label="Hasta">
                  <input type="time" value={sl.to} onChange={(e) => setSlot(i, { to: e.target.value })} required />
                </Field>
                <button type="button" className="btn sm" aria-label={`Quitar franja ${sl.label}`} onClick={() => f.set('slots', v.slots.filter((_, k) => k !== i))} disabled={v.slots.length <= 1}>
                  Quitar
                </button>
              </div>
            ))}
            <button type="button" className="btn sm" style={{ alignSelf: 'flex-start' }} onClick={() => f.set('slots', [...v.slots, { label: 'Nueva', from: '09:00', to: '12:00' }])} disabled={v.slots.length >= 10}>
              + Agregar franja
            </button>
          </div>
        </div>
        <div>
          <b>
            Días de reparto <ToConfirm show={tc('weekdays')} />
          </b>
          <div className="row" style={{ marginTop: 6 }}>
            {WEEKDAYS.map(([k, label]) => (
              <label key={k} className="check">
                <input type="checkbox" checked={v.weekdays.includes(k)} onChange={(e) => f.set('weekdays', e.target.checked ? WEEKDAYS.map(([d]) => d).filter((d) => d === k || v.weekdays.includes(d)) : v.weekdays.filter((d) => d !== k))} />
                {label}
              </label>
            ))}
          </div>
        </div>
        <div className="formgrid">
          <Field label="Cupo por tanda (pedidos)">
            <input type="number" inputMode="numeric" min={1} max={200} value={v.defaultCapacity} onChange={(e) => f.set('defaultCapacity', Number(e.target.value))} />
          </Field>
          <Field label={<>Tolerancia para "en franja" (minutos) <ToConfirm show={tc('lateToleranceMin')} /></>} hint="Una entrega hasta estos minutos después del fin de la franja cuenta como en franja.">
            <input type="number" inputMode="numeric" min={0} max={240} value={v.lateToleranceMin} onChange={(e) => f.set('lateToleranceMin', Number(e.target.value))} />
          </Field>
          <Field label="Repartidor por defecto" hint="Usuarios que pueden registrar entregas (rol reparto o depósito).">
            <select value={v.defaultDriverUserId ?? ''} onChange={(e) => f.set('defaultDriverUserId', e.target.value || null)}>
              <option value="">Sin repartidor por defecto</option>
              {drivers.map((d) => (
                <option key={d.id} value={d.id}>
                  {d.name}
                </option>
              ))}
            </select>
          </Field>
        </div>
      </div>
    </SettingsCard>
  );
}
