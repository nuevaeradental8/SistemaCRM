import { createParamDecorator, ExecutionContext, SetMetadata } from '@nestjs/common';
import type { Permission, Role } from '@ned/shared';
import type { Request } from 'express';

export interface AuthContext {
  userId: string;
  sid: string;
  name: string;
  role: Role;
  permissions: Permission[];
}

export type AuthedRequest = Request & { auth: AuthContext };

export const PUBLIC_KEY = 'ned:public';
export const PERMISSION_KEY = 'ned:permission';
export const RECENT_AUTH_KEY = 'ned:recentAuth';
export const ALLOW_LOCKED_KEY = 'ned:allowLocked';

/** Ruta sin sesión (solo las de 16 y las que se autentican de otra forma: firma, cookie de puesto). */
export const Public = () => SetMetadata(PUBLIC_KEY, true);
/** Permiso requerido, resuelto en el servidor (16.3). */
export const RequirePermission = (...perms: Permission[]) => SetMetadata(PERMISSION_KEY, perms);
/** Acción sensible: pide haber confirmado la contraseña en los últimos 10 minutos (16.2). */
export const RequireRecentAuth = () => SetMetadata(RECENT_AUTH_KEY, true);
/** Ruta que se puede usar con la pantalla bloqueada (desbloquear, cerrar sesión, datos propios). */
export const AllowLocked = () => SetMetadata(ALLOW_LOCKED_KEY, true);

export const Auth = createParamDecorator((_: unknown, ctx: ExecutionContext) => ctx.switchToHttp().getRequest<AuthedRequest>().auth);

export const clientIp = (req: Request) => req.ip ?? req.socket.remoteAddress ?? 'desconocida';
