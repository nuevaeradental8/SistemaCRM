import { useQuery } from '@tanstack/react-query';
import { api } from '../../lib/api';

export interface Credit {
  balanceCents: number;
  limitCents: number;
  availableCents: number;
  overLimit: boolean;
  overdueCents: number;
  oldestOverdueAt: string | null;
}

export interface Customer {
  id: string;
  code: string;
  name: string;
  cuit: string;
  ivaCondition: string;
  phone: string;
  email: string;
  deliveryAddress: string;
  notes: string;
  circulo: { member: boolean; license: string };
  preferredPayment: string;
  creditLimitCents: number;
  balanceCents: number;
  active: boolean;
  version: number;
  credit: Credit;
  termDays?: number;
  warnings?: string[];
}

export interface LedgerRow {
  id: string;
  at: string;
  docDate: string | null;
  type: string;
  debitCents: number;
  creditCents: number;
  balanceAfterCents: number;
  refType: string | null;
  refId: string | null;
  refNumber: string;
  description: string;
  reversalOf: string | null;
  userName: string | null;
}

export interface Voided {
  at: string;
  reason: string;
}

export interface PaymentRow {
  id: string;
  number: string;
  at: string;
  amountCents: number;
  method: string | null;
  reference: string;
  origin: string;
  voided: Voided | null;
  customerId: string;
  customerName: string;
  userName: string | null;
}

export interface AdjustmentRow {
  id: string;
  number: string;
  at: string;
  kind: string;
  amountCents: number;
  concept: string;
  sign: 1 | -1;
  voided: Voided | null;
  customerId: string;
  customerName: string;
  userName: string | null;
}

export interface CustomerFilter {
  q?: string;
  state?: 'con_saldo' | 'vencidos' | 'sobre_tope';
}

const params = (o: object) => new URLSearchParams(Object.entries(o).filter(([, v]) => v !== undefined && v !== '') as [string, string][]);

export const useCustomers = (f: CustomerFilter) =>
  useQuery({
    queryKey: ['customers', f],
    queryFn: () => api<{ items: Customer[]; total: number }>(`/customers?${params(f)}`),
    placeholderData: (prev) => prev,
  });
export const useCustomerSummary = () =>
  useQuery({
    queryKey: ['customers-summary'],
    queryFn: () => api<{ customers: number; circulo: number; receivableCents: number; overdue: number; overdueCents: number; overLimit: number }>('/customers/summary'),
  });
export const useCustomer = (id: string | undefined) =>
  useQuery({ queryKey: ['customer', id], queryFn: () => api<Customer>(`/customers/${id}`), enabled: !!id });
export const useLedger = (id: string | undefined, page: number) =>
  useQuery({
    queryKey: ['ledger', id, page],
    queryFn: () => api<{ items: LedgerRow[]; total: number; page: number; limit: number }>(`/customers/${id}/ledger?page=${page}`),
    enabled: !!id,
    placeholderData: (prev) => prev,
  });
export const usePayments = (q: { customerId?: string; method?: string } = {}) =>
  useQuery({ queryKey: ['payments', q], queryFn: () => api<{ items: PaymentRow[]; last30DaysCents: number }>(`/payments?${params(q)}`) });
export const useAdjustments = (customerId?: string) =>
  useQuery({ queryKey: ['adjustments', customerId], queryFn: () => api<AdjustmentRow[]>(`/account-adjustments?${params({ customerId })}`) });

/** Estado de la cuenta para la etiqueta de la lista y la ficha. */
export function creditPill(c: Credit): [string, string] {
  if (c.overLimit) return ['p-bad', 'Supera tope'];
  if (c.overdueCents > 0) return ['p-bad', 'Vencida'];
  if (c.balanceCents > 0) return ['p-mute', 'Con saldo'];
  if (c.balanceCents < 0) return ['p-ok', 'Saldo a favor'];
  return ['p-ok', 'Al día'];
}
