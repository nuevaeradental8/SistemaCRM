import { useQuery } from '@tanstack/react-query';
import type { ProductFilter } from '@ned/shared';
import { api } from '../../lib/api';

export interface Variant {
  id: string;
  name: string;
  barcode: string;
  stock: number;
  minStock: number;
}

export interface Product {
  id: string;
  sku: string;
  name: string;
  brand: string;
  category: string;
  distributorId: string | null;
  distributorName: string | null;
  unit: string;
  priceCents: number;
  vatRate: number;
  lastCostCents: number | null;
  active: boolean;
  version: number;
  stockState: 'sin_stock' | 'bajo_minimo' | 'ok';
  photoUrl: string | null;
  thumbUrl: string | null;
  variants: Variant[];
}

export interface ProductList {
  items: Product[];
  total: number;
  page: number;
  limit: number;
  summary: { products: number; variants: number; alerts: number; distributors: number };
}

export interface Distributor {
  id: string;
  name: string;
  cuit: string;
  contactName: string;
  phone: string;
  email: string;
  paymentTerms: string | null;
  leadTimeDays: number | null;
  notes: string;
  priceListUpdatedAt: string | null;
  active: boolean;
  products?: number;
  alerts?: number;
}

export interface Movement {
  _id: string;
  at: string;
  sku: string;
  variantName: string;
  qty: number;
  balanceAfter: number;
  reason: string;
  refType: string | null;
  refId: string | null;
  note: string;
  userId: string | null;
  userName: string | null;
  productId: string;
  productName: string;
}

export interface PriceChange {
  _id: string;
  at: string;
  userId: string | null;
  scope: 'manual' | 'bulk' | 'pricelist_import';
  description: string;
  userName: string | null;
  count: number;
  items: { sku: string; name: string; fromCents: number; toCents: number }[];
}

export type CatalogLists = Record<'categories' | 'brands' | 'units', { name: string; products: number }[]>;

export const filterParams = (f: ProductFilter) =>
  new URLSearchParams(Object.entries(f).filter(([, v]) => v !== undefined && v !== '' && v !== false) as [string, string][]);

export const useProducts = (f: ProductFilter, page: number) =>
  useQuery({
    queryKey: ['products', f, page],
    queryFn: () => api<ProductList>(`/products?${filterParams(f)}&page=${page}&limit=50`),
    placeholderData: (prev) => prev,
  });
export const useDistributors = () => useQuery({ queryKey: ['distributors'], queryFn: () => api<Distributor[]>('/distributors') });
export const useCatalogLists = () => useQuery({ queryKey: ['catalog-lists'], queryFn: () => api<CatalogLists>('/catalog-lists') });

export const REASON_LABELS: Record<string, string> = {
  order_confirmed: 'Pedido confirmado',
  order_reverted: 'Pedido revertido',
  remito_voided: 'Remito anulado',
  pos_sale: 'Venta en mostrador',
  purchase_receipt: 'Ingreso de mercadería',
  po_received: 'Pedido a distribuidor',
  adjustment: 'Ajuste',
  return: 'Devolución',
};

export const vatLabel = (bps: number) => `${(bps / 100).toLocaleString('es-AR')}%`;
export const withVat = (cents: number, bps: number) => cents + Math.round((cents * bps) / 10_000);
