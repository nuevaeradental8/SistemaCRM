import { Injectable, NestMiddleware, PipeTransform } from '@nestjs/common';
import type { NextFunction, Request, Response } from 'express';
import type { ZodType } from 'zod';
import { AppError } from './errors';

/** Valida con un esquema zod compartido. Uso: `@Body(new Zod(loginSchema)) body: LoginInput`. */
export class Zod<T> implements PipeTransform<unknown, T> {
  constructor(private readonly schema: ZodType<T>) {}

  transform(value: unknown): T {
    const r = this.schema.safeParse(value);
    if (r.success) return r.data;
    throw new AppError(
      'VALIDATION_ERROR',
      400,
      r.error.issues[0]?.message ?? 'Datos inválidos',
      r.error.issues.map((i) => ({ path: i.path.join('.'), message: i.message })),
    );
  }
}

/** Busca claves peligrosas para MongoDB ($… o con puntos) en cualquier nivel. */
export function findUnsafeKey(value: unknown, depth = 0): string | null {
  if (depth > 20) return '(demasiado anidado)';
  if (Array.isArray(value)) {
    for (const v of value) {
      const k = findUnsafeKey(v, depth + 1);
      if (k) return k;
    }
  } else if (value && typeof value === 'object') {
    for (const [k, v] of Object.entries(value)) {
      if (k.startsWith('$') || k.includes('.')) return k;
      const inner = findUnsafeKey(v, depth + 1);
      if (inner) return inner;
    }
  }
  return null;
}

/** Inyección NoSQL (16.6): rechaza claves con `$` o `.` en el body y en la query. */
@Injectable()
export class RejectUnsafeKeys implements NestMiddleware {
  use(req: Request, _res: Response, next: NextFunction) {
    // Meta verifica el webhook con `hub.mode`, `hub.verify_token` y `hub.challenge` (con punto): solo esa ruta.
    const metaVerify = req.method === 'GET' && req.originalUrl.split('?')[0] === '/api/v1/whatsapp/webhook';
    const bad = findUnsafeKey(req.body) ?? (metaVerify ? null : findUnsafeKey(req.query));
    if (bad) return next(new AppError('VALIDATION_ERROR', 400, 'Datos inválidos', { key: bad }));
    next();
  }
}
