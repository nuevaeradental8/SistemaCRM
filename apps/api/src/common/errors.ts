import { ArgumentsHost, Catch, ExceptionFilter, HttpException, HttpStatus, Logger } from '@nestjs/common';
import type { ApiErrorBody, ErrorCode } from '@ned/shared';
import type { Response } from 'express';
import mongoose from 'mongoose';

/** Error de negocio o de seguridad con código estable para el frontend. */
export class AppError extends Error {
  constructor(
    readonly code: ErrorCode,
    readonly status: number,
    message: string,
    readonly details?: unknown,
  ) {
    super(message);
  }
}

export const unauthorized = (message = 'Tenés que iniciar sesión') => new AppError('UNAUTHORIZED', 401, message);
export const forbidden = (message = 'No tenés permiso para hacer esto') => new AppError('FORBIDDEN', 403, message);
export const notFound = (message = 'No encontrado') => new AppError('NOT_FOUND', 404, message);

const STATUS_CODES: Partial<Record<number, ErrorCode>> = {
  400: 'VALIDATION_ERROR',
  401: 'UNAUTHORIZED',
  403: 'FORBIDDEN',
  404: 'NOT_FOUND',
  409: 'VERSION_CONFLICT',
  413: 'VALIDATION_ERROR',
  429: 'RATE_LIMITED',
};

/** Todas las respuestas de error tienen la forma { code, message, details } (sección 8). */
@Catch()
export class ErrorFilter implements ExceptionFilter {
  private readonly log = new Logger('Error');

  catch(err: unknown, host: ArgumentsHost) {
    if (host.getType() !== 'http') throw err;
    const res = host.switchToHttp().getResponse<Response>();
    const { status, body } = this.toBody(err);
    if (status >= 500) {
      this.log.error(err);
      if (process.env.DEBUG_ERRORS) console.error(err);
    }
    res.status(status).json(body);
  }

  private toBody(err: unknown): { status: number; body: ApiErrorBody } {
    if (err instanceof AppError) {
      return { status: err.status, body: { code: err.code, message: err.message, details: err.details } };
    }
    if (err instanceof mongoose.Error.VersionError) {
      return { status: 409, body: { code: 'VERSION_CONFLICT', message: 'Otra persona modificó este dato. Recargá y volvé a intentar.' } };
    }
    if (err instanceof HttpException) {
      const status = err.getStatus();
      return {
        status,
        body: {
          code: STATUS_CODES[status] ?? (status >= 500 ? 'INTERNAL_ERROR' : 'VALIDATION_ERROR'),
          message: status === 404 ? 'No encontrado' : status === 413 ? 'El archivo o el pedido es demasiado grande' : err.message,
        },
      };
    }
    // Errores del body parser (JSON inválido, tamaño).
    const e = err as { status?: number; type?: string };
    if (e?.status === 413) return { status: 413, body: { code: 'VALIDATION_ERROR', message: 'Demasiado grande' } };
    if (e?.status === 400) return { status: 400, body: { code: 'VALIDATION_ERROR', message: 'Pedido inválido' } };
    return {
      status: HttpStatus.INTERNAL_SERVER_ERROR,
      body: { code: 'INTERNAL_ERROR', message: 'Ocurrió un error inesperado. Probá de nuevo en un momento.' },
    };
  }
}
