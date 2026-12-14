import { useQuery, useQueryClient } from '@tanstack/react-query';
import { api } from '../../lib/api';
import type { PublicSettings } from '../../lib/types';

export interface Line {
  productId: string;
  variantId: string;
  sku: string;
  name: string;
  variantName: string;
  qty: number;
  unitPriceCents: number;
  listPriceCentsAtEntry: number;
  discountPct: number;
  vatRate: number;
  lineNetCents: number;
}

export interface Totals {
  grossCents: number;
  discountCents: number;
  netCents: number;
  vatCents: number;
  totalCents: number;
}

export interface Order {
  id: string;
  number: string;
  customerId: string;
  customer: { name: string; code: string; deliveryAddress: string; phone: string } | null;
  source: 'whatsapp' | 'manual' | 'pos';
  status: 'nuevo' | 'preparando' | 'en_tanda' | 'entregado' | 'anulado';
  items: Line[];
  discountPct: number;
  totals: Totals;
  payment: { method: string; installments: number | null };
  stockCommitted: boolean;
  creditOverride: { at: string; reason: string } | null;
  credit: { balance: number; total: number; limit: number; excess: number } | null;
  quoteId: string | null;
  /** Pedido tomado por el agente de WhatsApp: su conversación (null si se borró por antigüedad). */
  conversationId?: string | null;
  repeatOfOrderId: string | null;
  deliveryNote: string;
  delivery: {
    runId: string | null;
    departedAt: string | null;
    deliveredAt: string | null;
    receivedBy: string;
    windowFrom: string | null;
    windowTo: string | null;
    compliance: 'en_franja' | 'antes' | 'tarde' | null;
    lateMinutes: number;
    paymentId: string | null;
  };
  run: { id: string; date: string; windowFrom: string; windowTo: string; departedAt: string | null } | null;
  cancelled: { at: string; reason: string } | null;
  remitoId: string | null;
  createdAt: string;
  version: number;
}

export interface Run {
  id: string;
  date: string;
  windowFrom: string;
  windowTo: string;
  driverUserId: string | null;
  driverName: string | null;
  capacity: number;
  departedAt: string | null;
  pending: number;
  delivered: number;
  codPendingCents: number;
  orders: Order[];
  version: number;
}

export interface Quote {
  id: string;
  number: string;
  /** null: pedido por WhatsApp desde un número sin cliente (ver `contact`). */
  customerId: string | null;
  contact: { name: string; phone: string; conversationId: string | null } | null;
  customer: { name: string; code: string; cuit: string; ivaCondition: string; circulo: { member: boolean; license: string } } | null;
  status: 'borrador' | 'enviado' | 'aceptado' | 'rechazado' | 'vencido' | 'convertido';
  issuedAt: string;
  validUntil: string;
  items: Line[];
  discountPct: number;
  totals: Totals;
  priceListDate: string;
  stale: { currentTotalCents: number; diffPct: number } | null;
  orderId: string | null;
  orderNumber: string | null;
  sends: { channel: string; at: string; status: string }[];
  notes: string;
  events: { at: string; type: string; data?: Record<string, unknown> }[];
  version: number;
}

export interface QuoteSummary {
  open: number;
  acceptedWithoutOrder: number;
  openTotalCents: number;
  conversionPct: number;
  expired: number;
}

/** Lo que el editor necesita para arrancar: un pedido nuevo, editar uno, repetir uno o partir de un presupuesto. */
export interface Draft {
  kind: 'pedido' | 'presupuesto';
  editId?: string;
  editNumber?: string;
  version?: number;
  /** `prospect`: el presupuesto se pidió por WhatsApp sin cliente; al convertirlo se elige el cliente. */
  fromQuote?: { id: string; number: string; version: number; prospect?: string };
  /** Editar un presupuesto de un número sin cliente: el nombre del contacto. */
  prospect?: string;
  repeatOf?: { id: string; number: string };
  customerId?: string;
  items?: Pick<Line, 'productId' | 'variantId' | 'sku' | 'name' | 'variantName' | 'qty' | 'unitPriceCents' | 'listPriceCentsAtEntry' | 'discountPct' | 'vatRate'>[];
  discountPct?: number;
  payment?: { method: string; installments: number | null };
  deliveryNote?: string;
  notes?: string;
}

const params = (o: object) => new URLSearchParams(Object.entries(o).filter(([, v]) => v !== undefined && v !== '') as [string, string][]);

export const useOrders = (q: { customerId?: string; status?: string } = {}, enabled = true) =>
  useQuery({ queryKey: ['orders', q], queryFn: () => api<Order[]>(`/orders?${params(q)}`), enabled });
export const useRuns = () => useQuery({ queryKey: ['delivery-runs'], queryFn: () => api<Run[]>('/delivery-runs') });
export const useDrivers = (enabled = true) => useQuery({ queryKey: ['drivers'], queryFn: () => api<{ id: string; name: string; role: string }[]>('/delivery-runs/drivers'), enabled });
export const useQuotes = (q: { status?: string; customerId?: string } = {}, enabled = true) =>
  useQuery({ queryKey: ['quotes', q], queryFn: () => api<{ items: Quote[]; summary: QuoteSummary }>(`/quotes?${params(q)}`), enabled });
export const usePublicSettings = () => useQuery({ queryKey: ['settings-public'], queryFn: () => api<PublicSettings>('/settings/public') });

/** Refresca lo que depende de pedidos (el websocket también lo hace en las otras computadoras). */
export function useOrdersRefresh() {
  const qc = useQueryClient();
  return () => Promise.all(['orders', 'delivery-runs', 'quotes', 'products', 'customer', 'customers'].map((k) => qc.invalidateQueries({ queryKey: [k] })));
}

export const STATUS_PILL: Record<string, string> = {
  nuevo: 'p-info',
  preparando: 'p-warn',
  en_tanda: 'p-acc',
  entregado: 'p-ok',
  anulado: 'p-mute',
  borrador: 'p-mute',
  enviado: 'p-info',
  aceptado: 'p-acc',
  convertido: 'p-ok',
  vencido: 'p-warn',
  rechazado: 'p-bad',
};

const TZ = 'America/Argentina/Buenos_Aires';
const dayFmt = new Intl.DateTimeFormat('es-AR', { timeZone: 'UTC', weekday: 'short', day: 'numeric', month: 'numeric' });
/** 'YYYY-MM-DD' → "mar 3/12". */
export const runDay = (date: string) => dayFmt.format(new Date(`${date}T12:00:00Z`)).replace(',', '');
export const runLabel = (r: { date: string; windowFrom: string; windowTo: string }) => `${runDay(r.date)} · ${r.windowFrom}–${r.windowTo}`;
export const todayAR = () => new Intl.DateTimeFormat('en-CA', { timeZone: TZ }).format(new Date());
export const nowHM = () => new Intl.DateTimeFormat('en-GB', { timeZone: TZ, hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).format(new Date());
export const fmtDay = (d: string) => new Intl.DateTimeFormat('es-AR', { timeZone: TZ, day: '2-digit', month: '2-digit', year: 'numeric' }).format(new Date(d));
export const itemsText = (items: Line[]) => items.map((i) => `${i.qty}× ${i.name} ${i.variantName}`).join(' · ');
