import { formatARS, lineNet, priceOverrideCheck, totalsOf } from '@ned/shared';
import { useQueries } from '@tanstack/react-query';
import { useMemo, useState, type FormEvent } from 'react';
import { useAuth } from '../../app/auth';
import { errorText, Field, Modal, useToast } from '../../components/ui';
import { api } from '../../lib/api';
import { useCustomers } from '../customers/api';
import { useProducts, type Product } from '../inventory/api';
import { useOrdersRefresh, usePublicSettings, useQuotes, type Draft, type Order, type Quote } from './api';

interface EditorLine {
  productId: string;
  variantId: string;
  sku: string;
  name: string;
  variantName: string;
  qty: number;
  unitPriceCents: number;
  discountPct: number;
  vatRate: number;
  /** Precio y referencia de lista con que llegó el renglón (para saber si se cambió). */
  origUnit: number | null;
  origList: number | null;
}

const toLine = (i: NonNullable<Draft['items']>[number], keep: boolean): EditorLine => ({
  ...i,
  origUnit: keep ? i.unitPriceCents : null,
  origList: keep ? i.listPriceCentsAtEntry : null,
});
const pesos = (c: number) => String(c / 100).replace('.', ',');
const toCents = (s: string) => {
  const n = Number(s.replace(/\./g, '').replace(',', '.'));
  return Number.isFinite(n) && n >= 0 ? Math.round(n * 100) : null;
};

/**
 * Ventana de carga de pedidos y presupuestos (7.1, 12.4.4): precios fijados, descuento por renglón y general,
 * "Usar precios de lista". En celular ocupa toda la pantalla y cada renglón es una tarjeta con − / +.
 */
export function OrderEditor({ draft, onClose, onSaved }: { draft: Draft; onClose: () => void; onSaved?: (r: Order | Quote) => void }) {
  const { can } = useAuth();
  const toast = useToast();
  const refresh = useOrdersRefresh();
  const settings = usePublicSettings().data;
  const customers = useCustomers({}).data?.items ?? [];
  const isOrder = draft.kind === 'pedido';
  const editing = !!draft.editId;
  const keepPrices = editing || !!draft.fromQuote;
  const [customerId, setCustomerId] = useState(draft.customerId ?? '');
  const [lines, setLines] = useState<EditorLine[]>(() => (draft.items ?? []).map((i) => toLine(i, keepPrices)));
  const [discountPct, setDiscountPct] = useState(draft.discountPct ?? 0);
  const [method, setMethod] = useState(draft.payment?.method ?? '');
  const [installments, setInstallments] = useState(draft.payment?.installments ?? 3);
  const [deliveryNote, setDeliveryNote] = useState(draft.deliveryNote ?? '');
  const [notes, setNotes] = useState(draft.notes ?? '');
  const [validityDays, setValidityDays] = useState<number | ''>('');
  const [fromQuote, setFromQuote] = useState(draft.fromQuote);
  const [picking, setPicking] = useState(lines.length === 0);
  const [openLine, setOpenLine] = useState<number | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const customer = customers.find((c) => c.id === customerId);
  const methods = [...(settings?.orderPaymentMethods ?? []), ...(customer?.circulo.member ? [{ key: 'circulo', label: 'Círculo' }] : [])];
  const effectiveMethod = methods.some((m) => m.key === method) ? method : methods.some((m) => m.key === customer?.preferredPayment) ? customer!.preferredPayment : (methods[0]?.key ?? '');

  // Stock, costo y precio de lista vigentes de cada producto del documento.
  const productQueries = useQueries({
    queries: [...new Set(lines.map((l) => l.productId))].map((id) => ({ queryKey: ['products', 'one', id], queryFn: () => api<Product>(`/products/${id}`) })),
  });
  const products = new Map(productQueries.flatMap((q) => (q.data ? [[q.data.id, q.data] as const] : [])));

  const totals = totalsOf(lines, discountPct);
  const listRef = (l: EditorLine) => (l.origUnit !== null && l.unitPriceCents === l.origUnit && l.origList !== null ? l.origList : (products.get(l.productId)?.priceCents ?? l.unitPriceCents));
  const maxPct = settings?.limits.maxDiscountPct ?? 0;
  const checks = lines.map((l) => priceOverrideCheck({ ...l, listPriceCentsAtEntry: listRef(l), costCents: products.get(l.productId)?.lastCostCents }, discountPct, maxPct, settings?.allowBelowCost ?? false));
  const needsAdmin = checks.some((c) => c.needsUnlimited) && !can('lines.priceOverrideUnlimited');
  const short = lines.filter((l) => {
    const v = products.get(l.productId)?.variants.find((x) => x.id === l.variantId);
    return v && v.stock < l.qty;
  });
  const credit = isOrder && effectiveMethod === 'cuenta_corriente' && customer ? { balance: customer.balanceCents, limit: customer.creditLimitCents, after: customer.balanceCents + totals.totalCents } : null;

  const setLine = (i: number, patch: Partial<EditorLine>) => setLines((ls) => ls.map((l, k) => (k === i ? { ...l, ...patch } : l)));
  const add = (p: Product, variantId: string) => {
    const v = p.variants.find((x) => x.id === variantId)!;
    setLines((ls) => {
      const k = ls.findIndex((l) => l.variantId === variantId);
      if (k >= 0) return ls.map((l, j) => (j === k ? { ...l, qty: l.qty + 1 } : l));
      return [...ls, { productId: p.id, variantId, sku: p.sku, name: p.name, variantName: v.name, qty: 1, unitPriceCents: p.priceCents, discountPct: 0, vatRate: p.vatRate, origUnit: null, origList: null }];
    });
  };
  const useListPrices = () => {
    setLines((ls) => ls.map((l) => ({ ...l, unitPriceCents: products.get(l.productId)?.priceCents ?? l.unitPriceCents })));
    toast('Precios de lista aplicados');
  };
  const startFromQuote = (q: Quote | undefined) => {
    setFromQuote(q ? { id: q.id, number: q.number, version: q.version, prospect: q.contact && !q.customerId ? q.customer?.name : undefined } : undefined);
    if (!q) return;
    setCustomerId(q.customerId ?? '');
    setLines(q.items.map((i) => toLine(i, true)));
    setDiscountPct(q.discountPct);
  };

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    setError(null);
    setBusy(true);
    const items = lines.map((l) => ({ productId: l.productId, variantId: l.variantId, qty: l.qty, unitPriceCents: l.unitPriceCents, discountPct: l.discountPct }));
    const payment = { method: effectiveMethod, ...(effectiveMethod === 'circulo' && { installments }) };
    try {
      let saved: Order | Quote;
      if (isOrder && fromQuote) saved = await api<Order>(`/quotes/${fromQuote.id}/convert`, { method: 'POST', body: { items, discountPct, payment, deliveryNote, quoteVersion: fromQuote.version, ...(fromQuote.prospect && { customerId }) } });
      else if (isOrder && editing) saved = await api<Order>(`/orders/${draft.editId}`, { method: 'PATCH', body: { items, discountPct, payment, deliveryNote, version: draft.version } });
      else if (isOrder) saved = await api<Order>('/orders', { method: 'POST', body: { customerId, items, discountPct, payment, deliveryNote, ...(draft.repeatOf && { repeatOfOrderId: draft.repeatOf.id }) } });
      else if (editing) saved = await api<Quote>(`/quotes/${draft.editId}`, { method: 'PATCH', body: { items, discountPct, notes, version: draft.version, ...(validityDays && { validityDays }) } });
      else saved = await api<Quote>('/quotes', { method: 'POST', body: { customerId, items, discountPct, notes, ...(validityDays && { validityDays }) } });
      await refresh();
      toast(editing ? `${saved.number} actualizado` : isOrder ? `Pedido ${saved.number} creado${fromQuote ? ` a partir de ${fromQuote.number}` : ''}` : `Presupuesto ${saved.number} guardado como borrador`);
      onSaved?.(saved);
      onClose();
    } catch (err) {
      setError(errorText(err));
    } finally {
      setBusy(false);
    }
  };

  const title = editing ? `Editar ${draft.editNumber}` : isOrder ? 'Cargar pedido' : 'Nuevo presupuesto';
  const saveLabel = editing ? 'Guardar cambios' : isOrder ? (fromQuote ? `Crear pedido desde ${fromQuote.number}` : 'Crear pedido') : 'Guardar presupuesto';
  const validity = settings?.quotes.defaultValidityDays ?? 7;

  return (
    <Modal
      title={title}
      wide
      onClose={onClose}
      footer={
        <>
          <span className="num monly" style={{ fontWeight: 700 }}>
            {formatARS(totals.totalCents)}
          </span>
          <span style={{ flex: 1 }} className="desk" />
          <button className="btn" type="button" onClick={onClose}>
            Cancelar
          </button>
          <button className="btn pri" form="editor" disabled={busy || (!customerId && !editing) || lines.length === 0 || needsAdmin} data-write>
            {saveLabel}
          </button>
        </>
      }
    >
      <form id="editor" className="stack" onSubmit={submit} style={{ gap: 14 }}>
        {draft.repeatOf && <p className="sub">Repetición de {draft.repeatOf.number} con precios vigentes.</p>}
        {isOrder && !editing && !draft.repeatOf && <QuotePick value={fromQuote?.id ?? ''} onPick={startFromQuote} />}
        <div className="formgrid">
          <Field label="Cliente">
            <select value={customerId} onChange={(e) => setCustomerId(e.target.value)} disabled={editing || (!!fromQuote && !fromQuote.prospect)} required={!editing}>
              <option value="">{draft.prospect ? `${draft.prospect} (WhatsApp, sin cliente)` : 'Elegí un cliente'}</option>
              {customers.map((c) => (
                <option key={c.id} value={c.id}>
                  {c.name}
                </option>
              ))}
            </select>
          </Field>
          {isOrder ? (
            <Field label="Forma de pago">
              <select value={effectiveMethod} onChange={(e) => setMethod(e.target.value)}>
                {methods.map((m) => (
                  <option key={m.key} value={m.key}>
                    {m.label}
                    {m.key === customer?.preferredPayment ? ' (habitual)' : ''}
                  </option>
                ))}
              </select>
            </Field>
          ) : (
            <Field label="Validez">
              <select value={validityDays} onChange={(e) => setValidityDays(e.target.value ? Number(e.target.value) : '')}>
                <option value="">{editing ? 'Sin cambios' : `${validity} días (por defecto)`}</option>
                {[7, 15, 30].filter((n) => editing || n !== validity).map((n) => (
                  <option key={n} value={n}>
                    {n} días
                  </option>
                ))}
              </select>
            </Field>
          )}
          {isOrder && effectiveMethod === 'circulo' && (
            <Field label="Cuotas del Círculo">
              <select value={installments} onChange={(e) => setInstallments(Number(e.target.value))}>
                {[1, 3, 6].map((n) => (
                  <option key={n} value={n}>
                    {n === 1 ? '1 pago' : `${n} cuotas`}
                  </option>
                ))}
              </select>
            </Field>
          )}
          {isOrder ? (
            <Field label="Nota para el reparto" className="full">
              <input type="text" value={deliveryNote} onChange={(e) => setDeliveryNote(e.target.value)} placeholder="Ej.: entregar después de las 15 hs" maxLength={300} />
            </Field>
          ) : (
            <Field label="Notas" className="full">
              <input type="text" value={notes} onChange={(e) => setNotes(e.target.value)} maxLength={500} />
            </Field>
          )}
        </div>

        {/* 7.1: primero el buscador y debajo los productos elegidos. */}
        {picking ? (
          <ProductPicker onPick={add} onClose={() => setPicking(false)} />
        ) : (
          <button type="button" className="btn sm" onClick={() => setPicking(true)} style={{ alignSelf: 'flex-start' }}>
            + Agregar producto
          </button>
        )}

        <div className="elines" role="list" aria-label="Renglones">
          {lines.map((l, i) => {
            const p = products.get(l.productId);
            const v = p?.variants.find((x) => x.id === l.variantId);
            const ref = listRef(l);
            return (
              <div key={l.variantId} className={`eline${openLine === i ? ' open' : ''}`} role="listitem">
                <button type="button" className="eline-p" onClick={() => setOpenLine(openLine === i ? null : i)} aria-expanded={openLine === i}>
                  <b>{l.name}</b>
                  <span className="sub2">
                    {l.variantName}
                    {v && ` · ${v.stock} en stock`}
                    {l.unitPriceCents !== ref && ` · lista ${formatARS(ref)}`}
                    {l.discountPct > 0 && ` · desc. ${l.discountPct}%`}
                  </span>
                </button>
                <div className="stepper">
                  <button type="button" className="btn sm" aria-label={`Restar ${l.name}`} onClick={() => setLine(i, { qty: Math.max(1, l.qty - 1) })} disabled={l.qty <= 1}>
                    −
                  </button>
                  <input type="text" inputMode="numeric" aria-label={`Cantidad de ${l.name} ${l.variantName}`} value={l.qty} onChange={(e) => setLine(i, { qty: Math.max(1, Math.min(100_000, Number(e.target.value.replace(/\D/g, '')) || 1)) })} />
                  <button type="button" className="btn sm" aria-label={`Sumar ${l.name}`} onClick={() => setLine(i, { qty: l.qty + 1 })}>
                    +
                  </button>
                </div>
                <label className="eline-price">
                  <span>Precio unit.</span>
                  <input type="text" inputMode="decimal" aria-label={`Precio de ${l.name} ${l.variantName}`} defaultValue={pesos(l.unitPriceCents)} key={`${l.variantId}-${l.unitPriceCents}`} onBlur={(e) => {
                    const c = toCents(e.target.value);
                    if (c !== null) setLine(i, { unitPriceCents: c });
                  }} />
                </label>
                <label className="eline-disc">
                  <span>Desc. %</span>
                  <input type="text" inputMode="decimal" aria-label={`Descuento de ${l.name} ${l.variantName}`} value={l.discountPct} onChange={(e) => setLine(i, { discountPct: Math.min(100, Math.max(0, Number(e.target.value.replace(',', '.')) || 0)) })} />
                </label>
                <b className="num eline-amt">{formatARS(lineNet(l.unitPriceCents, l.qty, l.discountPct))}</b>
                <button type="button" className="iconbtn eline-x" aria-label={`Quitar ${l.name} ${l.variantName}`} onClick={() => setLines((ls) => ls.filter((_, k) => k !== i))}>
                  ✕
                </button>
                {checks[i]?.needsUnlimited && <span className="eline-warn pill p-warn">{checks[i]!.belowCost ? 'Bajo costo' : `Descuento ${checks[i]!.effectivePct}%`}</span>}
              </div>
            );
          })}
          {lines.length === 0 && <p className="sub">Agregá productos con el buscador.</p>}
        </div>

        <div className="row" style={{ justifyContent: 'space-between', alignItems: 'flex-end' }}>
          <div className="row">
            <button type="button" className="btn sm" onClick={useListPrices} disabled={lines.length === 0}>
              Usar precios de lista
            </button>
          </div>
          <label className="field" style={{ flexDirection: 'row', alignItems: 'center', gap: 8 }}>
            <span>Descuento general %</span>
            <input type="text" inputMode="decimal" value={discountPct} onChange={(e) => setDiscountPct(Math.min(100, Math.max(0, Number(e.target.value.replace(',', '.')) || 0)))} style={{ width: 80 }} />
          </label>
        </div>

        <div className="totals num">
          <div>
            <span>Subtotal</span>
            <span>{formatARS(totals.grossCents)}</span>
          </div>
          {totals.discountCents > 0 && (
            <div>
              <span>Descuentos</span>
              <span>−{formatARS(totals.discountCents)}</span>
            </div>
          )}
          <div>
            <span>Neto</span>
            <span>{formatARS(totals.netCents)}</span>
          </div>
          <div>
            <span>IVA</span>
            <span>{formatARS(totals.vatCents)}</span>
          </div>
          <div className="big">
            <span>Total con IVA</span>
            <span>{formatARS(totals.totalCents)}</span>
          </div>
        </div>

        {needsAdmin && (
          <div className="alert p-warn" role="alert">
            Supera el descuento máximo de {maxPct}% o queda bajo costo. Lo tiene que cargar un administrador.
          </div>
        )}
        {credit &&
          (credit.after > credit.limit ? (
            <div className="alert p-bad">
              <b>Supera el tope de cuenta corriente.</b> Saldo {formatARS(credit.balance)} + este pedido {formatARS(totals.totalCents)} = {formatARS(credit.after)}, y el tope es {formatARS(credit.limit)}
              {credit.limit === 0 && ' (sin cuenta corriente habilitada)'}. Al confirmarlo se pide autorización.
            </div>
          ) : (
            <div className="alert p-mute">
              Cuenta corriente: saldo {formatARS(credit.balance)} · con este pedido {formatARS(credit.after)} de un tope de {formatARS(credit.limit)}.
            </div>
          ))}
        {short.length > 0 && (
          <div className="alert p-warn">
            Sin stock suficiente: {short.map((l) => `${l.name} ${l.variantName}`).join(', ')}. {isOrder ? 'El pedido se crea igual, pero no se puede confirmar hasta que haya stock.' : 'Podés presupuestarlo con entrega a confirmar.'}
          </div>
        )}
        {error && (
          <div className="alert p-bad" role="alert">
            {error}
          </div>
        )}
      </form>
    </Modal>
  );
}

function QuotePick({ value, onPick }: { value: string; onPick: (q: Quote | undefined) => void }) {
  const { can } = useAuth();
  const q = useQuotes({}, can('quotes.manage'));
  const open = (q.data?.items ?? []).filter((x) => ['borrador', 'enviado', 'aceptado'].includes(x.status));
  if (!open.length) return null;
  return (
    <Field label="Partir de un presupuesto">
      <select value={value} onChange={(e) => onPick(open.find((x) => x.id === e.target.value))}>
        <option value="">Sin presupuesto</option>
        {open.map((x) => (
          <option key={x.id} value={x.id}>
            {x.number} · {x.customer?.name} · {formatARS(x.totals.totalCents)}
          </option>
        ))}
      </select>
    </Field>
  );
}

/** Buscador de productos: por nombre, SKU, marca o código de barras. Tocar una variante la agrega. */
export function ProductPicker({ onPick, onClose }: { onPick: (p: Product, variantId: string) => void; onClose: () => void }) {
  const [q, setQ] = useState('');
  const filter = useMemo(() => ({ q: q.trim() || undefined }), [q]);
  const list = useProducts(filter, 1);
  const items = (list.data?.items ?? []).filter((p) => p.active).slice(0, 6);
  return (
    <div className="picker panel">
      <div className="row" style={{ padding: 10, gap: 8 }}>
        <input type="search" aria-label="Buscar producto" placeholder="Buscar por nombre, SKU, marca o código" value={q} onChange={(e) => setQ(e.target.value)} style={{ flex: 1 }} />
        <button type="button" className="btn sm" onClick={onClose}>
          Listo
        </button>
      </div>
      <div className="picker-list">
        {items.map((p) => (
          <div key={p.id} className="picker-i">
            <div>
              <b>{p.name}</b>
              <div className="sub2">
                {p.sku} · {formatARS(p.priceCents)} + IVA
              </div>
            </div>
            <div className="row" style={{ gap: 6 }}>
              {p.variants.map((v) => (
                <button key={v.id} type="button" className="btn sm" onClick={() => onPick(p, v.id)} aria-label={`Agregar ${p.name} ${v.name}`}>
                  {v.name} <span className={v.stock === 0 ? 'bad' : 'muted'}>({v.stock})</span>
                </button>
              ))}
            </div>
          </div>
        ))}
        {list.data && items.length === 0 && <p className="sub" style={{ padding: 10 }}>Sin resultados.</p>}
      </div>
    </div>
  );
}
