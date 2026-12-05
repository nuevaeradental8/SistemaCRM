import type { Request, Response } from 'express';
import { config, isProd } from '../../common/config';
import { AppError } from '../../common/errors';
import { REFRESH_TTL_MS } from './auth.service';

export const REFRESH_COOKIE = 'ned_rt';
export const DEVICE_COOKIE = 'ned_device';
const PATH = '/api/v1/auth';

// 16.2: httpOnly, Secure, SameSite=Strict, Path=/api/v1/auth.
const base = () => ({
  httpOnly: true,
  secure: isProd(),
  sameSite: 'strict' as const,
  path: PATH,
  domain: config().COOKIE_DOMAIN || undefined,
});

export function setRefreshCookie(res: Response, token: string | undefined) {
  if (token) res.cookie(REFRESH_COOKIE, token, { ...base(), maxAge: REFRESH_TTL_MS });
}

export function clearRefreshCookie(res: Response) {
  res.clearCookie(REFRESH_COOKIE, base());
}

export function setDeviceCookie(res: Response, value: string) {
  res.cookie(DEVICE_COOKIE, value, { ...base(), maxAge: 5 * 365 * 24 * 3600 * 1000 });
}

export function clearDeviceCookie(res: Response) {
  res.clearCookie(DEVICE_COOKIE, base());
}

/** CSRF (16.6): las rutas que leen cookies exigen además el header X-Requested-With. */
export function requireXhr(req: Request) {
  if (req.headers['x-requested-with'] !== 'XMLHttpRequest') {
    throw new AppError('FORBIDDEN', 403, 'Pedido inválido');
  }
}

export const cookie = (req: Request, name: string): unknown => (req.cookies as Record<string, unknown> | undefined)?.[name];
