import { HUMAN_ROLES, ROLES, UI_ACCENTS, UI_FONT_SIZES, UI_THEMES, type Role, type UiAccent, type UiFontSize, type UiTheme } from '@ned/shared';
import { Schema, Types, type InferSchemaType } from 'mongoose';

const audit = {
  createdBy: { type: Schema.Types.ObjectId, default: null },
  updatedBy: { type: Schema.Types.ObjectId, default: null },
};

// 5.1
export interface UserDoc {
  _id: Types.ObjectId;
  name: string;
  email: string;
  passwordHash: string | null;
  role: Role;
  permissions: string[];
  active: boolean;
  sessionVersion: number;
  pinHash: string | null;
  pinFailed: number;
  failedLogins: number;
  lockedUntil: Date | null;
  passwordChangedAt: Date | null;
  lastLoginAt: Date | null;
  uiAccent: UiAccent;
  uiTheme: UiTheme;
  uiFontSize: UiFontSize;
  example: boolean;
  createdBy: Types.ObjectId | null;
  updatedBy: Types.ObjectId | null;
  createdAt: Date;
  updatedAt: Date;
}

export const userSchema = new Schema<UserDoc>(
  {
    name: { type: String, required: true, trim: true },
    email: { type: String, required: true, unique: true, lowercase: true, trim: true },
    passwordHash: { type: String, default: null },
    role: { type: String, enum: ROLES, required: true },
    permissions: { type: [String], default: [] },
    active: { type: Boolean, default: true },
    sessionVersion: { type: Number, default: 0 },
    pinHash: { type: String, default: null },
    pinFailed: { type: Number, default: 0 },
    failedLogins: { type: Number, default: 0 },
    lockedUntil: { type: Date, default: null },
    passwordChangedAt: { type: Date, default: null },
    lastLoginAt: { type: Date, default: null },
    uiAccent: { type: String, enum: UI_ACCENTS, default: 'petroleo' },
    uiTheme: { type: String, enum: UI_THEMES, default: 'system' },
    uiFontSize: { type: String, enum: UI_FONT_SIZES, default: 'normal' },
    example: { type: Boolean, default: false },
    ...audit,
  },
  { timestamps: true, optimisticConcurrency: true },
);

/** Lo que se puede mostrar de un usuario. Nunca hashes ni contadores internos. */
export const publicUser = (u: UserDoc) => ({
  id: String(u._id),
  name: u.name,
  email: u.email,
  role: u.role,
  permissions: u.permissions,
  active: u.active,
  locked: !!u.lockedUntil && u.lockedUntil > new Date(),
  hasPin: !!u.pinHash,
  lastLoginAt: u.lastLoginAt,
  uiAccent: u.uiAccent,
  uiTheme: u.uiTheme,
  uiFontSize: u.uiFontSize ?? 'normal',
});

// 5.1.b — una sesión por familia de refresh tokens: el _id (sid) es la familia.
export const sessionSchema = new Schema(
  {
    _id: { type: String, required: true },
    userId: { type: Schema.Types.ObjectId, required: true, index: true },
    refreshTokenHash: { type: String, required: true },
    prevRefreshTokenHash: { type: String, default: null },
    rotatedAt: { type: Date, default: null },
    createdAt: { type: Date, default: () => new Date() },
    lastUsedAt: { type: Date, default: () => new Date() },
    expiresAt: { type: Date, required: true },
    reauthAt: { type: Date, default: null },
    lockedAt: { type: Date, default: null },
    ip: String,
    userAgent: String,
    deviceId: { type: String, default: null },
    revokedAt: { type: Date, default: null },
    revokedReason: { type: String, default: null },
  },
  { versionKey: false },
);
sessionSchema.index({ expiresAt: 1 }, { expireAfterSeconds: 0 });
export type SessionDoc = InferSchemaType<typeof sessionSchema>;

export const invitationSchema = new Schema(
  {
    email: { type: String, required: true, lowercase: true },
    name: { type: String, required: true },
    role: { type: String, enum: HUMAN_ROLES, required: true },
    tokenHash: { type: String, required: true, unique: true },
    expiresAt: { type: Date, required: true },
    invitedBy: { type: Schema.Types.ObjectId, required: true },
    acceptedAt: { type: Date, default: null },
  },
  { timestamps: true },
);
invitationSchema.index({ expiresAt: 1 }, { expireAfterSeconds: 0 });

export const passwordResetSchema = new Schema(
  {
    userId: { type: Schema.Types.ObjectId, required: true },
    tokenHash: { type: String, required: true, unique: true },
    expiresAt: { type: Date, required: true },
    usedAt: { type: Date, default: null },
  },
  { timestamps: true, collection: 'passwordResets' },
);
passwordResetSchema.index({ expiresAt: 1 }, { expireAfterSeconds: 0 });

export const MODELS = {
  User: userSchema,
  Session: sessionSchema,
  Invitation: invitationSchema,
  PasswordReset: passwordResetSchema,
} as const;
