import { Injectable } from '@nestjs/common';
import { op } from '../../common/db';
import { InjectConnection, InjectModel } from '@nestjs/mongoose';
import { effectivePermissions, type Permission, type Role, type userPatchSchema } from '@ned/shared';
import { isValidObjectId, Types, type ClientSession, type Connection, type Model } from 'mongoose';
import type { z } from 'zod';
import { AppError, notFound } from '../../common/errors';
import { withTransaction } from '../../common/transaction';
import { AuditService, type Actor } from '../audit/audit.service';
import { publicUser, type SessionDoc, type UserDoc } from '../users/models';

export interface UserAuthInfo {
  name: string;
  role: Role;
  active: boolean;
  sessionVersion: number;
  permissions: Permission[];
}

const CACHE_MS = 60_000;

@Injectable()
export class UsersService {
  // 16.3: permisos resueltos en el servidor, con caché de 60 s invalidada al cambiarlos.
  private readonly cache = new Map<string, { at: number; info: UserAuthInfo | null }>();

  constructor(
    @InjectModel('User') readonly users: Model<UserDoc>,
    @InjectModel('Session') readonly sessions: Model<SessionDoc>,
    @InjectConnection() private readonly conn: Connection,
    private readonly audit: AuditService,
  ) {}

  invalidate(userId: string) {
    this.cache.delete(userId);
  }

  async authInfo(userId: string): Promise<UserAuthInfo | null> {
    const hit = this.cache.get(userId);
    if (hit && Date.now() - hit.at < CACHE_MS) return hit.info;
    const u = isValidObjectId(userId) ? await this.users.findById(userId).lean() : null;
    const info = u
      ? {
          name: u.name,
          role: u.role,
          active: u.active,
          sessionVersion: u.sessionVersion,
          permissions: effectivePermissions(u.role, u.permissions),
        }
      : null;
    this.cache.set(userId, { at: Date.now(), info });
    return info;
  }

  async list() {
    const users = await this.users.find({ role: op({ $ne: 'bot' }) }).sort({ name: 1 }).lean();
    return users.map(publicUser);
  }

  async revokeAllSessions(userId: string, reason: string, exceptSid?: string, session?: ClientSession) {
    await this.sessions.updateMany(
      { userId, revokedAt: null, ...(exceptSid && { _id: op({ $ne: exceptSid }) }) },
      { $set: { revokedAt: new Date(), revokedReason: reason } },
      { session },
    );
  }

  async update(id: string, patch: z.infer<typeof userPatchSchema>, actor: Actor) {
    if (!isValidObjectId(id)) throw notFound('No existe ese usuario');
    if (id === actor.userId && (patch.active === false || (patch.role && patch.role !== 'admin'))) {
      throw new AppError('FORBIDDEN', 403, 'No podés desactivarte ni quitarte el rol de administración a vos mismo');
    }
    const result = await withTransaction(this.conn, async (session) => {
      const user = await this.users.findById(id).session(session);
      if (!user || user.role === 'bot') throw notFound('No existe ese usuario');
      const before = { name: user.name, role: user.role, permissions: [...user.permissions], active: user.active };

      if (patch.name !== undefined) user.name = patch.name;
      if (patch.role !== undefined) user.role = patch.role;
      if (patch.permissions !== undefined) user.permissions = patch.permissions;
      if (patch.active !== undefined) user.active = patch.active;
      user.updatedBy = actor.userId ? new Types.ObjectId(actor.userId) : null;

      // Que siempre quede al menos un admin activo.
      if (before.role === 'admin' && (user.role !== 'admin' || !user.active)) {
        const admins = await this.users.countDocuments({ role: 'admin', active: true, _id: op({ $ne: user._id }) }).session(session);
        if (admins === 0) throw new AppError('FORBIDDEN', 403, 'Tiene que quedar al menos un usuario de administración activo');
      }

      const deactivated = before.active && !user.active;
      if (deactivated) {
        // 16.1: desactivar revoca todas las sesiones al instante.
        user.sessionVersion += 1;
        await this.revokeAllSessions(id, 'usuario desactivado', undefined, session);
      }
      await user.save({ session });
      const after = { name: user.name, role: user.role, permissions: [...user.permissions], active: user.active };
      await this.audit.record(actor, { action: 'user.update', entity: 'user', entityId: id, before, after }, session);
      return user.toObject();
    });
    this.invalidate(id);
    return publicUser(result);
  }

  async unlock(id: string, actor: Actor) {
    const r = await this.users.updateOne(
      { _id: id, role: op({ $ne: 'bot' }) },
      { $set: { lockedUntil: null, failedLogins: 0, pinFailed: 0 } },
    );
    if (!r.matchedCount) throw notFound('No existe ese usuario');
    await this.audit.record(actor, { action: 'user.unlock', entity: 'user', entityId: id });
  }

  async revokeSessions(id: string, actor: Actor) {
    await withTransaction(this.conn, async (session) => {
      const r = await this.users.updateOne({ _id: id }, { $inc: { sessionVersion: 1 } }, { session });
      if (!r.matchedCount) throw notFound('No existe ese usuario');
      await this.revokeAllSessions(id, 'cerradas por administración', undefined, session);
      await this.audit.record(actor, { action: 'user.revoke_sessions', entity: 'user', entityId: id }, session);
    });
    this.invalidate(id);
  }
}
