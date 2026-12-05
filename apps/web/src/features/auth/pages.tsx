import { useState, type FormEvent, type ReactNode } from 'react';
import { Link, Navigate, useLocation, useNavigate } from 'react-router';
import { useAuth } from '../../app/auth';
import { Logo } from '../../components/icons';
import { errorText, Field } from '../../components/ui';
import { api } from '../../lib/api';
import { PinSwitch } from './PinSwitch';

function AuthCard({ title, sub, children }: { title: string; sub?: string; children: ReactNode }) {
  return (
    <div className="auth-page">
      <div className="auth-card">
        <div className="brand">
          <Logo size={36} />
          <div>
            <b>Nueva Era Dental</b>
            <small>CRM · Insumos odontológicos</small>
          </div>
        </div>
        <div>
          <h1 style={{ fontSize: 24 }}>{title}</h1>
          {sub && <p className="sub">{sub}</p>}
        </div>
        {children}
      </div>
    </div>
  );
}

/** El token llega en el fragmento (#token=…) para que no quede en logs de servidores ni en el Referer. */
const tokenFromHash = () => new URLSearchParams(window.location.hash.slice(1)).get('token') ?? '';

export function LoginPage() {
  const { status, login } = useAuth();
  const location = useLocation();
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [pin, setPin] = useState(false);
  if (status === 'authed') return <Navigate to={(location.state as { from?: string } | null)?.from ?? '/inicio'} replace />;

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    setBusy(true);
    setError(null);
    try {
      await login(email.trim(), password);
    } catch (err) {
      setError(errorText(err));
      setBusy(false);
    }
  };

  return (
    <AuthCard title="Entrar" sub="Cada persona entra con su usuario.">
      {pin ? (
        <PinSwitch onCancel={() => setPin(false)} />
      ) : (
        <form className="panel panel-b" onSubmit={submit} noValidate>
          <Field label="Email">
            <input type="email" autoComplete="username" inputMode="email" value={email} onChange={(e) => setEmail(e.target.value)} autoFocus />
          </Field>
          <Field label="Contraseña">
            <input type="password" autoComplete="current-password" value={password} onChange={(e) => setPassword(e.target.value)} />
          </Field>
          {error && (
            <div className="banner bad" role="alert">
              {error}
            </div>
          )}
          <button className="btn pri block" disabled={busy || !email || !password}>
            {busy ? 'Entrando…' : 'Entrar'}
          </button>
          <div className="row" style={{ justifyContent: 'space-between' }}>
            <Link to="/olvide">Olvidé mi contraseña</Link>
            <button type="button" className="btn sm" onClick={() => setPin(true)}>
              Entrar con PIN
            </button>
          </div>
        </form>
      )}
    </AuthCard>
  );
}

export function ForgotPage() {
  const [email, setEmail] = useState('');
  const [sent, setSent] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const submit = async (e: FormEvent) => {
    e.preventDefault();
    setError(null);
    try {
      await api('/auth/password/forgot', { method: 'POST', body: { email: email.trim() } });
      setSent(true);
    } catch (err) {
      setError(errorText(err));
    }
  };
  return (
    <AuthCard title="Olvidé mi contraseña" sub="Te mandamos un enlace para elegir una nueva. Vence en 30 minutos.">
      {sent ? (
        <div className="panel panel-b">
          <p>Si el email está registrado, en unos minutos te llega el enlace. Revisá también la carpeta de spam.</p>
          <Link to="/login" className="btn">
            Volver a entrar
          </Link>
        </div>
      ) : (
        <form className="panel panel-b" onSubmit={submit}>
          <Field label="Email" error={error}>
            <input type="email" inputMode="email" autoComplete="username" value={email} onChange={(e) => setEmail(e.target.value)} autoFocus />
          </Field>
          <button className="btn pri block" disabled={!email}>
            Mandar enlace
          </button>
          <Link to="/login">Volver</Link>
        </form>
      )}
    </AuthCard>
  );
}

function NewPasswordForm({ submitLabel, onSubmit, withName }: { submitLabel: string; withName?: boolean; onSubmit: (password: string, name?: string) => Promise<void> }) {
  const [name, setName] = useState('');
  const [password, setPassword] = useState('');
  const [repeat, setRepeat] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const mismatch = repeat.length > 0 && repeat !== password;
  const submit = async (e: FormEvent) => {
    e.preventDefault();
    if (mismatch || !repeat) return;
    setBusy(true);
    setError(null);
    try {
      await onSubmit(password, name.trim() || undefined);
    } catch (err) {
      setError(errorText(err));
      setBusy(false);
    }
  };
  return (
    <form className="panel panel-b" onSubmit={submit}>
      {withName && (
        <Field label="Tu nombre (opcional)" hint="Si lo dejás vacío, usamos el que cargó el administrador.">
          <input type="text" autoComplete="name" value={name} onChange={(e) => setName(e.target.value)} />
        </Field>
      )}
      <Field label="Contraseña nueva" hint="Mínimo 10 caracteres. Puede ser una frase fácil de recordar.">
        <input type="password" autoComplete="new-password" value={password} onChange={(e) => setPassword(e.target.value)} autoFocus />
      </Field>
      <Field label="Repetila" error={mismatch ? 'No coinciden' : null}>
        <input type="password" autoComplete="new-password" value={repeat} onChange={(e) => setRepeat(e.target.value)} aria-invalid={mismatch} />
      </Field>
      {error && (
        <div className="banner bad" role="alert">
          {error}
        </div>
      )}
      <button className="btn pri block" disabled={busy || password.length < 10 || password !== repeat}>
        {submitLabel}
      </button>
    </form>
  );
}

export function ResetPage() {
  const navigate = useNavigate();
  const [token] = useState(tokenFromHash);
  const [done, setDone] = useState(false);
  if (!token) return <Navigate to="/olvide" replace />;
  return (
    <AuthCard title="Elegí una contraseña nueva" sub="Al guardarla se cierran tus sesiones abiertas en otros equipos.">
      {done ? (
        <div className="panel panel-b">
          <p>Listo, ya podés entrar con tu contraseña nueva.</p>
          <button className="btn pri" onClick={() => navigate('/login')}>
            Entrar
          </button>
        </div>
      ) : (
        <NewPasswordForm
          submitLabel="Guardar contraseña"
          onSubmit={async (password) => {
            await api('/auth/password/reset', { method: 'POST', body: { token, password } });
            history.replaceState(null, '', '/restablecer');
            setDone(true);
          }}
        />
      )}
    </AuthCard>
  );
}

export function InvitationPage() {
  const { startSession } = useAuth();
  const navigate = useNavigate();
  const [token] = useState(tokenFromHash);
  if (!token) return <Navigate to="/login" replace />;
  return (
    <AuthCard title="Te damos la bienvenida" sub="Elegí tu contraseña para empezar. El enlace sirve una sola vez.">
      <NewPasswordForm
        withName
        submitLabel="Crear mi usuario y entrar"
        onSubmit={async (password, name) => {
          const r = await api<{ accessToken: string }>('/auth/invitations/accept', { method: 'POST', body: { token, password, ...(name && { name }) } });
          await startSession(r.accessToken);
          navigate('/inicio', { replace: true });
        }}
      />
    </AuthCard>
  );
}
