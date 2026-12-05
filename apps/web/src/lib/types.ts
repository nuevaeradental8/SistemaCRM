import type { Permission, Role, UiAccent, UiTheme } from '@ned/shared';

export interface Me {
  id: string;
  name: string;
  email: string;
  role: Role;
  permissions: string[];
  effectivePermissions: Permission[];
  active: boolean;
  locked: boolean;
  hasPin: boolean;
  uiAccent: UiAccent;
  uiTheme: UiTheme;
  lastLoginAt: string | null;
}

export interface PublicSettings {
  version: number;
  business: { name: string };
  security: { idleLogoutHours: number; screenLockMinutes: number };
  logoUrl: string | null;
}

export interface UserRow {
  id: string;
  name: string;
  email: string;
  role: Role;
  permissions: string[];
  active: boolean;
  locked: boolean;
  hasPin: boolean;
  lastLoginAt: string | null;
}

export interface AuditEntry {
  _id: string;
  at: string;
  userId: string | null;
  action: string;
  entity?: string;
  entityId?: string;
  before?: unknown;
  after?: unknown;
}
