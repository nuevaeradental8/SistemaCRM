import { ROLE_LABELS } from '@ned/shared';
import { useQuery } from '@tanstack/react-query';
import { useState, type FormEvent } from 'react';
import { useAuth } from '../../app/auth';
import { errorText, Field } from '../../components/ui';
import { api } from '../../lib/api';

interface PinUser {
  id: string;
  name: string;
  role: keyof typeof ROLE_LABELS;
}

/** Cambio rápido de usuario con PIN, solo en computadoras registradas como puesto (16.4). */
export function PinSwitch({ onCancel, onDone }: { onCancel?: () => void; onDone?: () => void }) {
  const { startSession } = useAuth();
  const users = useQuery({ queryKey: ['pin-users'], queryFn: () => api<PinUser[]>('/auth/pin/users'), retry: false });
  const [userId, setUserId] = useState<string | null>(null);
  const [pin, setPin] = useState('');
  const [error, setError] = useState<string | null>(null);

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    setError(null);
    try {
      const r = await api<{ accessToken: string }>('/auth/pin/switch', { method: 'POST', body: { userId, pin } });
      await startSession(r.accessToken);
      onDone?.();
    } catch (err) {
      setError(errorText(err));
      setPin('');
    }
  };

  if (users.isError) {
    return (
      <div className="panel panel-b">
        <p className="sub">Esta computadora no está registrada como puesto compartido. Entrá con tu contraseña.</p>
        {onCancel && (
          <button className="btn" onClick={onCancel}>
            Volver
          </button>
        )}
      </div>
    );
  }
  return (
    <form className="panel panel-b" onSubmit={submit}>
      <div className="h3s">¿Quién sos?</div>
      <div className="userlist">
        {users.data?.map((u) => (
          <button type="button" key={u.id} className="userpick" aria-pressed={u.id === userId} onClick={() => setUserId(u.id)}>
            <span className="av">{u.name[0]}</span>
            <span>
              {u.name}
              <small>{ROLE_LABELS[u.role]}</small>
            </span>
          </button>
        ))}
      </div>
      {userId && (
        <Field label="PIN" error={error}>
          <input
            type="password"
            inputMode="numeric"
            autoComplete="off"
            maxLength={6}
            autoFocus
            value={pin}
            onChange={(e) => setPin(e.target.value.replace(/\D/g, ''))}
          />
        </Field>
      )}
      <div className="row">
        {onCancel && (
          <button type="button" className="btn" onClick={onCancel}>
            Volver
          </button>
        )}
        <button className="btn pri" disabled={!userId || pin.length < 4} style={{ flex: 1 }}>
          Entrar
        </button>
      </div>
    </form>
  );
}
