import { useQuery } from '@tanstack/react-query';
import { api } from '../../lib/api';
import type { Line, Totals } from '../orders/api';

export interface RemitoRow {
  id: string;
  formatted: string;
  issuedAt: string;
  customerId: string;
  customerName: string;
  orderId: string;
  orderNumber: string;
  totalCents: number;
  paymentLabel: string;
  state: 'pendiente' | 'solo_remito' | 'facturado' | 'anulado';
}

export interface Remito {
  id: string;
  formatted: string;
  issuedAt: string;
  customerId: string;
  customer: { name: string; code: string; cuit: string; ivaCondition: string; address: string; phone: string; circulo: string };
  customerEmail: string;
  customerIsSystem: boolean;
  orderId: string;
  orderNumber: string;
  orderSource: string | null;
  items: Line[];
  discountPct: number;
  totals: Totals;
  accountSnapshot: { previousBalanceCents: number; purchaseCents: number; newBalanceCents: number } | null;
  payment: { method: string; label: string };
  delivery: string;
  issuer: {
    business: { name: string; legalName: string; cuit: string; iibb: string; activityStart: string; address: string; phone: string; email: string; ivaCondition: string };
    footer: string;
    copies: string[];
    remitoMode: { mode: string; cai: string; caiExpiry: string } | null;
  };
  state: RemitoRow['state'];
  sends: { channel: string; to: string; at: string; status: string; userName: string | null }[];
  voided: { at: string; reason: string; userName: string | null } | null;
  userName: string | null;
  version: number;
}

export const REMITO_PILL: Record<RemitoRow['state'], [string, string]> = {
  pendiente: ['p-info', 'Sin decidir'],
  solo_remito: ['p-acc', 'Solo remito'],
  facturado: ['p-ok', 'Facturado'],
  anulado: ['p-mute', 'Anulado'],
};

export interface PosItem {
  productId: string;
  variantId: string;
  qty: number;
  unitPriceCents: number;
  discountPct: number;
  sku: string;
  name: string;
  variantName: string;
  listPriceCents: number;
  costCents: number | null;
  vatRate: number;
  stock: number;
  barcode: string;
}

export interface PosDraft {
  id: string | null;
  customerId: string | null;
  items: PosItem[];
  discountPct: number;
  posMethod: string;
  buyerName: string;
  buyerDocument: string;
  consumidorFinalId: string | null;
}

export interface PausedSale {
  id: string;
  customerName: string | null;
  units: number;
  approxNetCents: number;
  pausedAt: string;
  pausedBy: string | null;
}

export interface CashRow {
  at: string;
  number: string;
  ref: string;
  origin: 'local' | 'pedidos';
  customerName: string;
  userId: string | null;
  userName: string | null;
  method: string;
  amountCents: number;
  inRegister: boolean;
}

export interface CashRegister {
  date: string;
  rows: CashRow[];
  totals: { inRegisterCents: number; localCents: number; ordersCents: number; onAccountCents: number; byMethod: Record<string, number> };
  users: { id: string; name: string }[];
}

export interface SaleResult {
  orderId: string;
  orderNumber: string;
  remitoId: string;
  remitoNumber: string;
  paymentNumber: string | null;
  totalCents: number;
  posMethod: string;
  posMethodLabel: string;
  changeCents: number;
  customerName: string;
}

const params = (o: object) => new URLSearchParams(Object.entries(o).filter(([, v]) => v !== undefined && v !== '') as [string, string][]);

export const useRemitos = (f: { customerId?: string; state?: string; q?: string }) =>
  useQuery({ queryKey: ['remitos', f], queryFn: () => api<RemitoRow[]>(`/remitos?${params(f)}`), placeholderData: (p) => p });
export const useRemito = (id: string | undefined) => useQuery({ queryKey: ['remito', id], queryFn: () => api<Remito>(`/remitos/${id}`), enabled: !!id });
export const usePaused = (enabled = true) => useQuery({ queryKey: ['pos-paused'], queryFn: () => api<PausedSale[]>('/pos/paused'), enabled });
export const useCashRegister = (f: { origin?: string; userId?: string }, enabled = true) =>
  useQuery({ queryKey: ['cash-register', f], queryFn: () => api<CashRegister>(`/cash-register?${params(f)}`), enabled, placeholderData: (p) => p });
