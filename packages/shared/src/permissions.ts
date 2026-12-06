// Matriz de permisos inicial (16.3). Los roles son conjuntos de permisos; cada usuario puede sumar
// permisos extra o quitar alguno del rol con el prefijo "-" (5.1 `permissions`).

export const ROLES = ['admin', 'ventas', 'deposito', 'reparto', 'bot'] as const;
export type Role = (typeof ROLES)[number];
export const HUMAN_ROLES = ['admin', 'ventas', 'deposito', 'reparto'] as const satisfies readonly Role[];

export const ROLE_LABELS: Record<Role, string> = {
  admin: 'Administración',
  ventas: 'Ventas',
  deposito: 'Depósito',
  reparto: 'Reparto',
  bot: 'Agente de WhatsApp',
};

export const PERMISSIONS = [
  'users.manage',
  'settings.manage',
  'audit.view',
  'exports.run',
  'backups.run',
  'backups.download',
  'prices.edit',
  'prices.bulkUpdate',
  'catalog.import',
  'products.edit',
  'stock.adjust',
  'orders.create',
  'orders.edit',
  'quotes.manage',
  'orders.confirm',
  'orders.dispatch',
  'orders.deliver',
  'pos.sell',
  'lines.priceOverride',
  /** Descuento por encima de settings.limits.maxDiscountPct o precio bajo costo (7.1). Solo admin. */
  'lines.priceOverrideUnlimited',
  'customers.view',
  'customers.edit',
  'credit.override',
  'invoices.issue',
  'payments.register',
  'account.adjust',
  'returns.create',
  'imports.run',
  'documents.void',
  'purchasing.manage',
  'goodsReceipts.create',
  'whatsapp.reply',
  'whatsapp.takeover',
  'settings.agent',
  'reports.view',
] as const;
export type Permission = (typeof PERMISSIONS)[number];

const VENTAS: Permission[] = [
  'customers.view',
  'customers.edit',
  'orders.create',
  'orders.edit',
  'quotes.manage',
  'orders.confirm',
  'orders.dispatch',
  'pos.sell',
  'lines.priceOverride', // hasta settings.limits.maxDiscountPct — TODO(confirmar) el umbral (15.8)
  'invoices.issue',
  'payments.register',
  'account.adjust',
  'returns.create',
  'whatsapp.reply',
  'whatsapp.takeover',
  'reports.view',
];

const DEPOSITO: Permission[] = [
  'products.edit',
  'stock.adjust',
  'orders.confirm',
  'orders.dispatch',
  'orders.deliver',
  'purchasing.manage',
  'goodsReceipts.create',
];

export const ROLE_PERMISSIONS: Record<Role, readonly Permission[]> = {
  admin: PERMISSIONS,
  ventas: VENTAS,
  deposito: DEPOSITO,
  reparto: ['orders.deliver'], // solo sus tandas (regla por recurso, Etapa 4)
  bot: [], // usa solo las herramientas del agente (10.2), Etapa 8
};

export function isPermission(p: string): p is Permission {
  return (PERMISSIONS as readonly string[]).includes(p);
}

/** Permisos efectivos: los del rol, más los extra, menos los quitados ("-perm"). */
export function effectivePermissions(role: Role, overrides: readonly string[] = []): Permission[] {
  const set = new Set<Permission>(ROLE_PERMISSIONS[role]);
  for (const o of overrides) {
    const remove = o.startsWith('-');
    const p = remove ? o.slice(1) : o;
    if (!isPermission(p)) continue;
    if (remove) set.delete(p);
    else set.add(p);
  }
  return PERMISSIONS.filter((p) => set.has(p));
}
