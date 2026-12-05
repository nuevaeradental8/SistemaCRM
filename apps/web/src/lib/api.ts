import type { ErrorCode } from '@ned/shared';

// 16.2: el access token vive solo en memoria (nunca en localStorage). El refresh viaja en cookie httpOnly.
let accessToken: string | null = null;
let refreshing: Promise<boolean> | null = null;

export const getToken = () => accessToken;
export const setToken = (t: string | null) => {
  accessToken = t;
};

export class ApiError extends Error {
  constructor(
    readonly code: ErrorCode | 'NETWORK',
    message: string,
    readonly status: number,
    readonly details?: unknown,
  ) {
    super(message);
  }
}

/** Ganchos que instala la app: sesión perdida, pantalla bloqueada y reconfirmación de contraseña. */
export const hooks = {
  onSessionLost: () => {},
  onLocked: () => {},
  requestReauth: async (): Promise<boolean> => false,
};

const XHR = { 'X-Requested-With': 'XMLHttpRequest' };

/** Pide un access token nuevo con la cookie de refresh. Una sola petición a la vez. */
export function refreshSession(): Promise<boolean> {
  refreshing ??= fetch('/api/v1/auth/refresh', { method: 'POST', credentials: 'include', headers: XHR })
    .then(async (r) => {
      if (!r.ok) return false;
      setToken(((await r.json()) as { accessToken: string }).accessToken);
      return true;
    })
    .catch(() => false)
    .finally(() => {
      refreshing = null;
    });
  return refreshing;
}

interface Options {
  method?: 'GET' | 'POST' | 'PATCH' | 'PUT' | 'DELETE';
  body?: unknown;
  headers?: Record<string, string>;
}

export async function api<T = unknown>(path: string, opts: Options = {}, retried = false): Promise<T> {
  const method = opts.method ?? 'GET';
  if (method !== 'GET' && !navigator.onLine) {
    throw new ApiError('NETWORK', 'Sin conexión: no se pueden guardar cambios.', 0);
  }
  const isForm = opts.body instanceof FormData;
  let res: Response;
  try {
    res = await fetch(`/api/v1${path}`, {
      method,
      credentials: 'include',
      headers: {
        ...XHR,
        ...opts.headers,
        ...(accessToken && { Authorization: `Bearer ${accessToken}` }),
        ...(opts.body !== undefined && !isForm && { 'Content-Type': 'application/json' }),
      },
      body: opts.body === undefined ? undefined : isForm ? (opts.body as FormData) : JSON.stringify(opts.body),
    });
  } catch {
    throw new ApiError('NETWORK', 'No hay conexión con el servidor. Revisá internet y probá de nuevo.', 0);
  }

  if (res.ok) return (res.status === 204 ? undefined : await res.json()) as T;

  const body = (await res.json().catch(() => ({}))) as { code?: ErrorCode; message?: string; details?: unknown };
  const err = new ApiError(body.code ?? 'INTERNAL_ERROR', body.message ?? 'Ocurrió un error inesperado.', res.status, body.details);

  if (res.status === 401 && !path.startsWith('/auth/')) {
    if ((body.details as { locked?: boolean } | undefined)?.locked) {
      hooks.onLocked();
      throw err;
    }
    if (!retried && (await refreshSession())) return api<T>(path, opts, true);
    hooks.onSessionLost();
  }
  if (res.status === 403 && body.code === 'REAUTH_REQUIRED' && !retried) {
    if (await hooks.requestReauth()) return api<T>(path, opts, true);
  }
  throw err;
}
