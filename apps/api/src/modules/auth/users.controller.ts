import { Body, Controller, Delete, Get, HttpCode, Param, Patch, Post, Req } from '@nestjs/common';
import { inviteSchema, userPatchSchema } from '@ned/shared';
import type { Request } from 'express';
import type { z } from 'zod';
import { Auth, clientIp, RequirePermission, RequireRecentAuth, type AuthContext } from '../../common/auth-context';
import { Zod } from '../../common/validation';
import { AuthService } from './auth.service';
import { UsersService } from './users.service';

const actor = (a: AuthContext, req: Request) => ({ userId: a.userId, ip: clientIp(req) });

@Controller('users')
@RequirePermission('users.manage')
export class UsersController {
  constructor(
    private readonly users: UsersService,
    private readonly auth: AuthService,
  ) {}

  @Get()
  list() {
    return this.users.list();
  }

  @Get('invitations')
  invitations() {
    return this.auth.listInvitations();
  }

  @Post('invitations')
  invite(@Body(new Zod(inviteSchema)) body: z.infer<typeof inviteSchema>, @Auth() a: AuthContext, @Req() req: Request) {
    return this.auth.invite(body, actor(a, req));
  }

  @Delete('invitations/:id')
  @HttpCode(204)
  cancelInvitation(@Param('id') id: string, @Auth() a: AuthContext, @Req() req: Request) {
    return this.auth.cancelInvitation(id, actor(a, req));
  }

  /** Rol, permisos, activo: acción sensible (16.2). */
  @Patch(':id')
  @RequireRecentAuth()
  update(
    @Param('id') id: string,
    @Body(new Zod(userPatchSchema)) body: z.infer<typeof userPatchSchema>,
    @Auth() a: AuthContext,
    @Req() req: Request,
  ) {
    return this.users.update(id, body, actor(a, req));
  }

  @Post(':id/unlock')
  @HttpCode(204)
  unlock(@Param('id') id: string, @Auth() a: AuthContext, @Req() req: Request) {
    return this.users.unlock(id, actor(a, req));
  }

  @Post(':id/revoke-sessions')
  @HttpCode(204)
  revoke(@Param('id') id: string, @Auth() a: AuthContext, @Req() req: Request) {
    return this.users.revokeSessions(id, actor(a, req));
  }
}
