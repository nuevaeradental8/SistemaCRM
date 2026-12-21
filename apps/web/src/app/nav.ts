import type { Permission } from '@ned/shared';
import type { IconName } from '../components/icons';

export interface Tab {
  to: string;
  label: string;
}

export interface Section {
  id: string;
  label: string;
  to: string;
  /** Alcanza con tener alguno. Vacío = todos. */
  anyOf: Permission[];
  tabs?: Tab[];
  /** Etapa en la que se construye (para las pantallas que todavía no existen). */
  stage?: number;
  icon?: IconName;
}

// 12.1 Navegación: 6 secciones + pestañas (más Inicio y Clientes).
export const SECTIONS: Section[] = [
  { id: 'inicio', label: 'Inicio', to: '/inicio', anyOf: [], icon: 'inicio', stage: 9 },
  {
    id: 'pedidos',
    label: 'Pedidos',
    to: '/pedidos',
    anyOf: ['orders.create', 'orders.confirm', 'orders.deliver'],
    icon: 'pedidos',
    tabs: [
      { to: '/pedidos', label: 'Tablero y entregas' },
      { to: '/pedidos/presupuestos', label: 'Presupuestos' },
    ],
  },
  { id: 'whatsapp', label: 'WhatsApp', to: '/whatsapp', anyOf: ['whatsapp.reply'], tabs: [{ to: '/whatsapp', label: 'Conversaciones' }] },
  { id: 'mostrador', label: 'Mostrador', to: '/mostrador', anyOf: ['pos.sell'], icon: 'mostrador', stage: 5, tabs: [{ to: '/mostrador', label: 'Venta y caja' }] },
  {
    id: 'inventario',
    label: 'Inventario',
    to: '/inventario/productos',
    anyOf: ['products.edit', 'prices.edit', 'purchasing.manage', 'orders.create'],
    stage: 2,
    tabs: [
      { to: '/inventario/productos', label: 'Productos' },
      { to: '/inventario/reposicion', label: 'Reposición y compras' },
      { to: '/inventario/distribuidores', label: 'Distribuidores' },
    ],
  },
  {
    id: 'facturacion',
    label: 'Facturación y cobros',
    to: '/facturacion/remitos',
    anyOf: ['invoices.issue', 'payments.register'],
    stage: 5,
    tabs: [
      { to: '/facturacion/remitos', label: 'Remitos y facturas' },
      { to: '/facturacion/manual', label: 'Factura manual y ajustes' },
      { to: '/facturacion/cobranzas', label: 'Cobranzas' },
    ],
  },
  { id: 'clientes', label: 'Clientes', to: '/clientes', anyOf: ['customers.view'], icon: 'clientes', stage: 3 },
];

// 7.11: cada etapa suma su pestaña (Inventario en la 2, Ventas en la 3, Reparto en la 4, ARCA en la 6, Agente en la 8, Datos en la 10).
export const SETTINGS_TABS: Tab[] = [
  { to: '/configuracion/negocio', label: 'Negocio y comprobantes' },
  { to: '/configuracion/arca', label: 'ARCA' },
  { to: '/configuracion/ventas', label: 'Ventas y cobros' },
  { to: '/configuracion/reparto', label: 'Reparto' },
  { to: '/configuracion/usuarios', label: 'Usuarios y puestos' },
  { to: '/configuracion/inventario', label: 'Inventario' },
  { to: '/configuracion/avisos', label: 'Avisos' },
  { to: '/configuracion/agente', label: 'Agente e integraciones' },
  { to: '/configuracion/auditoria', label: 'Auditoría' },
  { to: '/configuracion/datos', label: 'Datos y sistema' },
];

export const can = (perms: readonly string[], anyOf: readonly string[]) => anyOf.length === 0 || anyOf.some((p) => perms.includes(p));

export function sectionFor(pathname: string): Section | { id: string; label: string; tabs?: Tab[] } {
  if (pathname.startsWith('/configuracion')) return { id: 'configuracion', label: 'Configuración', tabs: SETTINGS_TABS };
  if (pathname.startsWith('/cuenta')) return { id: 'cuenta', label: 'Mi cuenta' };
  if (pathname.startsWith('/tandas')) return { id: 'tandas', label: 'Mi tanda' };
  return SECTIONS.find((s) => pathname === s.to || pathname.startsWith(`/${s.to.split('/')[1]}`)) ?? SECTIONS[0]!;
}
