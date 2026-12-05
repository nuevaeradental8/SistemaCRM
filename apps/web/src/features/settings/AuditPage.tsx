import { useQuery } from '@tanstack/react-query';
import { useState } from 'react';
import { SectionHeader } from '../../app/Layout';
import { SETTINGS_TABS } from '../../app/nav';
import { Empty, Field } from '../../components/ui';
import { api } from '../../lib/api';
import { fmtDateTime } from '../../lib/format';
import type { AuditEntry } from '../../lib/types';
import { diff, useUsers } from './common';

const ACTIONS: Record<string, string> = {
  'auth.login': 'Entró',
  'auth.login_failed': 'Intento de ingreso fallido',
  'auth.logout': 'Salió',
  'auth.logout_all': 'Cerró todas sus sesiones',
  'auth.account_locked': 'Cuenta bloqueada por intentos',
  'auth.refresh_reuse': 'Reuso de sesión (posible robo)',
  'auth.password_change': 'Cambió su contraseña',
  'auth.password_reset_requested': 'Pidió restablecer contraseña',
  'auth.password_reset': 'Restableció su contraseña',
  'auth.pin_change': 'Cambió su PIN',
  'auth.pin_switch': 'Cambio de usuario con PIN',
  'auth.pin_failed': 'PIN incorrecto',
  'auth.reauth_failed': 'Reconfirmación fallida',
  'auth.session_revoke': 'Cerró una sesión',
  'user.invite': 'Invitó a un usuario',
  'user.invite_accept': 'Aceptó la invitación',
  'user.invite_cancel': 'Canceló una invitación',
  'user.update': 'Cambió un usuario',
  'user.unlock': 'Desbloqueó un usuario',
  'user.revoke_sessions': 'Cerró las sesiones de un usuario',
  'settings.update': 'Cambió la configuración',
  'counter.advance': 'Avanzó una numeración',
  'device.register': 'Registró un puesto',
  'device.rename': 'Renombró un puesto',
  'device.remove': 'Dio de baja un puesto',
};

/** Visor de auditoría (16.9): filtros por usuario, acción y fecha. */
export function AuditPage() {
  const users = useUsers();
  const [f, setF] = useState({ userId: '', action: '', from: '', to: '' });
  const params = new URLSearchParams(
    Object.entries({
      userId: f.userId,
      action: f.action,
      from: f.from && new Date(`${f.from}T00:00:00-03:00`).toISOString(),
      to: f.to && new Date(`${f.to}T23:59:59-03:00`).toISOString(),
    }).filter(([, v]) => v),
  );
  const list = useQuery({ queryKey: ['audit', params.toString()], queryFn: () => api<AuditEntry[]>(`/audit-log?${params}`) });
  const name = (id: string | null) => (id ? (users.data?.find((u) => u.id === id)?.name ?? 'Usuario') : 'Sistema');
  return (
    <>
      <SectionHeader title="Configuración" sub="Quién hizo qué y cuándo. Solo lectura." tabs={SETTINGS_TABS} />
      <div className="panel">
        <div className="panel-b formgrid" style={{ gridTemplateColumns: 'repeat(auto-fit, minmax(160px, 1fr))' }}>
          <Field label="Usuario">
            <select value={f.userId} onChange={(e) => setF({ ...f, userId: e.target.value })}>
              <option value="">Todos</option>
              {users.data?.map((u) => (
                <option key={u.id} value={u.id}>
                  {u.name}
                </option>
              ))}
            </select>
          </Field>
          <Field label="Acción">
            <select value={f.action} onChange={(e) => setF({ ...f, action: e.target.value })}>
              <option value="">Todas</option>
              {Object.entries(ACTIONS).map(([k, l]) => (
                <option key={k} value={k}>
                  {l}
                </option>
              ))}
            </select>
          </Field>
          <Field label="Desde">
            <input type="date" value={f.from} onChange={(e) => setF({ ...f, from: e.target.value })} />
          </Field>
          <Field label="Hasta">
            <input type="date" value={f.to} onChange={(e) => setF({ ...f, to: e.target.value })} />
          </Field>
        </div>
        {list.data?.length === 0 ? (
          <Empty title="No hay movimientos con esos filtros" />
        ) : (
          <div className="tablewrap">
            <table className="rt">
              <thead>
                <tr>
                  <th>Fecha</th>
                  <th>Usuario</th>
                  <th>Acción</th>
                  <th>Detalle</th>
                </tr>
              </thead>
              <tbody>
                {list.data?.map((e) => (
                  <tr key={e._id}>
                    <td data-label="Fecha" className="mono">
                      {fmtDateTime(e.at)}
                    </td>
                    <td data-label="Usuario">{name(e.userId)}</td>
                    <td data-label="Acción">{ACTIONS[e.action] ?? e.action}</td>
                    <td data-label="Detalle">
                      {e.entity === 'settings' && <span className="pill p-mute">{e.entityId}</span>}{' '}
                      {e.before !== undefined || e.after !== undefined
                        ? diff(e.before, e.after)
                            .slice(0, 3)
                            .map((d) => `${d.key ? `${d.key}: ` : ''}${d.from} → ${d.to}`)
                            .join(' · ')
                        : ''}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </div>
    </>
  );
}
