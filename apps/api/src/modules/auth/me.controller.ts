import { Body, Controller, Delete, Get, HttpCode, Param, Patch, Put, Req } from '@nestjs/common';
import { InjectModel } from '@nestjs/mongoose';
import { preferencesSchema, setPinSchema } from '@ned/shared';
import type { Request } from 'express';
import type { Model } from 'mongoose';
import type { z } from 'zod';
import { AllowLocked, Auth, RequireRecentAuth, type AuthContext } from '../../common/auth-context';
import { Zod } from '../../common/validation';
import type { UserDoc } from '../users/models';
import { meta } from './auth.controller';
import { AuthService, type Authenticated } from './auth.service';

@Controller('me')
export class MeController {
  constructor(
    private readonly auth: AuthService,
    @InjectModel('User') private readonly users: Model<UserDoc>,
  ) {}

  @AllowLocked()
  @Get()
  me(@Auth() a: Authenticated) {
    return this.auth.me(a);
  }

  @Patch('preferences')
  async preferences(@Body(new Zod(preferencesSchema)) body: z.infer<typeof preferencesSchema>, @Auth() a: AuthContext) {
    await this.users.updateOne({ _id: a.userId }, { $set: body });
    return body;
  }

  @Get('sessions')
  sessions(@Auth() a: AuthContext) {
    return this.auth.mySessions(a);
  }

  @Delete('sessions/:sid')
  @HttpCode(204)
  revoke(@Param('sid') sid: string, @Auth() a: AuthContext, @Req() req: Request) {
    return this.auth.revokeMySession(a, sid, meta(req));
  }

  @Put('pin')
  @RequireRecentAuth()
  @HttpCode(204)
  pin(@Body(new Zod(setPinSchema)) body: z.infer<typeof setPinSchema>, @Auth() a: AuthContext, @Req() req: Request) {
    return this.auth.setPin(a, body.pin, meta(req));
  }
}
