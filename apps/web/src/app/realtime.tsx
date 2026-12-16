import { useQueryClient } from '@tanstack/react-query';
import { createContext, useContext, useEffect, useState, type ReactNode } from 'react';
import { io } from 'socket.io-client';
import { getToken, refreshSession } from '../lib/api';
import { useAuth } from './auth';

interface SyncState {
  connected: boolean;
  lastSync: Date | null;
  online: boolean;
  /** Presencia (11): usuarios conectados ahora. */
  users: { id: string; name: string }[];
}

const Ctx = createContext<SyncState>({ connected: false, lastSync: null, online: true, users: [] });
export const useSync = () => useContext(Ctx);

/** Qué queries invalida cada entidad que cambia en el servidor (sección 11). */
const QUERIES_BY_ENTITY: Record<string, string[][]> = {
  settings: [['settings'], ['settings-public'], ['settings-history'], ['devices'], ['catalog-lists']],
  user: [['users']],
  backup: [['backups'], ['system-status']],
  import: [['imports'], ['import-control']],
  product: [['products'], ['price-lookup'], ['distributors'], ['catalog-lists'], ['replenishment']],
  distributor: [['distributors'], ['products']],
  stockMovement: [['stockMovement']],
  priceChange: [['priceChange']],
  customer: [['customers'], ['customer'], ['customers-summary']],
  ledgerEntry: [['ledger'], ['customers'], ['customer'], ['customers-summary']],
  payment: [['payments'], ['adjustments'], ['orders'], ['cash-register']],
  charge: [['adjustments']],
  order: [['orders'], ['delivery-runs'], ['quotes'], ['customer'], ['cash-register'], ['consumption']],
  quote: [['quotes']],
  deliveryRun: [['delivery-runs'], ['orders']],
  remito: [['remitos'], ['remito'], ['orders'], ['pending-remitos']],
  invoice: [['invoices'], ['invoice'], ['remitos'], ['remito'], ['pending-remitos'], ['ledger'], ['customer'], ['customers'], ['returns']],
  circuloInstallment: [['circulo']],
  purchaseOrder: [['purchase-orders'], ['replenishment']],
  goodsReceipt: [['goods-receipts'], ['purchase-orders'], ['replenishment']],
  // La venta en curso no se invalida (se pisaría lo que se está cargando): solo la lista de pausadas.
  posDraft: [['pos-paused']],
  conversation: [['conversations'], ['conversation']],
  whatsappMessage: [['conversation-messages'], ['conversations']],
  transferProof: [['transfer-proofs']],
  restockAlert: [['restock-alerts']],
  return: [['returns'], ['return-source'], ['consumption'], ['remito'], ['invoice']],
  notification: [],
};

export function RealtimeProvider({ children }: { children: ReactNode }) {
  const { status, me, reloadMe } = useAuth();
  const qc = useQueryClient();
  const [state, setState] = useState<SyncState>({ connected: false, lastSync: null, online: navigator.onLine, users: [] });

  // Sin conexión: aviso visible y acciones de escritura deshabilitadas (12.4.6).
  useEffect(() => {
    const update = () => {
      const online = navigator.onLine;
      if (online) delete document.documentElement.dataset.offline;
      else document.documentElement.dataset.offline = '';
      setState((s) => ({ ...s, online }));
    };
    update();
    window.addEventListener('online', update);
    window.addEventListener('offline', update);
    return () => {
      window.removeEventListener('online', update);
      window.removeEventListener('offline', update);
    };
  }, []);

  useEffect(() => {
    if (status !== 'authed') return;
    // El handshake usa el access token en memoria; en cada reconexión se toma el vigente (16.5).
    const socket = io({ path: '/socket.io', transports: ['websocket'], auth: (cb) => cb({ token: getToken() }) });
    let hadConnected = false;
    socket.on('connect', () => {
      setState((s) => ({ ...s, connected: true, lastSync: new Date() }));
      // Al reconectar se refresca todo lo que pudo cambiar mientras tanto.
      if (hadConnected) void qc.invalidateQueries();
      hadConnected = true;
    });
    socket.on('disconnect', () => setState((s) => ({ ...s, connected: false, users: [] })));
    socket.on('auth:error', () => void refreshSession());
    socket.on('presence', (users: { id: string; name: string }[]) => setState((s) => ({ ...s, users })));
    socket.on('entity:changed', (ev: { entity: string; id: string }) => {
      setState((s) => ({ ...s, lastSync: new Date() }));
      for (const key of QUERIES_BY_ENTITY[ev.entity] ?? [[ev.entity]]) void qc.invalidateQueries({ queryKey: key });
      // Inicio resume casi todo: se marca para refrescar con cualquier cambio (solo se vuelve a pedir si está abierto).
      void qc.invalidateQueries({ queryKey: ['dashboard'] });
      if (ev.entity === 'user' && ev.id === me?.id) void reloadMe().catch(() => undefined);
    });
    return () => {
      socket.close();
    };
  }, [status, me?.id, qc, reloadMe]);

  return <Ctx.Provider value={state}>{children}</Ctx.Provider>;
}
