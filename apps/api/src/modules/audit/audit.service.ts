import { Injectable } from '@nestjs/common';
import { op } from '../../common/db';
import { InjectConnection } from '@nestjs/mongoose';
import { Schema, Types, type ClientSession, type Connection, type Model } from 'mongoose';

// 5.20 y 16.9. Solo inserción: vive en la base `<db>_audit`, donde el usuario `app` solo tiene find + insert.
export interface AuditEntry {
  at: Date;
  userId?: Types.ObjectId | null;
  action: string;
  entity?: string;
  entityId?: string;
  before?: unknown;
  after?: unknown;
  details?: unknown;
  ip?: string;
}

export const auditSchema = new Schema<AuditEntry>(
  {
    at: { type: Date, required: true, default: () => new Date() },
    userId: { type: Schema.Types.ObjectId, default: null },
    action: { type: String, required: true },
    entity: String,
    entityId: String,
    before: Schema.Types.Mixed,
    after: Schema.Types.Mixed,
    details: Schema.Types.Mixed,
    ip: String,
  },
  { versionKey: false, minimize: false },
);
auditSchema.index({ at: -1 });
auditSchema.index({ userId: 1, at: -1 });
auditSchema.index({ action: 1, at: -1 });
auditSchema.index({ entity: 1, entityId: 1, at: -1 });

export const auditDbName = (conn: Connection) => `${conn.name}_audit`;
export const auditModel = (conn: Connection): Model<AuditEntry> => {
  const db = conn.useDb(auditDbName(conn), { useCache: true });
  return (db.models.AuditLog as Model<AuditEntry> | undefined) ?? (db.model('AuditLog', auditSchema, 'auditLog') as unknown as Model<AuditEntry>);
};

export interface Actor {
  userId?: string | null;
  ip?: string;
}

export interface AuditFilter {
  userId?: string;
  action?: string;
  entity?: string;
  entityId?: string;
  from?: Date;
  to?: Date;
  limit?: number;
}

@Injectable()
export class AuditService {
  readonly model: Model<AuditEntry>;

  constructor(@InjectConnection() conn: Connection) {
    this.model = auditModel(conn);
  }

  async record(
    actor: Actor,
    entry: Omit<AuditEntry, 'at' | 'userId' | 'ip'>,
    session?: ClientSession,
  ): Promise<void> {
    await this.model.create(
      [{ ...entry, at: new Date(), userId: actor.userId ? new Types.ObjectId(actor.userId) : null, ip: actor.ip }],
      { session },
    );
  }

  find(f: AuditFilter) {
    const q: Record<string, unknown> = {};
    if (f.userId) q.userId = new Types.ObjectId(f.userId);
    if (f.action) q.action = f.action;
    if (f.entity) q.entity = f.entity;
    if (f.entityId) q.entityId = f.entityId;
    if (f.from || f.to) q.at = op({ ...(f.from && { $gte: f.from }), ...(f.to && { $lte: f.to }) });
    return this.model
      .find(q)
      .sort({ at: -1 })
      .limit(Math.min(f.limit ?? 100, 500))
      .lean();
  }
}
