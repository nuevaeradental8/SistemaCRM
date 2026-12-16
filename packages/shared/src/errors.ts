// Códigos de error de la API. Forma de la respuesta: { code, message, details } (sección 8).
export const ERROR_CODES = [
  // negocio
  'INSUFFICIENT_STOCK',
  'CREDIT_LIMIT_EXCEEDED',
  'ALREADY_INVOICED',
  'INVALID_STATE_TRANSITION',
  'VERSION_CONFLICT',
  'ARCA_ERROR',
  'BACKUP_IN_PROGRESS',
  'BACKUP_FAILED',
  // generales y seguridad
  'VALIDATION_ERROR',
  'UNAUTHORIZED',
  'FORBIDDEN',
  'NOT_FOUND',
  'REAUTH_REQUIRED',
  'INVALID_CREDENTIALS',
  'ACCOUNT_LOCKED',
  'RATE_LIMITED',
  'INVALID_TOKEN',
  'WEAK_PASSWORD',
  'COUNTER_BACKWARDS',
  'IN_USE',
  'DUPLICATE',
  'INTERNAL_ERROR',
] as const;
export type ErrorCode = (typeof ERROR_CODES)[number];

export interface ApiErrorBody {
  code: ErrorCode;
  message: string;
  details?: unknown;
}
