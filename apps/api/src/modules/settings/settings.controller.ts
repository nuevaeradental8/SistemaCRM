import {
  Body,
  Controller,
  Delete,
  Get,
  HttpCode,
  Param,
  Patch,
  Post,
  Query,
  Req,
  Res,
  UploadedFile,
  UseInterceptors,
} from '@nestjs/common';
import { InjectModel } from '@nestjs/mongoose';
import { FileInterceptor } from '@nestjs/platform-express';
import type { Model } from 'mongoose';
import type { UserDoc } from '../users/models';
import { ADVANCEABLE_COUNTERS, advanceCounterSchema, deviceSchema, SENSITIVE_SECTIONS } from '@ned/shared';
import type { Request, Response } from 'express';
import type { z } from 'zod';
import { Auth, clientIp, RequirePermission, RequireRecentAuth, type AuthContext } from '../../common/auth-context';
import { AppError, notFound } from '../../common/errors';
import { Zod } from '../../common/validation';
import { AuthService, type Authenticated } from '../auth/auth.service';
import { clearDeviceCookie, cookie, DEVICE_COOKIE, setDeviceCookie } from '../auth/cookies';
import { FilesService } from '../files/files.service';
import { MailService } from '../mail/mail.service';
import { assertSection, SettingsService, type CounterKey } from './settings.service';

const actor = (a: AuthContext, req: Request) => ({ userId: a.userId, ip: clientIp(req) });
const LOGO_MAX_BYTES = 1024 * 1024;

@Controller('settings')
export class SettingsController {
  constructor(
    private readonly settings: SettingsService,
    private readonly files: FilesService,
    private readonly mail: MailService,
    @InjectModel('User') private readonly users: Model<UserDoc>,
  ) {}

  /** Lo que necesita cualquier usuario logueado. */
  @Get('public')
  async publicView() {
    const s = await this.settings.publicView();
    return { ...s, logoUrl: s.logoFileId ? this.files.signedUrl(s.logoFileId) : null };
  }

  @Get()
  @RequirePermission('settings.manage')
  async get() {
    const s = await this.settings.adminView();
    return { ...s, logoUrl: s.logoFileId ? this.files.signedUrl(s.logoFileId) : null };
  }

  @Get('history')
  @RequirePermission('settings.manage')
  history(@Query('section') section: string) {
    if (typeof section !== 'string' || !/^[a-z]{2,20}$/.test(section)) throw notFound();
    return this.settings.history(section);
  }

  @Patch(':section')
  @RequirePermission('settings.manage')
  patch(@Param('section') section: string, @Body() body: unknown, @Auth() a: Authenticated, @Req() req: Request) {
    const s = assertSection(section);
    if (SENSITIVE_SECTIONS.includes(s) && !AuthService.recentlyAuthenticated(a)) {
      throw new AppError('REAUTH_REQUIRED', 403, 'Confirmá tu contraseña para continuar');
    }
    return this.settings.patch(s, body, actor(a, req));
  }

  @Post('logo')
  @RequirePermission('settings.manage')
  @RequireRecentAuth()
  @UseInterceptors(FileInterceptor('file', { limits: { fileSize: LOGO_MAX_BYTES, files: 1 } }))
  async logo(@UploadedFile() file: Express.Multer.File | undefined, @Auth() a: AuthContext, @Req() req: Request) {
    if (!file) throw new AppError('VALIDATION_ERROR', 400, 'Elegí un archivo PNG o SVG');
    const id = await this.files.save(file.buffer, { purpose: 'logo', allowed: ['png', 'svg'], maxBytes: LOGO_MAX_BYTES, userId: a.userId });
    await this.settings.setLogo(id, actor(a, req));
    return { logoUrl: this.files.signedUrl(id) };
  }

  @Delete('logo')
  @RequirePermission('settings.manage')
  @RequireRecentAuth()
  @HttpCode(204)
  removeLogo(@Auth() a: AuthContext, @Req() req: Request) {
    return this.settings.setLogo(null, actor(a, req));
  }

  @Post('counters/:key/advance')
  @RequirePermission('settings.manage')
  @RequireRecentAuth()
  advance(
    @Param('key') key: string,
    @Body(new Zod(advanceCounterSchema)) body: z.infer<typeof advanceCounterSchema>,
    @Auth() a: AuthContext,
    @Req() req: Request,
  ) {
    if (!(ADVANCEABLE_COUNTERS as readonly string[]).includes(key)) throw notFound('No existe esa numeración');
    return this.settings.advance(key as CounterKey, body.next, actor(a, req));
  }

  @Post('email/test')
  @RequirePermission('settings.manage')
  @HttpCode(204)
  async emailTest(@Auth() a: AuthContext) {
    const me = await this.users.findById(a.userId, { email: 1 }).lean().orFail();
    try {
      await this.mail.send({
        to: me.email,
        subject: 'Email de prueba de Nueva Era Dental',
        text: 'Si te llegó este email, el envío desde el sistema funciona.',
      });
    } catch {
      throw new AppError('INTERNAL_ERROR', 502, 'No se pudo enviar el email. Revisá la configuración del proveedor (SMTP_URL).');
    }
  }

  // --- Puestos compartidos (16.4) ---

  @Get('devices')
  @RequirePermission('settings.manage')
  async devices(@Req() req: Request) {
    const current = await this.settings.verifyDevice(cookie(req, DEVICE_COOKIE));
    const all = (await this.settings.adminView()).devices;
    return all.map((d) => ({ ...d, current: d.id === current?.id }));
  }

  /** Marca ESTA computadora como puesto compartido (deja la cookie del puesto). */
  @Post('devices')
  @RequirePermission('settings.manage')
  @RequireRecentAuth()
  async registerDevice(
    @Body(new Zod(deviceSchema)) body: z.infer<typeof deviceSchema>,
    @Auth() a: AuthContext,
    @Req() req: Request,
    @Res({ passthrough: true }) res: Response,
  ) {
    const d = await this.settings.registerDevice(body.name, actor(a, req));
    setDeviceCookie(res, d.cookieValue);
    return { id: d.id, name: d.name, current: true };
  }

  @Patch('devices/:id')
  @RequirePermission('settings.manage')
  @HttpCode(204)
  rename(@Param('id') id: string, @Body(new Zod(deviceSchema)) body: z.infer<typeof deviceSchema>, @Auth() a: AuthContext, @Req() req: Request) {
    return this.settings.renameDevice(id, body.name, actor(a, req));
  }

  @Delete('devices/:id')
  @RequirePermission('settings.manage')
  @RequireRecentAuth()
  @HttpCode(204)
  async removeDevice(@Param('id') id: string, @Auth() a: AuthContext, @Req() req: Request, @Res({ passthrough: true }) res: Response) {
    const current = await this.settings.verifyDevice(cookie(req, DEVICE_COOKIE));
    await this.settings.removeDevice(id, actor(a, req));
    if (current?.id === id) clearDeviceCookie(res);
  }
}
