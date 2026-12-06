import { useQuery } from '@tanstack/react-query';
import { api } from '../../lib/api';

export interface ConversationRow {
  id: string;
  phone: string;
  profileName: string;
  customer: { id: string; name: string; code: string } | null;
  status: 'bot' | 'humano' | 'cerrada';
  assignedTo: string | null;
  lastMessageAt: string;
  lastPreview: string;
  unread: number;
  inWindow: boolean;
  keepUntil: string | null;
  lastOrder: { id: string; number: string; status: string } | null;
}

export interface MessageRow {
  id: string;
  direction: 'in' | 'out' | 'system';
  author: 'cliente' | 'bot' | 'humano' | 'sistema';
  kind: string;
  body: string;
  at: string;
  status: string;
  error: string | null;
  userName: string | null;
  media: { kind: string; filename: string; url: string | null; purged: boolean } | null;
  templateName: string | null;
  agentRun: { model: string; provider: string; tools: string[]; inputTokens: number; outputTokens: number } | null;
}

export type ConvFilter = { status?: string; q?: string; customerId?: string };

const qs = (f: Record<string, string | undefined>) => {
  const p = new URLSearchParams(Object.entries(f).filter(([, v]) => v) as [string, string][]).toString();
  return p ? `?${p}` : '';
};

export const useConversations = (f: ConvFilter) => useQuery({ queryKey: ['conversations', f], queryFn: () => api<ConversationRow[]>(`/conversations${qs(f)}`) });
export const useConversation = (id: string | undefined) => useQuery({ queryKey: ['conversation', id], queryFn: () => api<ConversationRow>(`/conversations/${id}`), enabled: !!id });
export const useMessages = (id: string | undefined) => useQuery({ queryKey: ['conversation-messages', id], queryFn: () => api<MessageRow[]>(`/conversations/${id}/messages`), enabled: !!id });

export interface TransferProof {
  id: string;
  customer: { id: string; name: string; code: string } | null;
  order: { id: string; number: string; totalCents: number } | null;
  conversationId: string | null;
  fileUrl: string | null;
  status: 'pendiente' | 'confirmado' | 'descartado';
  paymentId: string | null;
  note: string;
  createdAt: string;
}
export const useTransferProofs = (status = 'pendiente') => useQuery({ queryKey: ['transfer-proofs', status], queryFn: () => api<TransferProof[]>(`/transfer-proofs?status=${status}`) });

export interface RestockAlert {
  id: string;
  product: { id: string; sku: string; name: string } | null;
  variant: { id: string; name: string; stock: number } | null;
  customer: { id: string; name: string; code: string } | null;
  createdAt: string;
}
export const useRestockAlerts = (enabled = true) => useQuery({ queryKey: ['restock-alerts'], queryFn: () => api<RestockAlert[]>('/restock-alerts'), enabled });
