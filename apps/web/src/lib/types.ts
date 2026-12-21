import type { Permission, Role, UiAccent, UiFontSize, UiTheme } from '@ned/shared';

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
  uiFontSize: UiFontSize;
  lastLoginAt: string | null;
}

export interface PublicSettings {
  version: number;
  business: { name: string };
  security: { idleLogoutHours: number; screenLockMinutes: number };
  logoUrl: string | null;
  orderPaymentMethods: { key: string; label: string }[];
  limits: { maxDiscountPct: number };
  allowBelowCost: boolean;
  quotes: { defaultValidityDays: number };
  delivery: DeliverySettings;
  posPaymentMethods: { key: string; label: string }[];
  barcodeScanner: { suffix: string; minLength: number };
  cfIdentificationThresholdCents: number | null;
  circuloSurcharges: Record<string, number>;
}

export interface DeliverySettings {
  slots: { label: string; from: string; to: string }[];
  weekdays: string[];
  defaultCapacity: number;
  lateToleranceMin: number;
  defaultDriverUserId: string | null;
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
