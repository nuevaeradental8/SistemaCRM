import { useCallback, useMemo, useState, type FormEvent } from 'react';
import { useSearchParams } from 'react-router';
import { useAuth } from '../../app/auth';
import { SectionHeader, useFab } from '../../app/Layout';
import { SECTIONS } from '../../app/nav';
import { Empty, errorText, Field, Modal, useToast } from '../../components/ui';
import { api, downloadPdf } from '../../lib/api';
import { fmtDateTime } from '../../lib/format';
import { useDistributors } from '../inventory/api';
import { usePublicSettings } from '../orders/api';
import { useRestockAlerts } from '../whatsapp/api';
import { GoodsReceiptModal } from './GoodsReceiptModal';
import { orderText, poStatusPill, useGoodsReceipts, usePurchaseOrders, usePurchasingRefresh, useReplenishment, waLink, type PurchaseOrder, type Replenishment } from './api';

const TABS = SECTIONS.find((s) => s.id === 'inventario')!.tabs;
type Group = Replenishment['groups'][number];

/** 7.7 Reposición y compras: lista por distribuidor, pedidos a distribuidores, recepción e ingresos de mercadería. */
export function ReplenishmentPage() {
  const { can } = useAuth();
  const [sp] = useSearchParams();
  const [distributorId, setDistributorId] = useState(sp.get('distributorId') ?? '');
  const [view, setView] = useState<'reponer' | 'todo'>('reponer');
  const [factor, setFactor] = useState<number | undefined>(undefined);
  const [receiving, setReceiving] = useState<{ distributorId?: string; purchaseOrderId?: string } | null>(null);
  const data = useReplenishment({ distributorId: distributorId || undefined, factor, view }).data;
  const distributors = useDistributors().data ?? [];
  const canBuy = can('purchasing.manage');
  const canReceive = can('goodsReceipts.create');
  const openReceive = useCallback(() => setReceiving({ distributorId: distributorId || undefined }), [distributorId]);
  useFab(useMemo(() => (canReceive ? { label: 'Cargar mercadería', onClick: openReceive } : null), [canReceive, openReceive]));
  const s = data?.summary;

  return (
    <>
      <SectionHeader
        title="Inventario"
        tabs={TABS}
        actions={
          canReceive && (
            <button className="btn pri desk" onClick={openReceive} data-write>
              Cargar mercadería
            </button>
          )
        }
      />
      <div className="strip">
        <div className="stat">
          <div className="l">Variantes bajo mínimo</div>
          <div className="v num">{s?.below ?? '—'}</div>
        </div>
        <div className="stat">
          <div className="l">Sin stock</div>
          <div className="v num" style={{ color: s?.outOfStock ? 'var(--bad)' : undefined }}>
            {s?.outOfStock ?? '—'}
          </div>
        </div>
        <div className="stat">
          <div className="l">Distribuidores a pedir</div>
          <div className="v num">{s?.distributors ?? '—'}</div>
        </div>
        <div className="stat">
          <div className="l">Unidades sugeridas</div>
          <div className="v num">{s?.units ?? '—'}</div>
        </div>
      </div>
      {can('purchasing.manage') && <WaitingCustomers />}
      <section className="panel" style={{ marginBottom: 16 }}>
        <div className="panel-b formgrid">
          <Field label="Distribuidor">
            <select value={distributorId} onChange={(e) => setDistributorId(e.target.value)}>
              <option value="">Todos</option>
              {distributors.map((d) => (
                <option key={d.id} value={d.id}>
                  {d.name}
                </option>
              ))}
            </select>
          </Field>
          <Field label="Mostrar">
            <select value={view} onChange={(e) => setView(e.target.value as 'reponer' | 'todo')}>
              <option value="reponer">Solo lo que hay que reponer</option>
              <option value="todo">Todo, para definir mínimos</option>
            </select>
          </Field>
          <Field label="Reponer hasta">
            <select value={factor ?? data?.factor ?? 1} onChange={(e) => setFactor(Number(e.target.value))}>
              <option value={1}>El mínimo</option>
              <option value={2}>2 veces el mínimo</option>
              <option value={3}>3 veces el mínimo</option>
            </select>
          </Field>
        </div>
      </section>
      {data && data.groups.length === 0 && (
        <section className="panel" style={{ marginBottom: 16 }}>
          <Empty title="No hay nada por debajo del mínimo">
            <span>Elegí "Todo, para definir mínimos" para revisar o cambiar los mínimos.</span>
          </Empty>
        </section>
      )}
      {data?.groups.map((g) => <DistributorGroup key={g.distributor.id ?? 'none'} g={g} canBuy={canBuy} canEditMin={can('products.edit')} />)}
      {canBuy && <PurchaseOrdersPanel onReceive={(po) => setReceiving({ distributorId: po.distributorId, purchaseOrderId: po.id })} canReceive={canReceive} />}
      {canReceive && <ReceiptsPanel />}
      {receiving && <GoodsReceiptModal distributorId={receiving.distributorId} purchaseOrderId={receiving.purchaseOrderId} onClose={() => setReceiving(null)} />}
    </>
  );
}

function DistributorGroup({ g, canBuy, canEditMin }: { g: Group; canBuy: boolean; canEditMin: boolean }) {
  const toast = useToast();
  const refresh = usePurchasingRefresh();
  const business = usePublicSettings().data?.business.name ?? 'Nueva Era Dental';
  const [qty, setQty] = useState<Record<string, number>>({});
  const [via, setVia] = useState<'whatsapp' | 'copiado' | 'ninguno'>('ninguno');
  const [busy, setBusy] = useState(false);
  const d = g.distributor;
  const lines = g.items.map((i) => ({ ...i, qty: qty[i.variantId] ?? i.suggested })).filter((i) => i.qty > 0);
  const text = orderText(d.name, business, lines);
  const units = lines.reduce((a, l) => a + l.qty, 0);

  const copy = async () => {
    try {
      await navigator.clipboard.writeText(text);
      setVia('copiado');
      toast('Pedido copiado');
    } catch {
      toast('No se pudo copiar', true);
    }
  };
  const register = async () => {
    if (!d.id) return;
    setBusy(true);
    try {
      const po = await api<PurchaseOrder>('/purchase-orders', { method: 'POST', body: { distributorId: d.id, items: lines.map((l) => ({ productId: l.productId, variantId: l.variantId, qty: l.qty })), sentVia: via } });
      setQty({});
      await refresh();
      toast(`${po.number} registrado a ${d.name} · queda como mercadería en camino`);
    } catch (e) {
      toast(errorText(e), true);
    } finally {
      setBusy(false);
    }
  };
  const setMin = async (productId: string, variantId: string, minStock: number) => {
    try {
      await api(`/products/${productId}/min-stock`, { method: 'PATCH', body: { minStock, variantId } });
      await refresh();
    } catch (e) {
      toast(errorText(e), true);
    }
  };

  return (
    <section className="panel" style={{ marginBottom: 16 }} aria-label={`Reposición de ${d.name}`}>
      <div className="panel-h" style={{ flexWrap: 'wrap', gap: 8 }}>
        <div className="stack" style={{ gap: 2 }}>
          <h2>{d.name}</h2>
          <span className="sub2">
            {[d.contactName, d.phone, d.paymentTerms && `pago ${d.paymentTerms}`, d.leadTimeDays !== null && `entrega en ${d.leadTimeDays} día${d.leadTimeDays === 1 ? '' : 's'}`].filter(Boolean).join(' · ')}
          </span>
        </div>
        {canBuy && d.id && units > 0 && (
          <div className="row" style={{ gap: 6 }}>
            <button className="btn sm" onClick={copy}>
              Copiar pedido
            </button>
            {d.phone && (
              <a className="btn sm" href={waLink(d.phone, text)} target="_blank" rel="noreferrer" onClick={() => setVia('whatsapp')}>
                Enviar por WhatsApp
              </a>
            )}
            <button className="btn sm pri" onClick={register} disabled={busy} data-write>
              Registrar pedido ({units} u.)
            </button>
          </div>
        )}
      </div>
      <div className="tablewrap">
        <table className="rt">
          <thead>
            <tr>
              <th>Producto</th>
              <th>Variante</th>
              <th className="r">Stock</th>
              <th className="r">En camino</th>
              <th className="r">Mínimo</th>
              <th className="r">Sugerido</th>
              <th className="r">A pedir</th>
              <th>Estado</th>
            </tr>
          </thead>
          <tbody>
            {g.items.map((i) => (
              <tr key={i.variantId}>
                <td data-label="Producto" className="full">
                  {i.name}
                  <div className="mono sub2">{i.sku}</div>
                </td>
                <td data-label="Variante">{i.variantName}</td>
                <td data-label="Stock" className="r num">
                  {i.stock}
                </td>
                <td data-label="En camino" className="r num">
                  {i.inTransit || '—'}
                </td>
                <td data-label="Mínimo" className="r">
                  {canEditMin ? (
                    <input
                      className="numin"
                      inputMode="numeric"
                      key={`${i.variantId}-${i.minStock}`}
                      defaultValue={i.minStock}
                      aria-label={`Mínimo de ${i.name} ${i.variantName}`}
                      onBlur={(e) => {
                        const n = Math.max(0, Math.round(Number(e.target.value) || 0));
                        if (n !== i.minStock) void setMin(i.productId, i.variantId, n);
                      }}
                    />
                  ) : (
                    <span className="num">{i.minStock}</span>
                  )}
                </td>
                <td data-label="Sugerido" className="r num muted">
                  {i.suggested}
                </td>
                <td data-label="A pedir" className="r">
                  {canBuy ? (
                    <input
                      className="numin"
                      inputMode="numeric"
                      value={qty[i.variantId] ?? i.suggested}
                      aria-label={`A pedir de ${i.name} ${i.variantName}`}
                      onChange={(e) => setQty({ ...qty, [i.variantId]: Math.max(0, Math.round(Number(e.target.value.replace(/\D/g, '')) || 0)) })}
                    />
                  ) : (
                    <span className="num">{i.suggested}</span>
                  )}
                </td>
                <td data-label="Estado">
                  <span className={`pill ${i.outOfStock ? 'p-bad' : i.below ? 'p-warn' : 'p-ok'}`}>{i.outOfStock ? 'Sin stock' : i.below ? 'Bajo mínimo' : 'OK'}</span>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </section>
  );
}

function PurchaseOrdersPanel({ onReceive, canReceive }: { onReceive: (po: PurchaseOrder) => void; canReceive: boolean }) {
  const toast = useToast();
  const refresh = usePurchasingRefresh();
  const list = usePurchaseOrders().data ?? [];
  const [partial, setPartial] = useState<PurchaseOrder | null>(null);
  const [cancelling, setCancelling] = useState<PurchaseOrder | null>(null);
  const pending = list.filter((o) => o.status === 'pedido' || o.status === 'recibido_parcial').length;
  const receiveAll = async (po: PurchaseOrder) => {
    try {
      const r = await api<{ number: string }>(`/purchase-orders/${po.id}/receive`, { method: 'POST', headers: { 'Idempotency-Key': crypto.randomUUID() }, body: { version: po.version } });
      await refresh();
      toast(`${po.number} recibido · ${r.number} · stock actualizado`);
    } catch (e) {
      toast(errorText(e), true);
    }
  };
  return (
    <section className="panel" style={{ marginBottom: 16 }} aria-label="Pedidos a distribuidores">
      <div className="panel-h">
        <h2>Pedidos a distribuidores</h2>
        <span className="muted">
          {pending} pendiente{pending === 1 ? '' : 's'}
        </span>
      </div>
      {list.length === 0 ? (
        <Empty title="Todavía no hay pedidos a distribuidores" />
      ) : (
        <div className="tablewrap">
          <table className="rt">
            <thead>
              <tr>
                <th>Pedido</th>
                <th>Fecha</th>
                <th>Distribuidor</th>
                <th>Detalle</th>
                <th className="r">Unidades</th>
                <th>Estado</th>
                <th />
              </tr>
            </thead>
            <tbody>
              {list.map((o) => {
                const [cls, label] = poStatusPill[o.status];
                const open = o.status === 'pedido' || o.status === 'recibido_parcial';
                return (
                  <tr key={o.id}>
                    <td data-label="Pedido" className="mono">
                      {o.number}
                    </td>
                    <td data-label="Fecha" className="num">
                      {fmtDateTime(o.createdAt).split(' ')[0]}
                    </td>
                    <td data-label="Distribuidor">{o.distributorName}</td>
                    <td data-label="Detalle" className="muted">
                      {o.items.map((i) => `${i.qtyOrdered}× ${i.name} ${i.variantName}${i.qtyReceived ? ` (llegaron ${i.qtyReceived})` : ''}`).join(', ')}
                    </td>
                    <td data-label="Unidades" className="r num">
                      {o.units}
                      {o.pending > 0 && o.pending < o.units && <div className="sub2">faltan {o.pending}</div>}
                    </td>
                    <td data-label="Estado">
                      <span className={`pill ${cls}`}>{label}</span>
                    </td>
                    <td className="r full">
                      <span className="row" style={{ gap: 4, justifyContent: 'flex-end' }}>
                        <button className="btn sm" onClick={() => downloadPdf(`/purchase-orders/${o.id}/pdf`).catch((e) => toast(errorText(e), true))}>
                          PDF
                        </button>
                        {open && canReceive && (
                          <>
                            <button className="btn sm" onClick={() => onReceive(o)} data-write>
                              Cargar remito
                            </button>
                            <button className="btn sm" onClick={() => setPartial(o)} data-write>
                              Recibir parte
                            </button>
                            <button className="btn sm pri" onClick={() => receiveAll(o)} data-write aria-label={`Recibir completo ${o.number}`}>
                              Recibir completo
                            </button>
                          </>
                        )}
                        {o.status === 'pedido' && o.pending === o.units && (
                          <button className="btn sm danger" onClick={() => setCancelling(o)} data-write>
                            Cancelar
                          </button>
                        )}
                      </span>
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      )}
      {partial && <PartialModal po={partial} onClose={() => setPartial(null)} />}
      {cancelling && <CancelModal po={cancelling} onClose={() => setCancelling(null)} />}
    </section>
  );
}

function PartialModal({ po, onClose }: { po: PurchaseOrder; onClose: () => void }) {
  const toast = useToast();
  const refresh = usePurchasingRefresh();
  const [q, setQ] = useState<Record<string, number>>(Object.fromEntries(po.items.map((i) => [i.variantId, Math.max(0, i.qtyOrdered - i.qtyReceived)])));
  const [error, setError] = useState<string | null>(null);
  const [key] = useState(() => crypto.randomUUID());
  const submit = async (e: FormEvent) => {
    e.preventDefault();
    try {
      const r = await api<{ number: string }>(`/purchase-orders/${po.id}/receive`, { method: 'POST', headers: { 'Idempotency-Key': key }, body: { items: Object.entries(q).map(([variantId, qty]) => ({ variantId, qty })), version: po.version } });
      await refresh();
      toast(`${r.number} ingresado`);
      onClose();
    } catch (err) {
      setError(errorText(err));
    }
  };
  return (
    <Modal
      title={`Recibir parte de ${po.number}`}
      onClose={onClose}
      footer={
        <>
          <button className="btn" type="button" onClick={onClose}>
            Cancelar
          </button>
          <button className="btn pri" form="po-partial" data-write>
            Ingresar lo recibido
          </button>
        </>
      }
    >
      <form id="po-partial" className="stack" onSubmit={submit}>
        {po.items.map((i) => (
          <Field key={i.variantId} label={`${i.name} ${i.variantName} (pedido ${i.qtyOrdered}, llegaron ${i.qtyReceived})`}>
            <input inputMode="numeric" value={q[i.variantId] ?? 0} onChange={(e) => setQ({ ...q, [i.variantId]: Math.max(0, Number(e.target.value.replace(/\D/g, '')) || 0) })} />
          </Field>
        ))}
        {error && (
          <div className="banner bad" role="alert">
            {error}
          </div>
        )}
      </form>
    </Modal>
  );
}

function CancelModal({ po, onClose }: { po: PurchaseOrder; onClose: () => void }) {
  const toast = useToast();
  const refresh = usePurchasingRefresh();
  const [reason, setReason] = useState('');
  const [error, setError] = useState<string | null>(null);
  const submit = async (e: FormEvent) => {
    e.preventDefault();
    try {
      await api(`/purchase-orders/${po.id}/cancel`, { method: 'POST', body: { reason, version: po.version } });
      await refresh();
      toast(`${po.number} cancelado`);
      onClose();
    } catch (err) {
      setError(errorText(err));
    }
  };
  return (
    <Modal
      title={`Cancelar ${po.number}`}
      onClose={onClose}
      footer={
        <>
          <button className="btn" type="button" onClick={onClose}>
            Volver
          </button>
          <button className="btn pri" form="po-cancel" disabled={reason.trim().length < 3} data-write>
            Cancelar pedido
          </button>
        </>
      }
    >
      <form id="po-cancel" className="stack" onSubmit={submit}>
        <Field label="Motivo">
          <input value={reason} onChange={(e) => setReason(e.target.value)} placeholder="Se pidió de más, el distribuidor no tiene…" />
        </Field>
        {error && (
          <div className="banner bad" role="alert">
            {error}
          </div>
        )}
      </form>
    </Modal>
  );
}

function ReceiptsPanel() {
  const list = useGoodsReceipts().data ?? [];
  return (
    <section className="panel" aria-label="Ingresos de mercadería">
      <div className="panel-h">
        <h2>Ingresos de mercadería</h2>
        <span className="muted">{list.length} registros</span>
      </div>
      {list.length === 0 ? (
        <Empty title="Todavía no hay ingresos" />
      ) : (
        <div className="tablewrap">
          <table className="rt">
            <thead>
              <tr>
                <th>Ingreso</th>
                <th>Fecha</th>
                <th>Distribuidor</th>
                <th>Comprobante</th>
                <th>Origen</th>
                <th className="r">Unidades</th>
                <th>Pedido</th>
                <th>Usuario</th>
              </tr>
            </thead>
            <tbody>
              {list.map((r) => (
                <tr key={r.id}>
                  <td data-label="Ingreso" className="mono">
                    {r.number}
                  </td>
                  <td data-label="Fecha" className="num">
                    {fmtDateTime(r.at).split(' ')[0]}
                  </td>
                  <td data-label="Distribuidor">{r.distributorName}</td>
                  <td data-label="Comprobante">
                    {[r.docType, r.docNumber].filter(Boolean).join(' ')}
                    {r.fileUrl && (
                      <>
                        {' · '}
                        <a href={r.fileUrl} target="_blank" rel="noreferrer">
                          archivo
                        </a>
                      </>
                    )}
                  </td>
                  <td data-label="Origen" className="muted">
                    {r.extractedBy === 'ia' ? 'Leído del comprobante' : 'Cargado a mano'}
                  </td>
                  <td data-label="Unidades" className="r num">
                    {r.units}
                  </td>
                  <td data-label="Pedido" className="mono">
                    {r.purchaseOrder?.number ?? '—'}
                  </td>
                  <td data-label="Usuario">{r.userName ?? '—'}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </section>
  );
}

/** Clientes que pidieron por WhatsApp que les avisemos cuando ingrese algo sin stock (10.3). Se avisa solo al cargar mercadería. */
function WaitingCustomers() {
  const toast = useToast();
  const alerts = useRestockAlerts();
  if (!alerts.data?.length) return null;
  const cancel = async (id: string) => {
    try {
      await api(`/restock-alerts/${id}/cancel`, { method: 'POST' });
      await alerts.refetch();
      toast('Aviso cancelado');
    } catch (e) {
      toast(errorText(e), true);
    }
  };
  return (
    <section className="panel" style={{ marginBottom: 16 }}>
      <div className="panel-h">
        <h2>Clientes esperando</h2>
        <span className="pill p-info">{alerts.data.length}</span>
      </div>
      <div className="panel-b stack" style={{ gap: 6 }}>
        <p className="sub" style={{ margin: 0 }}>Al cargar la mercadería, el sistema les avisa por WhatsApp.</p>
        {alerts.data.map((a) => (
          <div key={a.id} className="row" style={{ justifyContent: 'space-between', gap: 8, borderBottom: '1px solid var(--line)', paddingBottom: 6 }}>
            <span>
              <b>{a.customer?.name ?? '—'}</b> espera {a.product?.name} <span className="mono">{a.variant?.name}</span>
              <span className="sub2"> · desde {fmtDateTime(a.createdAt).split(' ')[0]}</span>
            </span>
            <button className="btn sm" onClick={() => void cancel(a.id)} data-write>
              Cancelar aviso
            </button>
          </div>
        ))}
      </div>
    </section>
  );
}
