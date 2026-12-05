import { useQuery } from '@tanstack/react-query';
import { useCallback, useEffect, useRef, useState, type FormEvent, type ReactNode } from 'react';
import { Logo } from '../components/icons';
import { errorText, Field, Modal } from '../components/ui';
import { api, ApiError, hooks } from '../lib/api';
import type { PublicSettings } from '../lib/types';
import { useAuth } from './auth';
import { PinSwitch } from '../features/auth/PinSwitch';

/** Pide la contraseña cuando una acción sensible devuelve REAUTH_REQUIRED y reintenta (16.2). */
export function ReauthProvider({ children }: { children: ReactNode }) {
  const [pending, setPending] = useState<((ok: boolean) => void) | null>(null);
  useEffect(() => {
    hooks.requestReauth = () => new Promise<boolean>((resolve) => setPending(() => resolve));
  }, []);
  const done = useCallback(
    (ok: boolean) => {
      pending?.(ok);
      setPending(null);
    },
    [pending],
  );
  return (
    <>
      {children}
      {pending && <ReauthDialog onDone={done} />}
    </>
  );
}

function ReauthDialog({ onDone }: { onDone: (ok: boolean) => void }) {
  const [password, setPassword] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const submit = async (e: FormEvent) => {
    e.preventDefault();
    setBusy(true);
    setError(null);
    try {
      await api('/auth/reauth', { method: 'POST', body: { password } });
      onDone(true);
    } catch (err) {
      setError(errorText(err));
      setBusy(false);
    }
  };
  const close = useCallback(() => onDone(false), [onDone]);
  return (
    <Modal
      title="Confirmá tu contraseña"
      onClose={close}
      footer={
        <>
          <button className="btn" onClick={close} type="button">
            Cancelar
          </button>
          <button className="btn pri" form="reauth" disabled={busy || !password}>
            Confirmar
          </button>
        </>
      }
    >
      <form id="reauth" onSubmit={submit} className="stack">
        <p className="sub">Es una acción sensible. Por seguridad, volvé a escribir tu contraseña (vale por 10 minutos).</p>
        <Field label="Contraseña" error={error}>
          <input type="password" autoComplete="current-password" value={password} onChange={(e) => setPassword(e.target.value)} />
        </Field>
      </form>
    </Modal>
  );
}

/** Bloqueo de pantalla por inactividad (16.4) y cierre de sesión por inactividad (16.2). */
export function useInactivity() {
  const { status, locked, lock } = useAuth();
  const { data } = useQuery({
    queryKey: ['settings-public'],
    queryFn: () => api<PublicSettings>('/settings/public'),
    enabled: status === 'authed' && !locked,
  });
  const last = useRef(Date.now());
  useEffect(() => {
    if (status !== 'authed' || locked || !data) return;
    const bump = () => (last.current = Date.now());
    const events = ['pointerdown', 'keydown', 'scroll', 'touchstart'] as const;
    events.forEach((e) => window.addEventListener(e, bump, { passive: true }));
    const timer = setInterval(() => {
      if (Date.now() - last.current > data.security.screenLockMinutes * 60_000) void lock();
    }, 15_000);
    return () => {
      events.forEach((e) => window.removeEventListener(e, bump));
      clearInterval(timer);
    };
  }, [status, locked, data, lock]);
}

export function LockScreen() {
  const { me, unlocked, logout } = useAuth();
  const [password, setPassword] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [pin, setPin] = useState(false);
  const submit = async (e: FormEvent) => {
    e.preventDefault();
    setError(null);
    try {
      await api('/auth/reauth', { method: 'POST', body: { password } });
      unlocked();
    } catch (err) {
      setError(err instanceof ApiError && err.status === 401 ? 'La contraseña no es correcta' : errorText(err));
    }
  };
  return (
    <div className="lock" role="dialog" aria-modal="true" aria-label="Pantalla bloqueada">
      <div className="auth-card">
        <div className="brand">
          <Logo />
          <div>
            <b>Pantalla bloqueada</b>
            <small>Lo que estabas haciendo quedó guardado.</small>
          </div>
        </div>
        {pin ? (
          <PinSwitch onCancel={() => setPin(false)} />
        ) : (
          <form className="panel panel-b" onSubmit={submit}>
            <div className="row">
              <span className="av">{me?.name[0]}</span>
              <div>
                <b>{me?.name}</b>
                <div className="muted">{me?.email}</div>
              </div>
            </div>
            <Field label="Contraseña" error={error}>
              <input type="password" autoComplete="current-password" autoFocus value={password} onChange={(e) => setPassword(e.target.value)} />
            </Field>
            <button className="btn pri block" disabled={!password}>
              Desbloquear
            </button>
            <div className="row" style={{ justifyContent: 'space-between' }}>
              <button type="button" className="btn sm" onClick={() => setPin(true)}>
                Cambiar de usuario con PIN
              </button>
              <button type="button" className="btn sm" onClick={() => void logout()}>
                Cerrar sesión
              </button>
            </div>
          </form>
        )}
      </div>
    </div>
  );
}
