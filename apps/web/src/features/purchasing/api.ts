import { useQuery, useQueryClient } from '@tanstack/react-query';
import { api } from '../../lib/api';

export interface ReplenishmentItem {
  productId: string;
  variantId: string;
  sku: string;
  name: string;
  variantName: string;
  unit: string;
  distributorId: string | null;
  stock: number;
  minStock: number;
  inTransit: number;
  suggested: number;
  below: boolean;
  outOfStock: boolean;
}
export interface Replenishment {
  factor: 1 | 2 | 3;
  summary: { below: number; outOfStock: number; distributors: number; units: number };
  groups: { distributor: { id: string | null; name: string; phone: string; contactName: string; email: string; paymentTerms: string | null; leadTimeDays: number | null }; items: ReplenishmentItem[] }[];
}

export interface PurchaseOrder {
  id: string;
  number: string;
  distributorId: string;
  distributorName: string;
  distributorPhone: string;
  status: 'pedido' | 'recibido_parcial' | 'recibido' | 'cancelado';
  items: { productId: string; variantId: string; sku: string; name: string; variantName: string; qtyOrdered: number; qtyReceived: number }[];
  units: number;
  pending: number;
  sentVia: string;
  notes: string;
  receipts: { id: string; number: string }[];
  cancelled: { reason: string } | null;
  createdAt: string;
  version: number;
}

export interface GoodsReceipt {
  id: string;
  number: string;
  distributorId: string;
  distributorName: string;
  docType: string;
  docNumber: string;
  docDate: string;
  purchaseOrder: { id: string; number: string; status: string } | null;
  extractedBy: 'ia' | 'manual';
  fileUrl: string | null;
  lines: { supplierCode: string; description: string; sku: string; name: string; variantName: string; qty: number; unitCostCents: number | null }[];
  units: number;
  userName: string | null;
  at: string;
}

export interface ProposalLine {
  supplierCode: string;
  description: string;
  qty: number;
  unitCostCents: number | null;
  productId: string | null;
  variantId: string | null;
  productName: string | null;
  sku: string | null;
  variantName: string | null;
  variants: { id: string; name: string }[];
  match: 'codigo' | 'sku' | 'barcode' | 'texto' | null;
}
export interface Proposal {
  fileId: string | null;
  fileUrl: string | null;
  model?: string;
  supplierName: string | null;
  cuit: string | null;
  distributorId: string | null;
  docType: string;
  docNumber: string;
  docDate: string;
  lines: ProposalLine[];
  openPurchaseOrders: { id: string; number: string; pending: number }[];
  suggestedPurchaseOrderId: string | null;
  duplicateOf: string | null;
}

const params = (o: object) => new URLSearchParams(Object.entries(o).filter(([, v]) => v !== undefined && v !== '') as [string, string][]);

export const useReplenishment = (f: { distributorId?: string; factor?: number; view?: string }) =>
  useQuery({ queryKey: ['replenishment', f], queryFn: () => api<Replenishment>(`/replenishment?${params(f)}`), placeholderData: (p) => p });
export const usePurchaseOrders = (f: { status?: string; distributorId?: string } = {}, enabled = true) =>
  useQuery({ queryKey: ['purchase-orders', f], queryFn: () => api<PurchaseOrder[]>(`/purchase-orders?${params(f)}`), enabled });
export const useGoodsReceipts = (enabled = true) => useQuery({ queryKey: ['goods-receipts'], queryFn: () => api<GoodsReceipt[]>('/goods-receipts'), enabled });

export function usePurchasingRefresh() {
  const qc = useQueryClient();
  return () => Promise.all(['replenishment', 'purchase-orders', 'goods-receipts', 'products', 'price-lookup', 'stockMovement'].map((k) => qc.invalidateQueries({ queryKey: [k] })));
}

export const poStatusPill: Record<PurchaseOrder['status'], [string, string]> = {
  pedido: ['p-info', 'Pedido'],
  recibido_parcial: ['p-warn', 'Recibido en parte'],
  recibido: ['p-ok', 'Recibido'],
  cancelado: ['p-mute', 'Cancelado'],
};

/** Texto del pedido para copiar o mandar por WhatsApp. */
export function orderText(distName: string, business: string, lines: { name: string; variantName: string; sku: string; qty: number; unit: string }[]) {
  return [`Hola! Pedido de ${business} para ${distName}:`, ...lines.map((l) => `• ${l.qty} × ${l.name} ${l.variantName} (${l.sku})${l.unit ? ` · ${l.unit}` : ''}`), 'Gracias!'].join('\n');
}

/** wa.me solo acepta dígitos (con código de país). */
export const waLink = (phone: string, text: string) => `https://wa.me/${phone.replace(/\D/g, '')}?text=${encodeURIComponent(text)}`;
