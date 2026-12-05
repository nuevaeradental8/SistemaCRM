import { HUMAN_ROLES, NOTIFICATION_EVENTS, ROLE_LABELS } from '@ned/shared';
import { useState } from 'react';
import { SectionHeader } from '../../app/Layout';
import { SETTINGS_TABS } from '../../app/nav';
import { errorText, useToast } from '../../components/ui';
import { api } from '../../lib/api';
import { SettingsNotice } from './BusinessPage';
import { SettingsCard, useSectionForm, useSettings, type Settings } from './common';

export function NotificationsPage() {
  const { data } = useSettings();
  return (
    <>
      <SectionHeader title="Configuración" sub="Quién recibe cada aviso, en la app y por email." tabs={SETTINGS_TABS} />
      <SettingsNotice />
      {data && (
        <div className="stack">
          <RulesCard s={data} />
          <EmailCard />
        </div>
      )}
    </>
  );
}

type Rule = Settings['notifications']['rules'][number];

function RulesCard({ s }: { s: Settings }) {
  const f = useSectionForm('notifications', s.notifications);
  const rules = f.value!.rules;
  const rule = (event: string): Rule => rules.find((r) => r.event === event) ?? { event, inApp: [], email: [] };
  const toggle = (event: string, channel: 'inApp' | 'email', role: string) => {
    const r = rule(event);
    const list = r[channel].includes(role) ? r[channel].filter((x) => x !== role) : [...r[channel], role];
    const next = { ...r, [channel]: list };
    f.set('rules', [...rules.filter((x) => x.event !== event), next].sort((a, b) => eventOrder(a.event) - eventOrder(b.event)));
  };
  return (
    <SettingsCard title="Avisos por evento" historyOf="notifications" onSubmit={f.save} saving={f.saving} error={f.error} dirty={f.isDirty} onReset={f.reset}>
      <div className="tablewrap">
        <table className="rt">
          <thead>
            <tr>
              <th>Evento</th>
              <th>En la app</th>
              <th>Por email</th>
            </tr>
          </thead>
          <tbody>
            {NOTIFICATION_EVENTS.map(([event, label]) => (
              <tr key={event}>
                <td data-label="Evento" className="full">
                  {label}
                </td>
                {(['inApp', 'email'] as const).map((ch) => (
                  <td key={ch} data-label={ch === 'inApp' ? 'En la app' : 'Por email'}>
                    <div className="row" style={{ gap: 4, justifyContent: 'flex-end' }}>
                      {HUMAN_ROLES.map((role) => (
                        <label key={role} className="check" style={{ marginRight: 8 }}>
                          <input type="checkbox" checked={rule(event)[ch].includes(role)} onChange={() => toggle(event, ch, role)} />
                          {ROLE_LABELS[role]}
                        </label>
                      ))}
                    </div>
                  </td>
                ))}
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </SettingsCard>
  );
}

const eventOrder = (e: string) => NOTIFICATION_EVENTS.findIndex(([k]) => k === e);

function EmailCard() {
  const toast = useToast();
  const [error, setError] = useState<string | null>(null);
  const test = async () => {
    setError(null);
    try {
      await api('/settings/email/test', { method: 'POST' });
      toast('Te mandamos un email de prueba. Revisá tu casilla.');
    } catch (e) {
      setError(errorText(e));
    }
  };
  return (
    <SettingsCard title="Email" error={error} hideSave>
      <p className="sub">Los emails salen por el proveedor configurado en el servidor (SMTP). Probalo con un envío a tu propio email.</p>
      <div>
        <button type="button" className="btn" onClick={() => void test()} data-write>
          Enviar email de prueba
        </button>
      </div>
    </SettingsCard>
  );
}
