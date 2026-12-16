import { Injectable, Logger } from '@nestjs/common';
import { InjectConnection, InjectModel } from '@nestjs/mongoose';
import type { HUMAN_ROLES } from '@ned/shared';
import jwt from 'jsonwebtoken';
import { isValidObjectId, type Types, type Connection, type Model } from 'mongoose';
import type { AuthContext } from '../../common/auth-context';
import { config } from '../../common/config';
import { randomToken, safeEqual, sha256 } from '../../common/crypto';
import { AppError, unauthorized } from '../../common/errors';
import { op } from '../../common/db';
import { limits } from '../../common/rate-limit';
import { withTransaction } from '../../common/transaction';
import { AuditService, type Actor } from '../audit/audit.service';
import { MailService } from '../mail/mail.service';
import { SettingsService } from '../settings/settings.service';
import { notify } from '../invoicing/arca.service';
import { publicUser, type SessionDoc, type UserDoc } from '../users/models';
import { assertStrongPassword, dummyVerify, hashSecret, verifySecret } from './password';
import { UsersService } from './users.service';

const MIN = 60_000;
const ACCESS_TTL_S = 15 * 60; // 16.2
export const REFRESH_TTL_MS = 7 * 24 * 60 * MIN;
const REAUTH_WINDOW_MS = 10 * MIN;
const ROTATION_GRACE_MS = 10_000; // dos pestañas que refrescan a la vez
const LOCK_AFTER_FAILS = 10;
const LOCK_MS = 15 * MIN;
const PIN_MAX_FAILS = 5;
const INVITE_TTL_MS = 48 * 60 * MIN;
const RESET_TTL_MS = 30 * MIN;
const INVALID_LOGIN = 'Email o contraseña incorrectos';

export interface RequestMeta {
  ip: string;
  userAgent?: string;
}

export interface Tokens {
  accessToken: string;
  /** Valor nuevo para la cookie; undefined si no hay que cambiarla. */
  refreshToken?: string;
}

interface AccessPayload {
  sub: string;
  sid: string;
  ver: number;
}

export interface Authenticated extends AuthContext {
  reauthAt: Date | null;
  locked: boolean;
}

@Injectable()
export class AuthService {
  private readonly log = new Logger('Auth');

  constructor(
    @InjectModel('User') private readonly users: Model<UserDoc>,
    @InjectModel('Session') private readonly sessions: Model<SessionDoc>,
    @InjectModel('Invitation') private readonly invitations: Model<Record<string, unknown>>,
    @InjectModel('PasswordReset') private readonly resets: Model<Record<string, unknown>>,
    @InjectConnection() private readonly conn: Connection,
    private readonly usersService: UsersService,
    private readonly audit: AuditService,
    private readonly mail: MailService,
    private readonly settings: SettingsService,
  ) {}

  // ---------- Tokens y sesiones ----------

  private signAccess(userId: string, sid: string, ver: number) {
    return jwt.sign({ sid, ver }, Buffer.from(config().JWT_SECRET, 'base64'), {
      subject: userId,
      expiresIn: ACCESS_TTL_S,
      algorithm: 'HS256',
    });
  }

  private async createSession(user: UserDoc, meta: RequestMeta, deviceId: string | null = null): Promise<Required<Tokens>> {
    const sid = randomToken(18);
    const secret = randomToken();
    await this.sessions.create({
      _id: sid,
      userId: user._id,
      refreshTokenHash: sha256(secret),
      expiresAt: new Date(Date.now() + REFRESH_TTL_MS),
      ip: meta.ip,
      userAgent: meta.userAgent?.slice(0, 300),
      deviceId,
    });
    return { accessToken: this.signAccess(String(user._id), sid, user.sessionVersion), refreshToken: `${sid}.${secret}` };
  }

  private async revokeSession(sid: string, reason: string) {
    await this.sessions.updateOne({ _id: sid, revokedAt: null }, { $set: { revokedAt: new Date(), revokedReason: reason } });
  }

  private async idleLimitMs() {
    return (await this.settings.get()).security.idleLogoutHours * 60 * MIN;
  }

  /** Verifica el access token y el estado actual del usuario y la sesión (lo usan el guard y el websocket). */
  async authenticate(token: string): Promise<Authenticated> {
    let payload: AccessPayload;
    try {
      payload = jwt.verify(token, Buffer.from(config().JWT_SECRET, 'base64'), { algorithms: ['HS256'] }) as AccessPayload;
    } catch {
      throw unauthorized('Tu sesión venció. Volvé a iniciar sesión.');
    }
    const info = await this.usersService.authInfo(payload.sub);
    if (!info || !info.active || info.sessionVersion !== payload.ver) throw unauthorized();

    const session = await this.sessions.findById(payload.sid).lean();
    const now = Date.now();
    if (!session || session.revokedAt || session.expiresAt.getTime() < now || String(session.userId) !== payload.sub) {
      throw unauthorized();
    }
    if (now - session.lastUsedAt.getTime() > (await this.idleLimitMs())) {
      await this.revokeSession(session._id, 'inactividad');
      throw unauthorized('Tu sesión se cerró por inactividad. Volvé a iniciar sesión.');
    }
    if (now - session.lastUsedAt.getTime() > MIN) {
      await this.sessions.updateOne({ _id: session._id }, { $set: { lastUsedAt: new Date() } });
    }
    return {
      userId: payload.sub,
      sid: payload.sid,
      name: info.name,
      role: info.role,
      permissions: info.permissions,
      reauthAt: session.reauthAt ?? null,
      locked: !!session.lockedAt,
    };
  }

  static recentlyAuthenticated(a: Authenticated) {
    return !!a.reauthAt && Date.now() - a.reauthAt.getTime() < REAUTH_WINDOW_MS;
  }

  // ---------- Login y refresh ----------

  async login(email: string, password: string, meta: RequestMeta): Promise<Required<Tokens>> {
    limits.loginPerIp.hit(meta.ip);
    limits.loginPerAccount.hit(email);

    const user = await this.users.findOne({ email, role: op({ $ne: 'bot' }) });
    const fail = async (reason: string, userId?: string) => {
      await this.audit.record({ userId, ip: meta.ip }, { action: 'auth.login_failed', entity: 'user', entityId: userId, details: { reason } });
      throw new AppError('INVALID_CREDENTIALS', 401, INVALID_LOGIN);
    };

    if (!user || !user.passwordHash) {
      await dummyVerify(password);
      return fail('usuario inexistente');
    }
    const id = String(user._id);
    if (user.lockedUntil && user.lockedUntil > new Date()) {
      await dummyVerify(password);
      return fail('cuenta bloqueada', id);
    }
    if (!(await verifySecret(user.passwordHash, password))) {
      const fails = user.failedLogins + 1;
      if (fails >= LOCK_AFTER_FAILS) {
        // 16.6: 10 intentos fallidos seguidos → bloqueo de 15 minutos con aviso por email.
        await this.users.updateOne({ _id: user._id }, { $set: { failedLogins: 0, lockedUntil: new Date(Date.now() + LOCK_MS) } });
        await this.audit.record({ userId: id, ip: meta.ip }, { action: 'auth.account_locked', entity: 'user', entityId: id });
        // Aviso al admin (Inicio y email, según Configuración → Avisos).
        await notify(this.conn, await this.settings.get(), this.mail, 'security.account_locked', `Se bloqueó la cuenta de ${user.name}`, `Hubo ${LOCK_AFTER_FAILS} intentos seguidos con contraseña incorrecta en la cuenta de ${user.name} (${user.email}). Se bloqueó por 15 minutos; la podés desbloquear en Configuración → Usuarios y puestos.`).catch(() => undefined);
        this.mail.sendInBackground({
          to: user.email,
          subject: 'Bloqueamos tu cuenta por intentos fallidos',
          text: `Hola ${user.name}:\n\nHubo ${LOCK_AFTER_FAILS} intentos seguidos de entrar con tu cuenta y una contraseña incorrecta, así que la bloqueamos por 15 minutos.\n\nSi no fuiste vos, avisale al administrador y cambiá tu contraseña.\n\nNueva Era Dental`,
        });
      } else {
        await this.users.updateOne({ _id: user._id }, { $set: { failedLogins: fails } });
      }
      return fail('contraseña incorrecta', id);
    }
    if (!user.active) return fail('usuario desactivado', id);

    await this.users.updateOne(
      { _id: user._id },
      { $set: { failedLogins: 0, lockedUntil: null, pinFailed: 0, lastLoginAt: new Date() } },
    );
    limits.loginPerAccount.reset(email);
    const tokens = await this.createSession(user, meta);
    await this.audit.record({ userId: id, ip: meta.ip }, { action: 'auth.login', entity: 'user', entityId: id });
    return tokens;
  }

  /** Rotación del refresh token con detección de reuso (16.2). */
  async refresh(raw: unknown, meta: RequestMeta): Promise<Tokens> {
    const [sid, secret] = typeof raw === 'string' ? raw.split('.') : [];
    if (!sid || !secret) throw unauthorized();
    const session = await this.sessions.findById(sid).lean();
    if (!session || session.revokedAt || session.expiresAt < new Date()) throw unauthorized();

    const user = await this.users.findById(session.userId).lean();
    if (!user || !user.active) throw unauthorized();
    if (Date.now() - session.lastUsedAt.getTime() > (await this.idleLimitMs())) {
      await this.revokeSession(sid, 'inactividad');
      throw unauthorized('Tu sesión se cerró por inactividad. Volvé a iniciar sesión.');
    }

    const hash = sha256(secret);
    const access = () => this.signAccess(String(user._id), sid, user.sessionVersion);

    if (safeEqual(hash, session.refreshTokenHash)) {
      const next = randomToken();
      const r = await this.sessions.updateOne(
        { _id: sid, refreshTokenHash: hash, revokedAt: null },
        { $set: { refreshTokenHash: sha256(next), prevRefreshTokenHash: hash, rotatedAt: new Date() } },
      );
      if (r.modifiedCount === 1) return { accessToken: access(), refreshToken: `${sid}.${next}` };
      return this.refresh(raw, meta); // otra pestaña rotó justo ahora: entra por la gracia
    }
    const graceOk =
      !!session.prevRefreshTokenHash &&
      safeEqual(hash, session.prevRefreshTokenHash) &&
      !!session.rotatedAt &&
      Date.now() - session.rotatedAt.getTime() < ROTATION_GRACE_MS;
    if (graceOk) return { accessToken: access() };

    // Token ya rotado: posible robo. Se revoca toda la familia (la sesión) y se registra.
    await this.revokeSession(sid, 'reuso de refresh token');
    await this.audit.record(
      { userId: String(user._id), ip: meta.ip },
      { action: 'auth.refresh_reuse', entity: 'session', entityId: sid, details: { userAgent: meta.userAgent } },
    );
    this.log.warn(`Reuso de refresh token detectado (sesión revocada)`);
    throw unauthorized();
  }

  async logout(raw: unknown, meta: RequestMeta) {
    const [sid] = typeof raw === 'string' ? raw.split('.') : [];
    if (!sid) return;
    const session = await this.sessions.findById(sid).lean();
    if (!session) return;
    await this.revokeSession(sid, 'logout');
    await this.audit.record({ userId: String(session.userId), ip: meta.ip }, { action: 'auth.logout', entity: 'session', entityId: sid });
  }

  async logoutAll(auth: AuthContext, meta: RequestMeta) {
    await withTransaction(this.conn, async (session) => {
      await this.users.updateOne({ _id: auth.userId }, { $inc: { sessionVersion: 1 } }, { session });
      await this.usersService.revokeAllSessions(auth.userId, 'cerrar todas', undefined, session);
      await this.audit.record({ userId: auth.userId, ip: meta.ip }, { action: 'auth.logout_all', entity: 'user', entityId: auth.userId }, session);
    });
    this.usersService.invalidate(auth.userId);
  }

  // ---------- Reconfirmación y bloqueo de pantalla ----------

  async reauth(auth: AuthContext, password: string, meta: RequestMeta) {
    limits.loginPerAccount.hit(`reauth:${auth.userId}`);
    const user = await this.users.findById(auth.userId).lean();
    if (!user?.passwordHash || !(await verifySecret(user.passwordHash, password))) {
      await this.audit.record({ userId: auth.userId, ip: meta.ip }, { action: 'auth.reauth_failed', entity: 'user', entityId: auth.userId });
      throw new AppError('INVALID_CREDENTIALS', 401, 'La contraseña no es correcta');
    }
    limits.loginPerAccount.reset(`reauth:${auth.userId}`);
    await this.sessions.updateOne({ _id: auth.sid }, { $set: { reauthAt: new Date(), lockedAt: null, lastUsedAt: new Date() } });
  }

  async lock(auth: AuthContext) {
    await this.sessions.updateOne({ _id: auth.sid }, { $set: { lockedAt: new Date() } });
  }

  // ---------- Contraseñas ----------

  async changePassword(auth: AuthContext, current: string, next: string, meta: RequestMeta): Promise<Tokens> {
    limits.loginPerAccount.hit(`change:${auth.userId}`);
    const user = await this.users.findById(auth.userId);
    if (!user?.passwordHash || !(await verifySecret(user.passwordHash, current))) {
      throw new AppError('INVALID_CREDENTIALS', 401, 'La contraseña actual no es correcta');
    }
    assertStrongPassword(next, [user.email.split('@')[0]!, user.name]);
    const passwordHash = await hashSecret(next);
    await withTransaction(this.conn, async (session) => {
      user.passwordHash = passwordHash;
      user.passwordChangedAt = new Date();
      user.sessionVersion += 1;
      await user.save({ session });
      // 16.1: cierra las demás sesiones; la actual sigue con un token nuevo.
      await this.usersService.revokeAllSessions(auth.userId, 'cambio de contraseña', auth.sid, session);
      await this.audit.record({ userId: auth.userId, ip: meta.ip }, { action: 'auth.password_change', entity: 'user', entityId: auth.userId }, session);
    });
    this.usersService.invalidate(auth.userId);
    return { accessToken: this.signAccess(auth.userId, auth.sid, user.sessionVersion) };
  }

  /** Siempre responde igual, exista o no el email (16.1). */
  async forgotPassword(email: string, meta: RequestMeta) {
    limits.forgotPassword.hit(`${meta.ip}|${email}`);
    const user = await this.users.findOne({ email, active: true, role: op({ $ne: 'bot' }) }).lean();
    if (!user) return;
    const token = randomToken();
    await this.resets.create({ userId: user._id, tokenHash: sha256(token), expiresAt: new Date(Date.now() + RESET_TTL_MS) });
    await this.audit.record({ userId: String(user._id), ip: meta.ip }, { action: 'auth.password_reset_requested', entity: 'user', entityId: String(user._id) });
    this.mail.sendInBackground({
      to: user.email,
      subject: 'Restablecer tu contraseña',
      text: `Hola ${user.name}:\n\nPara elegir una contraseña nueva entrá a este enlace (vence en 30 minutos y sirve una sola vez):\n\n${config().APP_URL}/restablecer#token=${token}\n\nSi no lo pediste, ignorá este email.\n\nNueva Era Dental`,
    });
  }

  async resetPassword(token: string, password: string, meta: RequestMeta) {
    const reset = await this.resets.findOne({ tokenHash: sha256(token), usedAt: null, expiresAt: op({ $gt: new Date() }) }).lean();
    if (!reset) throw new AppError('INVALID_TOKEN', 400, 'El enlace no es válido o ya venció. Pedí uno nuevo.');
    const user = await this.users.findById(reset.userId);
    if (!user || !user.active) throw new AppError('INVALID_TOKEN', 400, 'El enlace no es válido o ya venció. Pedí uno nuevo.');
    assertStrongPassword(password, [user.email.split('@')[0]!, user.name]);
    const passwordHash = await hashSecret(password);
    await withTransaction(this.conn, async (session) => {
      const used = await this.resets.updateOne({ _id: reset._id, usedAt: null }, { $set: { usedAt: new Date() } }, { session });
      if (!used.modifiedCount) throw new AppError('INVALID_TOKEN', 400, 'El enlace ya se usó.');
      user.passwordHash = passwordHash;
      user.passwordChangedAt = new Date();
      user.sessionVersion += 1;
      user.failedLogins = 0;
      user.lockedUntil = null;
      await user.save({ session });
      await this.usersService.revokeAllSessions(String(user._id), 'restablecimiento de contraseña', undefined, session);
      await this.audit.record({ userId: String(user._id), ip: meta.ip }, { action: 'auth.password_reset', entity: 'user', entityId: String(user._id) }, session);
    });
    this.usersService.invalidate(String(user._id));
  }

  // ---------- Invitaciones (16.1) ----------

  async invite(input: { name: string; email: string; role: (typeof HUMAN_ROLES)[number] }, actor: Actor) {
    if (await this.users.exists({ email: input.email })) {
      throw new AppError('VALIDATION_ERROR', 409, 'Ya existe un usuario con ese email');
    }
    const token = randomToken();
    const expiresAt = new Date(Date.now() + INVITE_TTL_MS);
    const inv = await withTransaction(this.conn, async (session) => {
      await this.invitations.deleteMany({ email: input.email, acceptedAt: null }, { session });
      const [doc] = await this.invitations.create(
        [{ ...input, tokenHash: sha256(token), expiresAt, invitedBy: actor.userId }],
        { session },
      );
      await this.audit.record(actor, { action: 'user.invite', entity: 'invitation', entityId: String(doc!._id), after: input }, session);
      return doc!;
    });
    await this.mail.send({
      to: input.email,
      subject: 'Te invitaron al sistema de Nueva Era Dental',
      text: `Hola ${input.name}:\n\nTe crearon un usuario en el sistema de Nueva Era Dental. Para elegir tu contraseña y entrar, abrí este enlace (vence en 48 horas y sirve una sola vez):\n\n${config().APP_URL}/invitacion#token=${token}\n\nNueva Era Dental`,
    });
    return { id: String(inv._id), email: input.email, role: input.role, expiresAt };
  }

  listInvitations() {
    return this.invitations
      .find({ acceptedAt: null, expiresAt: op({ $gt: new Date() }) }, { tokenHash: 0 })
      .sort({ createdAt: -1 })
      .lean();
  }

  async cancelInvitation(id: string, actor: Actor) {
    if (!isValidObjectId(id)) return;
    const r = await this.invitations.deleteOne({ _id: id, acceptedAt: null });
    if (r.deletedCount) await this.audit.record(actor, { action: 'user.invite_cancel', entity: 'invitation', entityId: id });
  }

  async acceptInvitation(token: string, password: string, name: string | undefined, meta: RequestMeta): Promise<Required<Tokens>> {
    const inv = await this.invitations
      .findOne({ tokenHash: sha256(token), acceptedAt: null, expiresAt: op({ $gt: new Date() }) })
      .lean<{ _id: unknown; email: string; name: string; role: UserDoc['role']; invitedBy: Types.ObjectId }>();
    if (!inv) throw new AppError('INVALID_TOKEN', 400, 'La invitación no es válida o ya venció. Pedile una nueva al administrador.');
    assertStrongPassword(password, [inv.email.split('@')[0]!, name ?? inv.name]);
    const passwordHash = await hashSecret(password);
    const user = await withTransaction(this.conn, async (session) => {
      const used = await this.invitations.updateOne({ _id: inv._id, acceptedAt: null }, { $set: { acceptedAt: new Date() } }, { session });
      if (!used.modifiedCount) throw new AppError('INVALID_TOKEN', 400, 'La invitación ya se usó.');
      const [u] = await this.users.create(
        [{ name: name ?? inv.name, email: inv.email, role: inv.role, passwordHash, passwordChangedAt: new Date(), createdBy: inv.invitedBy, lastLoginAt: new Date() }],
        { session },
      );
      await this.audit.record({ userId: String(u!._id), ip: meta.ip }, { action: 'user.invite_accept', entity: 'user', entityId: String(u!._id), after: { email: inv.email, role: inv.role } }, session);
      return u!;
    });
    return this.createSession(user.toObject(), meta);
  }

  // ---------- PIN y puestos compartidos (16.4) ----------

  async setPin(auth: AuthContext, pin: string, meta: RequestMeta) {
    await this.users.updateOne({ _id: auth.userId }, { $set: { pinHash: await hashSecret(pin), pinFailed: 0 } });
    await this.audit.record({ userId: auth.userId, ip: meta.ip }, { action: 'auth.pin_change', entity: 'user', entityId: auth.userId });
  }

  private async requireDevice(cookie: unknown) {
    const device = await this.settings.verifyDevice(cookie);
    if (!device) throw new AppError('FORBIDDEN', 403, 'Esta computadora no está registrada como puesto compartido');
    return device;
  }

  async pinUsers(deviceCookie: unknown) {
    await this.requireDevice(deviceCookie);
    const users = await this.users.find({ active: true, pinHash: op({ $ne: null }), role: op({ $ne: 'bot' }) }).sort({ name: 1 }).lean();
    return users.map((u) => ({ id: String(u._id), name: u.name, role: u.role, uiAccent: u.uiAccent }));
  }

  async pinSwitch(deviceCookie: unknown, userId: string, pin: string, currentRefresh: unknown, meta: RequestMeta) {
    limits.pinPerIp.hit(meta.ip);
    const device = await this.requireDevice(deviceCookie);
    const user = isValidObjectId(userId) ? await this.users.findById(userId) : null;
    const invalid = new AppError('INVALID_CREDENTIALS', 401, 'PIN incorrecto');
    if (!user || !user.active || !user.pinHash || (user.lockedUntil && user.lockedUntil > new Date())) throw invalid;
    if (user.pinFailed >= PIN_MAX_FAILS) {
      throw new AppError('ACCOUNT_LOCKED', 401, 'El PIN quedó bloqueado por intentos fallidos. Entrá con tu contraseña.');
    }
    if (!(await verifySecret(user.pinHash, pin))) {
      user.pinFailed += 1;
      await this.users.updateOne({ _id: user._id }, { $inc: { pinFailed: 1 } });
      await this.audit.record({ userId: String(user._id), ip: meta.ip }, { action: 'auth.pin_failed', entity: 'user', entityId: String(user._id), details: { device: device.name } });
      throw user.pinFailed >= PIN_MAX_FAILS
        ? new AppError('ACCOUNT_LOCKED', 401, 'El PIN quedó bloqueado por intentos fallidos. Entrá con tu contraseña.')
        : invalid;
    }
    await this.users.updateOne({ _id: user._id }, { $set: { pinFailed: 0, lastLoginAt: new Date() } });
    // Sale el usuario anterior de este puesto.
    const [prevSid] = typeof currentRefresh === 'string' ? currentRefresh.split('.') : [];
    if (prevSid) await this.revokeSession(prevSid, 'cambio de usuario en puesto');
    const tokens = await this.createSession(user.toObject(), meta, device.id);
    await this.audit.record({ userId: String(user._id), ip: meta.ip }, { action: 'auth.pin_switch', entity: 'user', entityId: String(user._id), details: { device: device.name } });
    return tokens;
  }

  // ---------- Cuenta propia ----------

  async me(auth: Authenticated) {
    const user = await this.users.findById(auth.userId).lean().orFail();
    return { ...publicUser(user), effectivePermissions: auth.permissions, locked: auth.locked };
  }

  async mySessions(auth: AuthContext) {
    const list = await this.sessions
      .find({ userId: auth.userId, revokedAt: null, expiresAt: op({ $gt: new Date() }) })
      .sort({ lastUsedAt: -1 })
      .lean();
    return list.map((s) => ({
      id: s._id,
      current: s._id === auth.sid,
      createdAt: s.createdAt,
      lastUsedAt: s.lastUsedAt,
      ip: s.ip,
      userAgent: s.userAgent,
      sharedStation: !!s.deviceId,
    }));
  }

  async revokeMySession(auth: AuthContext, sid: string, meta: RequestMeta) {
    const r = await this.sessions.updateOne(
      { _id: sid, userId: auth.userId, revokedAt: null },
      { $set: { revokedAt: new Date(), revokedReason: 'cerrada por el usuario' } },
    );
    if (r.modifiedCount) {
      await this.audit.record({ userId: auth.userId, ip: meta.ip }, { action: 'auth.session_revoke', entity: 'session', entityId: sid });
    }
  }
}
