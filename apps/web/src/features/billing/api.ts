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
  invoiceId: string | null;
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
  docChoice?: 'remito' | 'remito_factura_a' | 'remito_factura_b';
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
  invoiceId: string | null;
  invoiceStatus: string | null;
}

const params = (o: object) => new URLSearchParams(Object.entries(o).filter(([, v]) => v !== undefined && v !== '') as [string, string][]);

export const useRemitos = (f: { customerId?: string; state?: string; q?: string }) =>
  useQuery({ queryKey: ['remitos', f], queryFn: () => api<RemitoRow[]>(`/remitos?${params(f)}`), placeholderData: (p) => p });
export const useRemito = (id: string | undefined) => useQuery({ queryKey: ['remito', id], queryFn: () => api<Remito>(`/remitos/${id}`), enabled: !!id });
export const usePaused = (enabled = true) => useQuery({ queryKey: ['pos-paused'], queryFn: () => api<PausedSale[]>('/pos/paused'), enabled });
export const useCashRegister = (f: { origin?: string; userId?: string }, enabled = true) =>
  useQuery({ queryKey: ['cash-register', f], queryFn: () => api<CashRegister>(`/cash-register?${params(f)}`), enabled, placeholderData: (p) => p });

// ---------- Etapa 6: facturas y Círculo ----------
export type InvoiceStatus = 'pendiente' | 'pendiente_manual' | 'autorizado' | 'rechazado' | 'error';
export const INVOICE_PILL: Record<InvoiceStatus, [string, string]> = {
  pendiente: ['p-info', 'Solicitando CAE…'],
  pendiente_manual: ['p-warn', 'Pendiente de cargar en ARCA'],
  autorizado: ['p-ok', 'Autorizada'],
  rechazado: ['p-bad', 'Rechazada'],
  error: ['p-bad', 'Error de conexión'],
};

export interface InvoiceRow {
  id: string;
  type: 'factura' | 'nota_credito' | 'nota_debito';
  letter: 'A' | 'B';
  formatted: string;
  issuedAt: string;
  customerId: string;
  customerName: string;
  totalCents: number;
  status: InvoiceStatus;
  source: 'webservice' | 'manual';
  remitoNumbers: string[];
  payment: { method: string; installments: number; installmentCents: number };
  voided: boolean;
  voiding: boolean;
}

export interface Invoice {
  id: string;
  type: InvoiceRow['type'];
  letter: 'A' | 'B';
  cbteTipo: number;
  pointOfSale: number;
  number: number | null;
  formatted: string;
  customerId: string;
  customer: { name: string; code: string; cuit: string; ivaCondition: string; address: string; phone: string; circulo: string };
  customerEmail: string;
  remitoIds: string[];
  remitoNumbers: string[];
  manual: boolean;
  lines: { description: string; sku: string; qty: number; unitPriceCents: number; netCents: number; vatRate: number; kind: 'item' | 'surcharge' }[];
  discountPct: number;
  totals: { grossCents: number; discountCents: number; netCents: number; vatCents: number; totalCents: number; vat: { rate: number; baseCents: number; vatCents: number }[] };
  payment: { method: 'cuenta_corriente' | 'cobrado' | 'circulo'; installments: number; installmentCents: number; surchargeBps: number };
  receptor: { docTipo: number; docNro: string; condIvaId: number };
  arca: { status: InvoiceStatus; source: 'webservice' | 'manual'; env: string; cae: string | null; caeExpiry: string | null; attempts: number; attemptNumber: number | null; observations: string[] };
  issuer: { business: { name: string; cuit: string }; arcaCuit: string };
  issuedAt: string;
  authorizedAt: string | null;
  associated: { id: string; label: string; status: InvoiceStatus } | null;
  voidedBy: { id?: string; label?: string; status?: InvoiceStatus; reason: string } | null;
  voided: boolean;
  installments: { n: number; of: number; period: string; amountCents: number; voided: boolean }[];
  sends: { channel: string; to: string; at: string; status: string }[];
  version: number;
}

export interface PendingRemito {
  id: string;
  formatted: string;
  issuedAt: string;
  orderNumber: string;
  totalCents: number;
  decision: string;
  items: string;
}

export interface Settlement {
  period: string;
  items: { license: string; cuit: string; customerName: string; invoice: string; n: number; of: number; amountCents: number; invoiceId: string }[];
  totalCents: number;
}

export const invoiceLabel = (i: { type: string; letter: string; formatted: string }) => `${i.type === 'factura' ? 'Factura' : i.type === 'nota_credito' ? 'NC' : 'ND'} ${i.letter} ${i.formatted}`;
export const useInvoices = (f: { state?: string; q?: string; customerId?: string }) =>
  useQuery({ queryKey: ['invoices', f], queryFn: () => api<InvoiceRow[]>(`/invoices?${params(f)}`), placeholderData: (p) => p });
/** Mientras se pide el CAE, se refresca sola (además del aviso por socket). */
export const useInvoice = (id: string | undefined) =>
  useQuery({ queryKey: ['invoice', id], queryFn: () => api<Invoice>(`/invoices/${id}`), enabled: !!id, refetchInterval: (q) => (q.state.data?.arca.status === 'pendiente' ? 1500 : false) });
export const usePendingRemitos = (customerId: string | undefined) =>
  useQuery({ queryKey: ['pending-remitos', customerId], queryFn: () => api<PendingRemito[]>(`/customers/${customerId}/pending-remitos`), enabled: !!customerId });
export const useSettlement = (period: string) => useQuery({ queryKey: ['circulo', period], queryFn: () => api<Settlement>(`/circulo/settlement?period=${period}`), enabled: /^\d{4}-\d{2}$/.test(period) });
