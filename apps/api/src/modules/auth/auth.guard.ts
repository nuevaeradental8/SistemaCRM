import { CanActivate, ExecutionContext, Injectable } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import type { Permission } from '@ned/shared';
import {
  ALLOW_LOCKED_KEY,
  PERMISSION_KEY,
  PUBLIC_KEY,
  RECENT_AUTH_KEY,
  type AuthedRequest,
} from '../../common/auth-context';
import { AppError, forbidden, unauthorized } from '../../common/errors';
import { limits } from '../../common/rate-limit';
import { AuthService } from './auth.service';

/**
 * Guard global (16.3): toda ruta requiere usuario autenticado salvo @Public().
 * Después verifica @RequirePermission() y @RequireRecentAuth(). Los permisos salen del servidor, no del token.
 */
@Injectable()
export class AuthGuard implements CanActivate {
  constructor(
    private readonly reflector: Reflector,
    private readonly auth: AuthService,
  ) {}

  async canActivate(ctx: ExecutionContext): Promise<boolean> {
    if (ctx.getType() !== 'http') return true;
    const flag = <T>(key: string) => this.reflector.getAllAndOverride<T | undefined>(key, [ctx.getHandler(), ctx.getClass()]);
    if (flag<boolean>(PUBLIC_KEY)) return true;

    const req = ctx.switchToHttp().getRequest<AuthedRequest>();
    const header = req.headers.authorization;
    if (!header?.startsWith('Bearer ')) throw unauthorized();
    const a = await this.auth.authenticate(header.slice(7));

    if (a.locked && !flag<boolean>(ALLOW_LOCKED_KEY)) {
      throw new AppError('UNAUTHORIZED', 401, 'La pantalla está bloqueada', { locked: true });
    }
    limits.apiPerUser.hit(a.userId);

    const perms = flag<Permission[]>(PERMISSION_KEY);
    if (perms?.some((p) => !a.permissions.includes(p))) throw forbidden();
    if (flag<boolean>(RECENT_AUTH_KEY) && !AuthService.recentlyAuthenticated(a)) {
      throw new AppError('REAUTH_REQUIRED', 403, 'Confirmá tu contraseña para continuar');
    }
    req.auth = a;
    return true;
  }
}
