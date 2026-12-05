import { ROLE_LABELS } from '@ned/shared';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useState, type FormEvent } from 'react';
import { useAuth } from '../../app/auth';
import { SectionHeader } from '../../app/Layout';
import { errorText, Field, useToast } from '../../components/ui';
import { api, setToken } from '../../lib/api';
import { describeDevice, fmtDateTime } from '../../lib/format';

interface SessionRow {
  id: string;
  current: boolean;
  createdAt: string;
  lastUsedAt: string;
  ip?: string;
  userAgent?: string;
  sharedStation: boolean;
}

/** Mi cuenta (12.1): perfil, contraseña, PIN y sesiones abiertas. El color está en "Usuario y apariencia". */
export function AccountPage() {
  const { me } = useAuth();
  if (!me) return null;
  return (
    <>
      <SectionHeader title="Mi cuenta" sub="Tu contraseña, tu PIN y los equipos donde tenés la sesión abierta." />
      <div className="stack">
        <section className="panel">
          <div className="panel-h">
            <h2>Perfil</h2>
          </div>
          <div className="panel-b kv">
            <div>
              <span>Nombre</span>
              <b>{me.name}</b>
            </div>
            <div>
              <span>Email</span>
              <b>{me.email}</b>
            </div>
            <div>
              <span>Rol</span>
              <b>{ROLE_LABELS[me.role]}</b>
            </div>
          </div>
        </section>
        <PasswordCard />
        <PinCard hasPin={me.hasPin} />
        <SessionsCard />
      </div>
    </>
  );
}

function PasswordCard() {
  const toast = useToast();
  const [current, setCurrent] = useState('');
  const [next, setNext] = useState('');
  const [error, setError] = useState<string | null>(null);
  const submit = async (e: FormEvent) => {
    e.preventDefault();
    setError(null);
    try {
      const r = await api<{ accessToken: string }>('/auth/password/change', { method: 'POST', body: { currentPassword: current, newPassword: next } });
      setToken(r.accessToken);
      setCurrent('');
      setNext('');
      toast('Contraseña cambiada. Cerramos tus otras sesiones.');
    } catch (err) {
      setError(errorText(err));
    }
  };
  return (
    <form className="panel" onSubmit={submit}>
      <div className="panel-h">
        <h2>Contraseña</h2>
      </div>
      <div className="panel-b formgrid">
        <Field label="Contraseña actual">
          <input type="password" autoComplete="current-password" value={current} onChange={(e) => setCurrent(e.target.value)} />
        </Field>
        <Field label="Contraseña nueva" hint="Mínimo 10 caracteres.">
          <input type="password" autoComplete="new-password" value={next} onChange={(e) => setNext(e.target.value)} />
        </Field>
        {error && (
          <div className="banner bad full" role="alert">
            {error}
          </div>
        )}
        <div className="full row">
          <button className="btn pri" disabled={!current || next.length < 10} data-write>
            Cambiar contraseña
          </button>
        </div>
      </div>
    </form>
  );
}

function PinCard({ hasPin }: { hasPin: boolean }) {
  const toast = useToast();
  const { reloadMe } = useAuth();
  const [pin, setPin] = useState('');
  const [error, setError] = useState<string | null>(null);
  const submit = async (e: FormEvent) => {
    e.preventDefault();
    setError(null);
    try {
      await api('/me/pin', { method: 'PUT', body: { pin } });
      setPin('');
      await reloadMe();
      toast('PIN guardado.');
    } catch (err) {
      setError(errorText(err));
    }
  };
  return (
    <form className="panel" onSubmit={submit}>
      <div className="panel-h">
        <h2>PIN para puestos compartidos</h2>
        <span className={`pill ${hasPin ? 'p-ok' : 'p-mute'}`}>{hasPin ? 'Definido' : 'Sin PIN'}</span>
      </div>
      <div className="panel-b stack">
        <p className="sub">Sirve para cambiar de usuario rápido en el mostrador o el depósito. No sirve para entrar desde otra computadora.</p>
        <Field label="PIN nuevo (4 a 6 dígitos)" error={error}>
          <input type="password" inputMode="numeric" autoComplete="off" maxLength={6} value={pin} onChange={(e) => setPin(e.target.value.replace(/\D/g, ''))} style={{ maxWidth: 200 }} />
        </Field>
        <div>
          <button className="btn pri" disabled={pin.length < 4} data-write>
            Guardar PIN
          </button>
        </div>
      </div>
    </form>
  );
}

function SessionsCard() {
  const qc = useQueryClient();
  const toast = useToast();
  const { logout } = useAuth();
  const sessions = useQuery({ queryKey: ['my-sessions'], queryFn: () => api<SessionRow[]>('/me/sessions') });
  const revoke = useMutation({
    mutationFn: (sid: string) => api(`/me/sessions/${sid}`, { method: 'DELETE' }),
    onSuccess: () => qc.invalidateQueries({ queryKey: ['my-sessions'] }),
    onError: (e) => toast(errorText(e), true),
  });
  const all = useMutation({ mutationFn: () => api('/auth/logout-all', { method: 'POST' }), onSuccess: () => logout() });
  return (
    <section className="panel">
      <div className="panel-h">
        <h2>Sesiones abiertas</h2>
        <button className="btn sm danger" onClick={() => all.mutate()} data-write>
          Cerrar todas
        </button>
      </div>
      <div className="tablewrap">
        <table className="rt">
          <thead>
            <tr>
              <th>Equipo</th>
              <th>Último uso</th>
              <th>Inicio</th>
              <th />
            </tr>
          </thead>
          <tbody>
            {sessions.data?.map((s) => (
              <tr key={s.id}>
                <td data-label="Equipo">
                  {describeDevice(s.userAgent)} {s.sharedStation && <span className="pill p-info">Puesto</span>} {s.current && <span className="pill p-acc">Este equipo</span>}
                </td>
                <td data-label="Último uso">{fmtDateTime(s.lastUsedAt)}</td>
                <td data-label="Inicio">{fmtDateTime(s.createdAt)}</td>
                <td className="r">
                  {!s.current && (
                    <button className="btn sm" onClick={() => revoke.mutate(s.id)} data-write>
                      Cerrar
                    </button>
                  )}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </section>
  );
}
