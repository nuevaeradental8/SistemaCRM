import { formatARS, RETURN_REASONS, returnSettlementLabel, type ReturnReason, type ReturnSettlement } from '@ned/shared';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useEffect, useState, type FormEvent } from 'react';
import { Link } from 'react-router';
import { useAuth } from '../../app/auth';
import { Empty, errorText, Field, Modal, useToast } from '../../components/ui';
import { api, downloadPdf } from '../../lib/api';
import { fmtDateTime } from '../../lib/format';
import type { Product } from '../inventory/api';
import { ProductPicker } from '../orders/Editor';
import { useRemitos } from './api';

interface Source {
  remito: { id: string; number: string; orderNumber: string; issuedAt: string; discountPct: number };
  customer: { id: string; name: string; system: boolean };
  invoice: { id: string; label: string; status: string; discountPct: number } | null;
  settlements: ReturnSettlement[];
  lines: { variantId: string; productId: string; sku: string; name: string; variantName: string; sold: number; returned: number; available: number; unitPriceCents: number; discountPct: number; vatRate: number }[];
}
export interface ReturnRow {
  id: string;
  number: string;
  at: string;
  customer: { id: string; name: string };
  remitoId: string;
  remitoNumber: string;
  items: { sku: string; name: string; variantName: string; qty: number; restock: boolean }[];
  reasonLabel: string;
  settlement: ReturnSettlement;
  settlementLabel: string;
  totals: { netCents: number; vatCents: number; totalCents: number };
  creditNote: { id: string; label: string; status: string } | null;
  exchangeOrder: { id: string; number: string } | null;
  status: 'confirmada' | 'anulada';
  userName: string | null;
}

const NC_STATUS: Record<string, string> = { pendiente: 'pidiendo CAE', autorizado: 'con CAE', rechazado: 'rechazada por ARCA', error: 'con error', pendiente_manual: 'para cargar en ARCA' };
export const useReturns = (f: { customerId?: string; remitoId?: string }) =>
  useQuery({ queryKey: ['returns', f], queryFn: () => api<ReturnRow[]>(`/returns?${new URLSearchParams(Object.entries(f).filter(([, v]) => v) as [string, string][]).toString()}`) });

/**
 * 6.13 Devolución desde un remito (o la factura que lo incluye): renglones y cantidades no devueltas antes, si vuelve
 * al stock, motivo y cómo se compensa. Desde la ficha del cliente se elige primero el remito.
 */
export function ReturnModal({ remitoId: initial, customerId, onClose }: { remitoId?: string; customerId?: string; onClose: () => void }) {
  const toast = useToast();
  const qc = useQueryClient();
  const [remitoId, setRemitoId] = useState(initial ?? '');
  const remitos = useRemitos({ customerId });
  const src = useQuery({ queryKey: ['return-source', remitoId], queryFn: () => api<Source>(`/returns/source/${remitoId}`), enabled: !!remitoId }).data;
  const [qty, setQty] = useState<Record<string, number>>({});
  const [restock, setRestock] = useState<Record<string, boolean>>({});
  const [reason, setReason] = useState<ReturnReason>('falla');
  const [notes, setNotes] = useState('');
  const [settlement, setSettlement] = useState<ReturnSettlement | ''>('');
  const [exchange, setExchange] = useState<{ product: Product; variantId: string; qty: number }[]>([]);
  const [picking, setPicking] = useState(false);
  const [preview, setPreview] = useState<number | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [key] = useState(() => crypto.randomUUID());

  useEffect(() => {
    if (src && !settlement) setSettlement(src.settlements[0] ?? '');
  }, [src, settlement]);
  const items = (src?.lines ?? []).filter((l) => (qty[l.variantId] ?? 0) > 0).map((l) => ({ variantId: l.variantId, qty: qty[l.variantId]!, restock: restock[l.variantId] ?? (reason !== 'vencido' && reason !== 'falla') }));
  const body = settlement && items.length ? { remitoId, items, reason, settlement, ...(notes.trim() && { notes: notes.trim() }), ...(settlement === 'cambio' && { exchangeItems: exchange.map((x) => ({ productId: x.product.id, variantId: x.variantId, qty: x.qty })) }) } : null;
  const bodyKey = JSON.stringify(body);

  // Total con el mismo cálculo del servidor (vista previa).
  useEffect(() => {
    setPreview(null);
    if (!body || (settlement === 'cambio' && !exchange.length)) return;
    const t = setTimeout(() => {
      api<{ totals: { totalCents: number } }>('/returns', { method: 'POST', body: { ...body, preview: true } })
        .then((r) => setPreview(r.totals.totalCents))
        .catch((e) => setError(errorText(e)));
    }, 250);
    return () => clearTimeout(t);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [bodyKey]);

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    if (!body) return;
    setBusy(true);
    setError(null);
    try {
      const r = await api<ReturnRow>('/returns', { method: 'POST', headers: { 'Idempotency-Key': key }, body });
      await Promise.all(['returns', 'return-source', 'remito', 'remitos', 'invoices', 'invoice', 'customer', 'consumption'].map((k) => qc.invalidateQueries({ queryKey: [k] })));
      toast(`Devolución ${r.number} registrada${r.creditNote ? ` · ${r.creditNote.label} ${NC_STATUS[r.creditNote.status] ?? r.creditNote.status}` : ''}${r.exchangeOrder ? ` · pedido de cambio ${r.exchangeOrder.number}` : ''}`);
      onClose();
    } catch (err) {
      setError(errorText(err));
    } finally {
      setBusy(false);
    }
  };

  return (
    <Modal
      title="Devolución"
      onClose={onClose}
      wide
      footer={
        <>
          <button className="btn" type="button" onClick={onClose}>
            Cancelar
          </button>
          <button className="btn pri" form="return-form" disabled={busy || !body || (settlement === 'cambio' && !exchange.length)} data-write>
            {busy ? 'Registrando…' : `Registrar devolución${preview !== null ? ` · ${formatARS(preview)}` : ''}`}
          </button>
        </>
      }
    >
      <form id="return-form" className="stack" onSubmit={submit}>
        {!initial && (
          <Field label="Remito">
            <select value={remitoId} onChange={(e) => (setRemitoId(e.target.value), setQty({}), setSettlement(''))}>
              <option value="">Elegí el remito…</option>
              {(remitos.data ?? [])
                .filter((r) => r.state !== 'anulado')
                .map((r) => (
                  <option key={r.id} value={r.id}>
                    R {r.formatted} · {r.orderNumber} · {fmtDateTime(r.issuedAt).split(' ')[0]} · {formatARS(r.totalCents)}
                  </option>
                ))}
            </select>
          </Field>
        )}
        {src && (
          <>
            <p className="sub" style={{ margin: 0 }}>
              {src.customer.name} · R {src.remito.number} ({src.remito.orderNumber})
              {src.invoice ? ` · facturado en ${src.invoice.label}: se compensa con nota de crédito electrónica.` : ' · sin facturar.'} Se devuelve al precio con el que se vendió.
            </p>
            <div className="tablewrap">
              <table className="rt">
                <thead>
                  <tr>
                    <th>Producto</th>
                    <th className="r">Vendido</th>
                    <th className="r">A devolver</th>
                    <th>Vuelve al stock</th>
                  </tr>
                </thead>
                <tbody>
                  {src.lines.map((l) => (
                    <tr key={l.variantId}>
                      <td data-label="Producto">
                        {l.name} <span className="mono muted">{l.variantName}</span>
                        <div className="sub2">
                          {formatARS(l.unitPriceCents)} + IVA{l.returned ? ` · ya devuelto ${l.returned}` : ''}
                        </div>
                      </td>
                      <td data-label="Vendido" className="r num">
                        {l.sold}
                      </td>
                      <td data-label="A devolver" className="r">
                        <input
                          type="number"
                          inputMode="numeric"
                          min={0}
                          max={l.available}
                          disabled={l.available === 0}
                          aria-label={`Cantidad a devolver de ${l.name} ${l.variantName}`}
                          value={qty[l.variantId] ?? 0}
                          onChange={(e) => setQty({ ...qty, [l.variantId]: Math.max(0, Math.min(l.available, Math.round(Number(e.target.value) || 0))) })}
                          style={{ width: 80 }}
                        />
                      </td>
                      <td data-label="Vuelve al stock">
                        <label className="row" style={{ gap: 6 }}>
                          <input
                            type="checkbox"
                            aria-label={`${l.name} ${l.variantName} vuelve al stock`}
                            checked={restock[l.variantId] ?? (reason !== 'vencido' && reason !== 'falla')}
                            onChange={(e) => setRestock({ ...restock, [l.variantId]: e.target.checked })}
                          />
                          Sí
                        </label>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
            <div className="formgrid">
              <Field label="Motivo">
                <select value={reason} onChange={(e) => setReason(e.target.value as ReturnReason)}>
                  {RETURN_REASONS.map(([k, l]) => (
                    <option key={k} value={k}>
                      {l}
                    </option>
                  ))}
                </select>
              </Field>
              <Field label="Cómo se compensa">
                <select value={settlement} onChange={(e) => setSettlement(e.target.value as ReturnSettlement)}>
                  {src.settlements.map((s) => (
                    <option key={s} value={s}>
                      {returnSettlementLabel(s)}
                      {s === 'cambio' && src.invoice ? ' (con nota de crédito)' : ''}
                    </option>
                  ))}
                </select>
              </Field>
            </div>
            {settlement === 'efectivo' && <div className="banner info">Sale de la caja de hoy como reintegro.</div>}
            {settlement === 'cambio' && (
              <div className="stack" style={{ gap: 6 }}>
                <b>Qué se lleva a cambio</b>
                <p className="sub" style={{ margin: 0 }}>
                  Se crea un pedido nuevo a cuenta corriente; lo devuelto queda como crédito y se compensa.
                </p>
                {exchange.map((x, i) => (
                  <div key={`${x.variantId}-${i}`} className="row" style={{ gap: 8 }}>
                    <span style={{ flex: 1 }}>
                      {x.product.name} <span className="mono muted">{x.product.variants.find((v) => v.id === x.variantId)?.name}</span>
                    </span>
                    <input type="number" min={1} inputMode="numeric" aria-label={`Cantidad de ${x.product.name}`} value={x.qty} onChange={(e) => setExchange(exchange.map((y, j) => (j === i ? { ...y, qty: Math.max(1, Math.round(Number(e.target.value) || 1)) } : y)))} style={{ width: 70 }} />
                    <button type="button" className="btn sm" onClick={() => setExchange(exchange.filter((_, j) => j !== i))}>
                      Quitar
                    </button>
                  </div>
                ))}
                {picking ? (
                  <ProductPicker onPick={(product, variantId) => setExchange([...exchange, { product, variantId, qty: 1 }])} onClose={() => setPicking(false)} />
                ) : (
                  <button type="button" className="btn sm" style={{ alignSelf: 'flex-start' }} onClick={() => setPicking(true)}>
                    Agregar producto
                  </button>
                )}
              </div>
            )}
            <Field label="Notas (opcional)">
              <input maxLength={300} value={notes} onChange={(e) => setNotes(e.target.value)} />
            </Field>
          </>
        )}
        {error && (
          <div className="banner bad" role="alert">
            {error}
          </div>
        )}
      </form>
    </Modal>
  );
}

/** Lista de devoluciones (Factura manual y ajustes, ficha del cliente, remito). */
export function ReturnsPanel({ customerId, remitoId, title = 'Devoluciones', allowNew }: { customerId?: string; remitoId?: string; title?: string; allowNew?: boolean }) {
  const { can } = useAuth();
  const toast = useToast();
  const qc = useQueryClient();
  const list = useReturns({ customerId, remitoId });
  const [creating, setCreating] = useState(false);
  const [voiding, setVoiding] = useState<ReturnRow | null>(null);
  const [reason, setReason] = useState('');
  if (!can('returns.create')) return null;
  if (!allowNew && list.data?.length === 0) return null;
  const voidIt = async (e: FormEvent) => {
    e.preventDefault();
    try {
      await api(`/returns/${voiding!.id}/void`, { method: 'POST', body: { reason } });
      await Promise.all(['returns', 'return-source', 'customer', 'consumption'].map((k) => qc.invalidateQueries({ queryKey: [k] })));
      toast(`Devolución ${voiding!.number} anulada`);
      setVoiding(null);
      setReason('');
    } catch (err) {
      toast(errorText(err), true);
    }
  };
  return (
    <section className="panel" aria-label={title}>
      <div className="panel-h">
        <h2>{title}</h2>
        {allowNew && (
          <button className="btn sm" onClick={() => setCreating(true)} data-write>
            Nueva devolución
          </button>
        )}
      </div>
      {list.data?.length === 0 ? (
        <Empty title="Sin devoluciones" />
      ) : (
        <div className="tablewrap">
          <table className="rt">
            <thead>
              <tr>
                <th>Devolución</th>
                <th>Cliente</th>
                <th>Productos</th>
                <th>Compensación</th>
                <th className="r">Total</th>
                <th />
              </tr>
            </thead>
            <tbody>
              {list.data?.map((r) => (
                <tr key={r.id}>
                  <td data-label="Devolución">
                    <b className="mono">{r.number}</b> {r.status === 'anulada' && <span className="pill p-mute">Anulada</span>}
                    <div className="sub2">
                      {fmtDateTime(r.at)} · R {r.remitoNumber} · {r.reasonLabel}
                    </div>
                  </td>
                  <td data-label="Cliente">
                    <Link to={`/clientes/${r.customer.id}`}>{r.customer.name}</Link>
                  </td>
                  <td data-label="Productos" className="sub2">
                    {r.items.map((i) => `${i.qty}× ${i.name} ${i.variantName}${i.restock ? '' : ' (no vuelve)'}`).join(', ')}
                  </td>
                  <td data-label="Compensación">
                    {r.settlementLabel}
                    {r.creditNote && (
                      <div className="sub2">
                        <Link to={`/facturacion/facturas/${r.creditNote.id}`}>{r.creditNote.label}</Link> · {NC_STATUS[r.creditNote.status] ?? r.creditNote.status}
                      </div>
                    )}
                    {r.exchangeOrder && <div className="sub2">Pedido {r.exchangeOrder.number}</div>}
                  </td>
                  <td data-label="Total" className="r num">
                    {formatARS(r.totals.totalCents)}
                  </td>
                  <td className="r full">
                    <span className="row" style={{ gap: 6, justifyContent: 'flex-end' }}>
                      <button className="btn sm" onClick={() => downloadPdf(`/returns/${r.id}/pdf`).catch((e) => toast(errorText(e), true))}>
                        PDF
                      </button>
                      {r.status === 'confirmada' && !r.creditNote && (
                        <button className="btn sm danger" onClick={() => setVoiding(r)} data-write>
                          Anular
                        </button>
                      )}
                    </span>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
      {creating && <ReturnModal customerId={customerId} remitoId={remitoId} onClose={() => setCreating(false)} />}
      {voiding && (
        <Modal
          title={`Anular devolución ${voiding.number}`}
          onClose={() => setVoiding(null)}
          footer={
            <>
              <button className="btn" type="button" onClick={() => setVoiding(null)}>
                Cancelar
              </button>
              <button className="btn pri" form="void-return" disabled={reason.trim().length < 3} data-write>
                Anular devolución
              </button>
            </>
          }
        >
          <form id="void-return" className="stack" onSubmit={voidIt}>
            <p className="sub">Se saca del stock lo que había vuelto y se revierte el crédito o el reintegro. Un pedido de cambio no se toca: anulalo aparte si corresponde.</p>
            <Field label="Motivo">
              <input value={reason} onChange={(e) => setReason(e.target.value)} />
            </Field>
          </form>
        </Modal>
      )}
    </section>
  );
}
