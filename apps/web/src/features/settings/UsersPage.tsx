import { HUMAN_ROLES, PERMISSIONS, ROLE_LABELS, ROLE_PERMISSIONS, type Role } from '@ned/shared';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useCallback, useMemo, useState, type FormEvent } from 'react';
import { useAuth } from '../../app/auth';
import { SectionHeader, useFab } from '../../app/Layout';
import { SETTINGS_TABS } from '../../app/nav';
import { errorText, Field, Modal, useToast } from '../../components/ui';
import { api } from '../../lib/api';
import { fmtDateTime } from '../../lib/format';
import type { UserRow } from '../../lib/types';
import { SettingsNotice } from './BusinessPage';
import { SettingsCard, useSectionForm, useSettings, useUsers, type Settings } from './common';

type HumanRole = (typeof HUMAN_ROLES)[number];

export function UsersPage() {
  const users = useUsers();
  const settings = useSettings();
  const [invite, setInvite] = useState(false);
  const [editing, setEditing] = useState<UserRow | null>(null);
  const openInvite = useCallback(() => setInvite(true), []);
  useFab(useMemo(() => ({ label: 'Invitar usuario', onClick: openInvite }), [openInvite]));
  return (
    <>
      <SectionHeader
        title="Configuración"
        sub="Solo administración. Lo marcado con 🔒 pide reconfirmar la contraseña."
        tabs={SETTINGS_TABS}
        actions={
          <button className="btn pri desk" onClick={openInvite} data-write>
            Invitar usuario
          </button>
        }
      />
      <SettingsNotice />
      <div className="stack">
        <section className="panel">
          <div className="panel-h">
            <h2>Usuarios</h2>
          </div>
          <div className="tablewrap">
            <table className="rt">
              <thead>
                <tr>
                  <th>Nombre</th>
                  <th>Rol</th>
                  <th>Estado</th>
                  <th>Último ingreso</th>
                  <th />
                </tr>
              </thead>
              <tbody>
                {users.data?.map((u) => (
                  <tr key={u.id}>
                    <td data-label="Nombre">
                      {u.name}
                      <div className="muted" style={{ fontWeight: 400 }}>
                        {u.email}
                      </div>
                    </td>
                    <td data-label="Rol">
                      <span className="pill p-acc">{ROLE_LABELS[u.role]}</span>
                      {u.permissions.length > 0 && <span className="pill p-mute">+ permisos</span>}
                    </td>
                    <td data-label="Estado">
                      {!u.active ? <span className="pill p-mute">Desactivado</span> : u.locked ? <span className="pill p-bad">Bloqueado</span> : <span className="pill p-ok">Activo</span>}
                    </td>
                    <td data-label="Último ingreso">{fmtDateTime(u.lastLoginAt)}</td>
                    <td className="r">
                      <button className="btn sm" onClick={() => setEditing(u)}>
                        Editar
                      </button>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </section>
        <InvitationsCard />
        <DevicesCard />
        {settings.data && <SecurityCard s={settings.data} />}
      </div>
      {invite && <InviteModal onClose={() => setInvite(false)} />}
      {editing && <EditUserModal user={editing} onClose={() => setEditing(null)} />}
    </>
  );
}

function InviteModal({ onClose }: { onClose: () => void }) {
  const qc = useQueryClient();
  const toast = useToast();
  const [form, setForm] = useState({ name: '', email: '', role: 'ventas' as HumanRole });
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const submit = async (e: FormEvent) => {
    e.preventDefault();
    setBusy(true);
    setError(null);
    try {
      await api('/users/invitations', { method: 'POST', body: { ...form, email: form.email.trim() } });
      await qc.invalidateQueries({ queryKey: ['invitations'] });
      toast(`Le mandamos la invitación a ${form.email}. Vence en 48 horas.`);
      onClose();
    } catch (err) {
      setError(errorText(err));
      setBusy(false);
    }
  };
  return (
    <Modal
      title="Invitar usuario"
      onClose={onClose}
      footer={
        <>
          <button className="btn" type="button" onClick={onClose}>
            Cancelar
          </button>
          <button className="btn pri" form="invite" disabled={busy || !form.name || !form.email} data-write>
            Mandar invitación
          </button>
        </>
      }
    >
      <form id="invite" className="stack" onSubmit={submit}>
        <p className="sub">Le llega un enlace por email para que elija su contraseña. Sirve una sola vez y vence en 48 horas.</p>
        <Field label="Nombre">
          <input type="text" value={form.name} onChange={(e) => setForm({ ...form, name: e.target.value })} />
        </Field>
        <Field label="Email">
          <input type="email" inputMode="email" value={form.email} onChange={(e) => setForm({ ...form, email: e.target.value })} />
        </Field>
        <Field label="Rol">
          <select value={form.role} onChange={(e) => setForm({ ...form, role: e.target.value as HumanRole })}>
            {HUMAN_ROLES.map((r) => (
              <option key={r} value={r}>
                {ROLE_LABELS[r]}
              </option>
            ))}
          </select>
        </Field>
        {error && (
          <div className="banner bad" role="alert">
            {error}
          </div>
        )}
      </form>
    </Modal>
  );
}

const PERM_LABELS: Record<string, string> = {
  'users.manage': 'Usuarios', 'settings.manage': 'Configuración', 'audit.view': 'Ver auditoría', 'exports.run': 'Exportar datos',
  'backups.run': 'Hacer copias', 'backups.download': 'Descargar copias', 'prices.edit': 'Editar precios', 'prices.bulkUpdate': 'Cambio masivo de precios',
  'catalog.import': 'Importar catálogo', 'products.edit': 'Editar productos', 'stock.adjust': 'Ajustar stock', 'orders.create': 'Cargar pedidos',
  'orders.edit': 'Editar pedidos', 'quotes.manage': 'Presupuestos', 'orders.confirm': 'Confirmar pedidos', 'orders.dispatch': 'Pasar a tanda',
  'orders.deliver': 'Entregar', 'pos.sell': 'Vender en mostrador', 'lines.priceOverride': 'Cambiar precio o descuento en renglones',
  'credit.override': 'Autorizar sobre el tope', 'invoices.issue': 'Facturar', 'payments.register': 'Registrar cobros', 'account.adjust': 'Ajustes de cuenta corriente',
  'returns.create': 'Devoluciones', 'imports.run': 'Importación inicial', 'documents.void': 'Anular comprobantes', 'purchasing.manage': 'Compras y reposición',
  'goodsReceipts.create': 'Ingreso de mercadería', 'whatsapp.reply': 'Responder WhatsApp', 'whatsapp.takeover': 'Tomar conversaciones',
  'settings.agent': 'Agente e integraciones', 'reports.view': 'Caja, cobranzas y consumo',
};

/** Rol + permisos extra (+) o quitados (−) respecto del rol (5.1, 16.3). */
function EditUserModal({ user, onClose }: { user: UserRow; onClose: () => void }) {
  const qc = useQueryClient();
  const toast = useToast();
  const { me } = useAuth();
  const [role, setRole] = useState<HumanRole>(user.role as HumanRole);
  const [overrides, setOverrides] = useState<string[]>(user.permissions);
  const [active, setActive] = useState(user.active);
  const [error, setError] = useState<string | null>(null);
  const base = ROLE_PERMISSIONS[role as Role];
  const has = (p: string) => (base.includes(p as never) ? !overrides.includes(`-${p}`) : overrides.includes(p));
  const toggle = (p: string) => {
    const without = overrides.filter((o) => o !== p && o !== `-${p}`);
    const want = !has(p);
    const inRole = base.includes(p as never);
    setOverrides(want === inRole ? without : [...without, want ? p : `-${p}`]);
  };
  const self = me?.id === user.id;

  const save = useMutation({
    mutationFn: () => api(`/users/${user.id}`, { method: 'PATCH', body: { role, permissions: overrides, active } }),
    onSuccess: async () => {
      await qc.invalidateQueries({ queryKey: ['users'] });
      toast('Usuario actualizado. El cambio rige desde su próxima acción.');
      onClose();
    },
    onError: (e) => setError(errorText(e)),
  });
  const action = (path: string, msg: string) => async () => {
    try {
      await api(`/users/${user.id}/${path}`, { method: 'POST' });
      await qc.invalidateQueries({ queryKey: ['users'] });
      toast(msg);
    } catch (e) {
      setError(errorText(e));
    }
  };

  return (
    <Modal
      title={user.name}
      onClose={onClose}
      wide
      footer={
        <>
          <button className="btn" onClick={onClose}>
            Cancelar
          </button>
          <button className="btn pri" onClick={() => save.mutate()} disabled={save.isPending} data-write>
            Guardar 🔒
          </button>
        </>
      }
    >
      <div className="formgrid">
        <Field label="Rol">
          <select
            value={role}
            disabled={self}
            onChange={(e) => {
              setRole(e.target.value as HumanRole);
              setOverrides([]);
            }}
          >
            {HUMAN_ROLES.map((r) => (
              <option key={r} value={r}>
                {ROLE_LABELS[r]}
              </option>
            ))}
          </select>
        </Field>
        <label className="check" style={{ alignSelf: 'end' }}>
          <input type="checkbox" checked={active} disabled={self} onChange={(e) => setActive(e.target.checked)} />
          Activo (desactivarlo cierra sus sesiones al instante)
        </label>
      </div>
      <div>
        <div className="h3s">Permisos</div>
        <p className="sub">Los del rol vienen marcados. Podés sumar o quitar permisos solo para esta persona.</p>
        <div className="formgrid" style={{ gap: 2 }}>
          {PERMISSIONS.map((p) => {
            const changed = has(p) !== base.includes(p);
            return (
              <label key={p} className="check">
                <input type="checkbox" checked={has(p)} onChange={() => toggle(p)} disabled={role === 'admin'} />
                {PERM_LABELS[p] ?? p} {changed && <span className="pill p-warn">{has(p) ? 'extra' : 'quitado'}</span>}
              </label>
            );
          })}
        </div>
      </div>
      <div className="row">
        {user.locked && (
          <button className="btn" onClick={action('unlock', 'Cuenta desbloqueada.')} data-write>
            Desbloquear
          </button>
        )}
        <button className="btn danger" onClick={action('revoke-sessions', 'Se cerraron todas sus sesiones.')} data-write>
          Cerrar todas sus sesiones
        </button>
      </div>
      {error && (
        <div className="banner bad" role="alert">
          {error}
        </div>
      )}
    </Modal>
  );
}

interface Invitation {
  _id: string;
  name: string;
  email: string;
  role: Role;
  expiresAt: string;
}

function InvitationsCard() {
  const qc = useQueryClient();
  const list = useQuery({ queryKey: ['invitations'], queryFn: () => api<Invitation[]>('/users/invitations') });
  const cancel = useMutation({
    mutationFn: (id: string) => api(`/users/invitations/${id}`, { method: 'DELETE' }),
    onSuccess: () => qc.invalidateQueries({ queryKey: ['invitations'] }),
  });
  if (!list.data?.length) return null;
  return (
    <section className="panel">
      <div className="panel-h">
        <h2>Invitaciones pendientes</h2>
      </div>
      <div className="tablewrap">
        <table className="rt">
          <tbody>
            {list.data.map((i) => (
              <tr key={i._id}>
                <td data-label="Nombre">{i.name}</td>
                <td data-label="Email">{i.email}</td>
                <td data-label="Rol">{ROLE_LABELS[i.role]}</td>
                <td data-label="Vence">{fmtDateTime(i.expiresAt)}</td>
                <td className="r">
                  <button className="btn sm" onClick={() => cancel.mutate(i._id)} data-write>
                    Cancelar
                  </button>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </section>
  );
}

interface DeviceRow {
  id: string;
  name: string;
  registeredAt: string;
  current: boolean;
}

/** Puestos compartidos (16.4): marcar esta computadora como Mostrador o Depósito. */
function DevicesCard() {
  const qc = useQueryClient();
  const toast = useToast();
  const list = useQuery({ queryKey: ['devices'], queryFn: () => api<DeviceRow[]>('/settings/devices') });
  const [name, setName] = useState('Mostrador');
  const [error, setError] = useState<string | null>(null);
  const run = async (fn: () => Promise<unknown>, msg: string) => {
    setError(null);
    try {
      await fn();
      await qc.invalidateQueries({ queryKey: ['devices'] });
      toast(msg);
    } catch (e) {
      setError(errorText(e));
    }
  };
  const current = list.data?.some((d) => d.current);
  return (
    <SettingsCard title="Puestos compartidos" locked error={error} hideSave>
      <p className="sub">En un puesto, cada persona cambia de usuario con su PIN sin cerrar la sesión. Se registra desde la computadora que se va a usar.</p>
      {!!list.data?.length && (
        <ul className="stack" style={{ gap: 6, margin: 0, padding: 0, listStyle: 'none' }}>
          {list.data.map((d) => (
            <li key={d.id} className="row" style={{ justifyContent: 'space-between' }}>
              <span>
                <b>{d.name}</b> {d.current && <span className="pill p-acc">Esta computadora</span>}{' '}
                <span className="muted">desde {fmtDateTime(d.registeredAt)}</span>
              </span>
              <button type="button" className="btn sm danger" onClick={() => void run(() => api(`/settings/devices/${d.id}`, { method: 'DELETE' }), 'Puesto dado de baja.')} data-write>
                Dar de baja
              </button>
            </li>
          ))}
        </ul>
      )}
      {!current && (
        <div className="row" style={{ alignItems: 'end' }}>
          <Field label="Nombre del puesto">
            <select value={name} onChange={(e) => setName(e.target.value)}>
              <option>Mostrador</option>
              <option>Depósito</option>
            </select>
          </Field>
          <button type="button" className="btn" onClick={() => void run(() => api('/settings/devices', { method: 'POST', body: { name } }), 'Esta computadora quedó registrada como puesto.')} data-write>
            Marcar esta computadora como puesto
          </button>
        </div>
      )}
    </SettingsCard>
  );
}

function SecurityCard({ s }: { s: Settings }) {
  const f = useSectionForm('security', s.security);
  const v = f.value!;
  return (
    <SettingsCard title="Bloqueo e inactividad" historyOf="security" onSubmit={f.save} saving={f.saving} error={f.error} dirty={f.isDirty} onReset={f.reset}>
      <div className="formgrid">
        <Field label="Bloquear la pantalla tras (minutos sin uso)">
          <input type="number" inputMode="numeric" min={1} max={240} value={v.screenLockMinutes} onChange={(e) => f.set('screenLockMinutes', Number(e.target.value))} />
        </Field>
        <Field label="Cerrar la sesión tras (horas sin uso)">
          <input type="number" inputMode="numeric" min={1} max={72} value={v.idleLogoutHours} onChange={(e) => f.set('idleLogoutHours', Number(e.target.value))} />
        </Field>
      </div>
    </SettingsCard>
  );
}
