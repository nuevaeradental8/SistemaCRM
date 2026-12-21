import { useQueryClient } from '@tanstack/react-query';
import { createContext, useCallback, useContext, useEffect, useMemo, useState, type ReactNode } from 'react';
import { api, hooks, refreshSession, setToken } from '../lib/api';
import type { Me } from '../lib/types';

type Status = 'loading' | 'anon' | 'authed';

interface AuthState {
  status: Status;
  me: Me | null;
  locked: boolean;
  login: (email: string, password: string) => Promise<void>;
  /** Para invitaciones, PIN: ya hay un token nuevo, falta cargar el usuario. */
  startSession: (accessToken: string) => Promise<void>;
  logout: () => Promise<void>;
  reloadMe: () => Promise<void>;
  lock: () => Promise<void>;
  unlocked: () => void;
  can: (perm: string) => boolean;
}

const Ctx = createContext<AuthState | null>(null);
export const useAuth = () => useContext(Ctx)!;

/** Aplica color, tema y tamaño de letra del usuario al documento (12.2). */
export function applyAppearance(accent: string, theme: string, fontSize = 'normal') {
  const root = document.documentElement;
  root.dataset.accent = accent;
  if (fontSize === 'normal') delete root.dataset.font;
  else root.dataset.font = fontSize;
  if (theme === 'system') delete root.dataset.theme;
  else root.dataset.theme = theme;
}

export function AuthProvider({ children }: { children: ReactNode }) {
  const qc = useQueryClient();
  const [status, setStatus] = useState<Status>('loading');
  const [me, setMe] = useState<Me | null>(null);
  const [locked, setLocked] = useState(false);

  const reloadMe = useCallback(async () => {
    const m = await api<Me>('/me');
    setMe(m);
    setLocked(m.locked);
    applyAppearance(m.uiAccent, m.uiTheme, m.uiFontSize);
    setStatus('authed');
  }, []);

  const clear = useCallback(() => {
    setToken(null);
    setMe(null);
    setLocked(false);
    setStatus('anon');
    qc.clear();
    applyAppearance('petroleo', 'system');
  }, [qc]);

  useEffect(() => {
    hooks.onSessionLost = clear;
    hooks.onLocked = () => setLocked(true);
    // Al abrir la app: si hay cookie de refresh válida, la sesión sigue.
    void refreshSession().then((ok) => (ok ? reloadMe().catch(clear) : clear()));
  }, [clear, reloadMe]);

  const value = useMemo<AuthState>(
    () => ({
      status,
      me,
      locked,
      login: async (email, password) => {
        const r = await api<{ accessToken: string }>('/auth/login', { method: 'POST', body: { email, password } });
        setToken(r.accessToken);
        await reloadMe();
      },
      startSession: async (accessToken) => {
        setToken(accessToken);
        qc.clear();
        await reloadMe();
      },
      logout: async () => {
        await api('/auth/logout', { method: 'POST' }).catch(() => undefined);
        clear();
      },
      reloadMe,
      lock: async () => {
        await api('/auth/lock', { method: 'POST' }).catch(() => undefined);
        setLocked(true);
      },
      unlocked: () => setLocked(false),
      can: (perm) => !!me?.effectivePermissions.includes(perm as never),
    }),
    [status, me, locked, reloadMe, clear, qc],
  );

  return <Ctx.Provider value={value}>{children}</Ctx.Provider>;
}
