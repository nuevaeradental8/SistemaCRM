import { Body, Controller, Get, HttpCode, Post, Req, Res } from '@nestjs/common';
import {
  acceptInvitationSchema,
  changePasswordSchema,
  forgotSchema,
  loginSchema,
  reauthSchema,
  resetSchema,
} from '@ned/shared';
import type { Request, Response } from 'express';
import { z } from 'zod';
import { AllowLocked, Auth, clientIp, Public, type AuthContext } from '../../common/auth-context';
import { Zod } from '../../common/validation';
import { AuthService, type RequestMeta } from './auth.service';
import { clearRefreshCookie, cookie, DEVICE_COOKIE, REFRESH_COOKIE, requireXhr, setRefreshCookie } from './cookies';

export const meta = (req: Request): RequestMeta => ({ ip: clientIp(req), userAgent: req.headers['user-agent'] });

const pinSwitchBody = z.object({ userId: z.string().max(40), pin: z.string().regex(/^\d{4,6}$/) }).strict();

@Controller('auth')
export class AuthController {
  constructor(private readonly auth: AuthService) {}

  @Public()
  @Post('login')
  @HttpCode(200)
  async login(@Body(new Zod(loginSchema)) body: z.infer<typeof loginSchema>, @Req() req: Request, @Res({ passthrough: true }) res: Response) {
    const t = await this.auth.login(body.email, body.password, meta(req));
    setRefreshCookie(res, t.refreshToken);
    return { accessToken: t.accessToken };
  }

  @Public()
  @Post('refresh')
  @HttpCode(200)
  async refresh(@Req() req: Request, @Res({ passthrough: true }) res: Response) {
    requireXhr(req);
    try {
      const t = await this.auth.refresh(cookie(req, REFRESH_COOKIE), meta(req));
      setRefreshCookie(res, t.refreshToken);
      return { accessToken: t.accessToken };
    } catch (e) {
      clearRefreshCookie(res);
      throw e;
    }
  }

  /** Público: se identifica por la cookie de refresh (así funciona aunque el access token haya vencido). */
  @Public()
  @Post('logout')
  @HttpCode(204)
  async logout(@Req() req: Request, @Res({ passthrough: true }) res: Response) {
    requireXhr(req);
    await this.auth.logout(cookie(req, REFRESH_COOKIE), meta(req));
    clearRefreshCookie(res);
  }

  @AllowLocked()
  @Post('logout-all')
  @HttpCode(204)
  async logoutAll(@Auth() a: AuthContext, @Req() req: Request, @Res({ passthrough: true }) res: Response) {
    await this.auth.logoutAll(a, meta(req));
    clearRefreshCookie(res);
  }

  @Public()
  @Post('password/forgot')
  @HttpCode(204)
  async forgot(@Body(new Zod(forgotSchema)) body: z.infer<typeof forgotSchema>, @Req() req: Request) {
    await this.auth.forgotPassword(body.email, meta(req));
  }

  @Public()
  @Post('password/reset')
  @HttpCode(204)
  async reset(@Body(new Zod(resetSchema)) body: z.infer<typeof resetSchema>, @Req() req: Request) {
    await this.auth.resetPassword(body.token, body.password, meta(req));
  }

  @Post('password/change')
  @HttpCode(200)
  change(@Body(new Zod(changePasswordSchema)) body: z.infer<typeof changePasswordSchema>, @Auth() a: AuthContext, @Req() req: Request) {
    return this.auth.changePassword(a, body.currentPassword, body.newPassword, meta(req));
  }

  @Public()
  @Post('invitations/accept')
  @HttpCode(200)
  async accept(
    @Body(new Zod(acceptInvitationSchema)) body: z.infer<typeof acceptInvitationSchema>,
    @Req() req: Request,
    @Res({ passthrough: true }) res: Response,
  ) {
    const t = await this.auth.acceptInvitation(body.token, body.password, body.name, meta(req));
    setRefreshCookie(res, t.refreshToken);
    return { accessToken: t.accessToken };
  }

  /** Público: lo autentica la cookie del puesto compartido (16.4). */
  @Public()
  @Get('pin/users')
  pinUsers(@Req() req: Request) {
    requireXhr(req);
    return this.auth.pinUsers(cookie(req, DEVICE_COOKIE));
  }

  /** Público: lo autentica la cookie del puesto compartido + el PIN del usuario (16.4). */
  @Public()
  @Post('pin/switch')
  @HttpCode(200)
  async pinSwitch(
    @Body(new Zod(pinSwitchBody)) body: z.infer<typeof pinSwitchBody>,
    @Req() req: Request,
    @Res({ passthrough: true }) res: Response,
  ) {
    requireXhr(req);
    const t = await this.auth.pinSwitch(cookie(req, DEVICE_COOKIE), body.userId, body.pin, cookie(req, REFRESH_COOKIE), meta(req));
    setRefreshCookie(res, t.refreshToken);
    return { accessToken: t.accessToken };
  }

  @AllowLocked()
  @Post('lock')
  @HttpCode(204)
  lock(@Auth() a: AuthContext) {
    return this.auth.lock(a);
  }

  @AllowLocked()
  @Post('reauth')
  @HttpCode(204)
  reauth(@Body(new Zod(reauthSchema)) body: z.infer<typeof reauthSchema>, @Auth() a: AuthContext, @Req() req: Request) {
    return this.auth.reauth(a, body.password, meta(req));
  }
}
