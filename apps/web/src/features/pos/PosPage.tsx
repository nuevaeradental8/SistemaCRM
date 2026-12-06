import { formatARS, lineNet, paymentMethodLabel, totalsOf, VAT_RATES } from '@ned/shared';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useCallback, useDeferredValue, useEffect, useRef, useState, type KeyboardEvent } from 'react';
import { Link } from 'react-router';
import { useAuth } from '../../app/auth';
import { SectionHeader } from '../../app/Layout';
import { CameraScanner } from '../../components/CameraScanner';
import { errorText, Field, useToast } from '../../components/ui';
import { api, ApiError, downloadPdf } from '../../lib/api';
import { fmtTime } from '../../lib/format';
import { useCustomers } from '../customers/api';
import type { Product } from '../inventory/api';
import { OrderEditor } from '../orders/Editor';
import { usePublicSettings, type Draft } from '../orders/api';
import { useAddFromLookup, usePriceLookup, type LookupHit } from '../price-lookup/PriceLookup';
import { useCashRegister, usePaused, type PosDraft, type PosItem, type SaleResult } from '../billing/api';

type Sale = Omit<PosDraft, 'id' | 'consumidorFinalId'>;
const EMPTY: Sale = { customerId: null, items: [], discountPct: 0, posMethod: 'efectivo', buyerName: '', buyerDocument: '', docChoice: 'remito' };
const pesos = (c: number) => String(c / 100).replace('.', ',');
const toCents = (s: string) => {
  const n = Number(s.replace(/\./g, '').replace(',', '.'));
  return Number.isFinite(n) && n >= 0 ? Math.round(n * 100) : null;
};
const newKey = () => crypto.randomUUID();
const DOC_CHOICES = [
  ['remito', 'Solo remito'],
  ['remito_factura_a', 'Remito + Fact. A'],
  ['remito_factura_b', 'Remito + Fact. B'],
] as const;
const toInput = (s: Sale) => ({ ...s, docChoice: s.docChoice ?? 'remito', items: s.items.map(({ productId, variantId, qty, unitPriceCents, discountPct }) => ({ productId, variantId, qty, unitPriceCents, discountPct })) });

/** 7.5 Mostrador: lector de códigos, venta en curso guardada en el servidor, ventas en pausa, cobro con remito y caja del día. */
export function PosPage() {
  const { can, me } = useAuth();
  const toast = useToast();
  const qc = useQueryClient();
  const openLookup = usePriceLookup();
  const settings = usePublicSettings().data;
  const customers = useCustomers({}).data?.items ?? [];
  const paused = usePaused().data ?? [];
  const loaded = useQuery({ queryKey: ['pos-draft'], queryFn: () => api<PosDraft>('/pos/draft'), staleTime: Infinity, gcTime: 0 });
  const cfId = loaded.data?.consumidorFinalId ?? null;

  const [sale, setSale] = useState<Sale | null>(null);
  const [scanText, setScanText] = useState('');
  const [camera, setCamera] = useState(false);
  const [cash, setCash] = useState('');
  const [sheet, setSheet] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [exceeded, setExceeded] = useState<{ excess: number; limit: number; balance: number } | null>(null);
  const [last, setLast] = useState<SaleResult | null>(null);
  const [editor, setEditor] = useState<Draft | null>(null);
  const [flash, setFlash] = useState<string | null>(null);
  const scanRef = useRef<HTMLInputElement>(null);
  const key = useRef(newKey());
  const dirty = useRef(false);

  // Primera carga: la venta en curso del servidor (sobrevive a recargas, cambios de pantalla y al bloqueo).
  useEffect(() => {
    if (loaded.data && !sale) setSale({ customerId: loaded.data.customerId, items: loaded.data.items, discountPct: loaded.data.discountPct, posMethod: loaded.data.posMethod, buyerName: loaded.data.buyerName, buyerDocument: loaded.data.buyerDocument, docChoice: loaded.data.docChoice ?? 'remito' });
  }, [loaded.data, sale]);

  // 5.18: se guarda sola ~500 ms después de cada cambio.
  const save = useCallback(async (s: Sale) => {
    dirty.current = false;
    await api('/pos/draft', { method: 'PUT', body: toInput(s) });
  }, []);
  useEffect(() => {
    if (!sale || !dirty.current) return;
    const t = setTimeout(() => void save(sale).catch(() => undefined), 500);
    return () => clearTimeout(t);
  }, [sale, save]);
  // No se pierde al navegar ni al cerrar la pestaña: lo pendiente se guarda al salir.
  const latest = useRef<Sale | null>(null);
  latest.current = sale;
  useEffect(() => {
    const flush = () => {
      if (dirty.current && latest.current) {
        dirty.current = false;
        void api('/pos/draft', { method: 'PUT', body: toInput(latest.current), keepalive: true }).catch(() => undefined);
      }
    };
    window.addEventListener('pagehide', flush);
    return () => {
      window.removeEventListener('pagehide', flush);
      flush();
    };
  }, []);
  const change = (fn: (s: Sale) => Sale) => {
    dirty.current = true;
    setError(null);
    setExceeded(null);
    setSale((s) => fn(s ?? EMPTY));
  };
  const focusScan = () => {
    if (window.matchMedia('(min-width: 640px)').matches) scanRef.current?.focus();
  };
  const ready = sale !== null;
  useEffect(() => {
    if (ready && window.matchMedia('(min-width: 640px)').matches) scanRef.current?.focus();
  }, [ready]);

  const s = sale ?? EMPTY;
  const isCF = !!s.customerId && s.customerId === cfId;
  const customer = customers.find((c) => c.id === s.customerId);
  const totals = totalsOf(s.items, s.discountPct);
  const methods = settings?.posPaymentMethods ?? [];
  const method = s.posMethod;
  const units = s.items.reduce((a, i) => a + i.qty, 0);
  const cashCents = cash ? toCents(cash) : null;
  const change$ = method === 'efectivo' && cashCents !== null && cashCents >= totals.totalCents && totals.totalCents > 0 ? cashCents - totals.totalCents : null;
  const threshold = settings?.cfIdentificationThresholdCents ?? null;
  const needsBuyer = isCF && threshold !== null && totals.totalCents > threshold;

  // ---------- renglones ----------
  const add = useCallback(
    (it: Omit<PosItem, 'qty' | 'discountPct' | 'unitPriceCents'>) => {
      if (it.stock <= 0) return toast(`Sin stock de ${it.name} ${it.variantName}`);
      let ok = true;
      change((cur) => {
        const found = cur.items.find((i) => i.variantId === it.variantId);
        if (found && found.qty >= it.stock) {
          ok = false;
          return cur;
        }
        const items = found ? cur.items.map((i) => (i === found ? { ...i, qty: i.qty + 1 } : i)) : [...cur.items, { ...it, qty: 1, unitPriceCents: it.listPriceCents, discountPct: 0 }];
        return { ...cur, items };
      });
      if (!ok) toast(`No hay más stock de ${it.name} ${it.variantName}`);
      setFlash(it.variantId);
      setScanText('');
      focusScan();
    },
    [toast],
  );
  const fromHit = useCallback(
    (h: LookupHit) => {
      const ratio = h.priceCents ? h.priceWithVatCents / h.priceCents - 1 : 0.21;
      const vatRate = VAT_RATES.reduce((best, r) => (Math.abs(r / 10_000 - ratio) < Math.abs(best / 10_000 - ratio) ? r : best), 2100 as number);
      add({ productId: h.productId, variantId: h.variantId, sku: h.sku, name: h.name, variantName: h.variant, listPriceCents: h.priceCents, costCents: null, vatRate, stock: h.stock, barcode: h.barcode });
    },
    [add],
  );
  useAddFromLookup(fromHit);

  const term = useDeferredValue(scanText.trim());
  const isCode = /^\d+$/.test(term);
  const results = useQuery({
    queryKey: ['price-lookup', term],
    queryFn: () => api<LookupHit[]>(`/price-lookup?q=${encodeURIComponent(term)}`),
    enabled: term.length >= 2 && !isCode,
    staleTime: 10_000,
  });

  const byCode = async (code: string) => {
    try {
      const r = await api<{ product: Product; variantId: string }>(`/products/by-barcode/${encodeURIComponent(code)}`);
      const v = r.product.variants.find((x) => x.id === r.variantId)!;
      add({ productId: r.product.id, variantId: v.id, sku: r.product.sku, name: r.product.name, variantName: v.name, listPriceCents: r.product.priceCents, costCents: r.product.lastCostCents, vatRate: r.product.vatRate, stock: v.stock, barcode: code });
    } catch {
      toast(`Código ${code} no encontrado en el catálogo`);
      setScanText('');
    }
  };
  // El lector USB escribe el código y Enter (tecla final de Configuración → Inventario).
  const onScanKey = (e: KeyboardEvent<HTMLInputElement>) => {
    if (e.key === 'Escape') setScanText('');
    if (e.key !== 'Enter') return;
    e.preventDefault();
    const v = scanText.trim();
    if (!v) return;
    if (/^\d+$/.test(v) && v.length >= (settings?.barcodeScanner.minLength ?? 6)) return void byCode(v);
    const first = results.data?.find((h) => h.stock > 0);
    if (first) fromHit(first);
  };
  const setLine = (i: number, patch: Partial<PosItem>) => change((cur) => ({ ...cur, items: cur.items.map((l, k) => (k === i ? { ...l, ...patch } : l)) }));
  const qty = (i: number, d: number) =>
    change((cur) => {
      const l = cur.items[i]!;
      const q = l.qty + d;
      if (q > l.stock) {
        toast(`No hay más stock de ${l.name} ${l.variantName}`);
        return cur;
      }
      return { ...cur, items: q <= 0 ? cur.items.filter((_, k) => k !== i) : cur.items.map((x, k) => (k === i ? { ...x, qty: q } : x)) };
    });

  // ---------- acciones ----------
  const refreshAfterSale = () => Promise.all(['products', 'price-lookup', 'cash-register', 'customers', 'customer', 'remitos', 'pos-paused'].map((k) => qc.invalidateQueries({ queryKey: [k] })));
  const reset = (next: Sale = EMPTY) => {
    dirty.current = false;
    setSale(next);
    setCash('');
    setExceeded(null);
    setError(null);
    key.current = newKey();
  };

  const checkout = async (override = false) => {
    if (!s.customerId || !s.items.length) return;
    setBusy(true);
    setError(null);
    try {
      const r = await api<SaleResult>('/pos/checkout', {
        method: 'POST',
        headers: { 'Idempotency-Key': key.current },
        body: { ...toInput(s), customerId: s.customerId, cashReceivedCents: method === 'efectivo' ? cashCents : null, ...(override && { override: true }) },
      });
      setLast(r);
      reset();
      setSheet(false);
      await refreshAfterSale();
      toast(`Venta ${r.orderNumber} cobrada (${r.posMethodLabel}) · Remito R ${r.remitoNumber} · stock descontado`);
      focusScan();
    } catch (e) {
      key.current = newKey();
      if (e instanceof ApiError && e.code === 'CREDIT_LIMIT_EXCEEDED') setExceeded(e.details as { excess: number; limit: number; balance: number });
      else setError(errorText(e));
    } finally {
      setBusy(false);
    }
  };

  const pause = async () => {
    setBusy(true);
    try {
      await save(s);
      await api('/pos/pause', { method: 'POST' });
      reset();
      await qc.invalidateQueries({ queryKey: ['pos-paused'] });
      toast('Venta en pausa. Retomala cuando quieras.');
    } catch (e) {
      toast(errorText(e));
    } finally {
      setBusy(false);
    }
  };
  const resume = async (id: string) => {
    setBusy(true);
    try {
      if (s.items.length || dirty.current) await save(s);
      const d = await api<PosDraft>(`/pos/resume/${id}`, { method: 'POST' });
      reset({ customerId: d.customerId, items: d.items, discountPct: d.discountPct, posMethod: d.posMethod, buyerName: d.buyerName, buyerDocument: d.buyerDocument, docChoice: d.docChoice ?? 'remito' });
      await qc.invalidateQueries({ queryKey: ['pos-paused'] });
      toast('Venta retomada');
    } catch (e) {
      toast(errorText(e));
    } finally {
      setBusy(false);
    }
  };
  const discard = async (id: string) => {
    try {
      await api(`/pos/paused/${id}`, { method: 'DELETE' });
      await qc.invalidateQueries({ queryKey: ['pos-paused'] });
    } catch (e) {
      toast(errorText(e));
    }
  };
  const toEditor = (kind: 'pedido' | 'presupuesto') =>
    setEditor({
      kind,
      customerId: s.customerId ?? undefined,
      items: s.items.map((i) => ({ productId: i.productId, variantId: i.variantId, sku: i.sku, name: i.name, variantName: i.variantName, qty: i.qty, unitPriceCents: i.unitPriceCents, listPriceCentsAtEntry: i.listPriceCents, discountPct: i.discountPct, vatRate: i.vatRate })),
      discountPct: s.discountPct,
    });

  const cantCharge = !s.customerId ? 'Elegí un cliente para cobrar' : !s.items.length ? 'Pasá un producto por el lector' : needsBuyer && (!s.buyerName.trim() || !s.buyerDocument.trim()) ? 'Completá nombre y DNI del comprador' : null;
  const hasCamera = typeof navigator !== 'undefined' && !!navigator.mediaDevices?.getUserMedia;

  return (
    <div className="pos-page">
      <SectionHeader
        title="Mostrador"
        actions={
          <button className="btn desk" onClick={openLookup}>
            Consultar precio <span className="kbd">F2</span>
          </button>
        }
      />
      {paused.length > 0 && (
        <div className="paused" role="region" aria-label="Ventas en pausa">
          <span style={{ fontWeight: 600 }}>Ventas en pausa:</span>
          {paused.map((p) => (
            <span key={p.id} className="pchip">
              <span>
                <b>{p.customerName ?? 'Sin cliente'}</b> · {p.units} u. · {fmtTime(p.pausedAt)}
                {p.pausedBy && ` · ${p.pausedBy}`}
              </span>
              <button className="btn sm pri" onClick={() => resume(p.id)} disabled={busy} aria-label={`Retomar venta de ${p.customerName ?? 'sin cliente'}`} data-write>
                Retomar
              </button>
              <button className="btn sm" onClick={() => discard(p.id)} aria-label={`Descartar venta de ${p.customerName ?? 'sin cliente'}`} data-write>
                ✕
              </button>
            </span>
          ))}
        </div>
      )}

      <div className="grid2 pos">
        <section className="panel">
          <div className="panel-b stack" style={{ gap: 10 }}>
            <div className="scan">
              <svg width="22" height="22" viewBox="0 0 24 24" aria-hidden="true">
                <path d="M3 5v14M6 5v14M9 5v14M12 5v14M15 5v14M18 5v14M21 5v14" stroke="currentColor" strokeWidth="1.6" />
              </svg>
              <input
                ref={scanRef}
                type="text"
                inputMode="search"
                autoComplete="off"
                placeholder="Escaneá el código o escribí el producto"
                aria-label="Código de barras o producto"
                value={scanText}
                onChange={(e) => setScanText(e.target.value)}
                onKeyDown={onScanKey}
              />
              {hasCamera && (
                <button className="btn sm monly" onClick={() => setCamera((c) => !c)} aria-pressed={camera}>
                  {camera ? 'Cerrar cámara' : 'Cámara'}
                </button>
              )}
            </div>
            {camera && (
              <CameraScanner
                onCode={(c) => {
                  setCamera(false);
                  void byCode(c);
                }}
              />
            )}
            {term.length >= 2 && !isCode && (
              <div className="results" role="listbox" aria-label="Resultados">
                {results.data?.length === 0 && <p className="muted" style={{ margin: 0, padding: '10px 12px' }}>Sin coincidencias.</p>}
                {results.data?.slice(0, 8).map((h, k) => (
                  <button key={h.variantId} className={k === 0 ? 'on' : ''} disabled={h.stock === 0} onClick={() => fromHit(h)} role="option" aria-selected={k === 0}>
                    <span>
                      {h.name} — <b>{h.variant}</b>
                    </span>
                    <span className="mono muted">{h.stock ? `${h.stock} u. · ${formatARS(h.priceCents)}` : 'sin stock'}</span>
                  </button>
                ))}
              </div>
            )}
            {s.items.length === 0 ? (
              <p className="muted" style={{ textAlign: 'center', padding: '28px 12px', margin: 0 }}>
                Pasá el primer producto por el lector para empezar la venta.
              </p>
            ) : (
              <div className="tablewrap">
                <table className="rt">
                  <thead>
                    <tr>
                      <th>Producto</th>
                      <th className="r">Cant.</th>
                      <th className="r">P. unit.</th>
                      <th className="r">Desc. %</th>
                      <th className="r">Importe</th>
                      <th />
                    </tr>
                  </thead>
                  <tbody>
                    {s.items.map((i, k) => (
                      <tr key={i.variantId} className={flash === i.variantId ? 'fresh' : ''}>
                        <td data-label="Producto" className="full">
                          <b>{i.name}</b>
                          <div className="sub2">
                            {i.variantName} · quedan {i.stock - i.qty}
                            {i.barcode && <span className="mono"> · {i.barcode}</span>}
                          </div>
                        </td>
                        <td data-label="Cant." className="r">
                          <span className="qty">
                            <button className="btn sm" onClick={() => qty(k, -1)} aria-label={`Restar ${i.name} ${i.variantName}`}>
                              −
                            </button>
                            <b className="num" aria-label={`Cantidad de ${i.name} ${i.variantName}`}>
                              {i.qty}
                            </b>
                            <button className="btn sm" onClick={() => qty(k, 1)} aria-label={`Sumar ${i.name} ${i.variantName}`}>
                              +
                            </button>
                          </span>
                        </td>
                        <td data-label="P. unit." className="r">
                          <input
                            className="numin"
                            style={{ width: 96 }}
                            inputMode="decimal"
                            aria-label={`Precio de ${i.name} ${i.variantName}`}
                            key={`${i.variantId}-${i.unitPriceCents}`}
                            defaultValue={pesos(i.unitPriceCents)}
                            onBlur={(e) => {
                              const c = toCents(e.target.value);
                              if (c !== null && c !== i.unitPriceCents) setLine(k, { unitPriceCents: c });
                            }}
                          />
                          {i.unitPriceCents !== i.listPriceCents && <div className="pdiff">lista {formatARS(i.listPriceCents)}</div>}
                        </td>
                        <td data-label="Desc. %" className="r">
                          <input
                            className="numin"
                            style={{ width: 60 }}
                            inputMode="decimal"
                            aria-label={`Descuento de ${i.name} ${i.variantName}`}
                            key={`${i.variantId}-d${i.discountPct}`}
                            defaultValue={i.discountPct}
                            onBlur={(e) => {
                              const d = Math.min(100, Math.max(0, Number(e.target.value.replace(',', '.')) || 0));
                              if (d !== i.discountPct) setLine(k, { discountPct: d });
                            }}
                          />
                        </td>
                        <td data-label="Importe" className="r num">
                          <b>{formatARS(lineNet(i.unitPriceCents, i.qty, i.discountPct))}</b>
                        </td>
                        <td className="r">
                          <button className="btn sm" onClick={() => change((cur) => ({ ...cur, items: cur.items.filter((_, x) => x !== k) }))} aria-label={`Quitar ${i.name} ${i.variantName}`}>
                            ✕
                          </button>
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </div>
        </section>

        <section className={`panel ticket${sheet ? ' open' : ''}`} aria-label="Venta">
          <button className="sheetbar" onClick={() => setSheet((o) => !o)} aria-expanded={sheet}>
            <span>
              <b>Venta</b> · {units} u.{customer ? ` · ${customer.name}` : isCF ? ' · Consumidor final' : ''}
            </span>
            <span className="num">
              <b>{formatARS(totals.totalCents)}</b> {sheet ? '▾' : '▴'}
            </span>
          </button>
          <div className="panel-h">
            <h2>Venta</h2>
            <span className="sub2">
              {s.items.length > 0 && <span className="pill p-warn">Borrador</span>} Atiende {me?.name}
            </span>
          </div>
          <div className="panel-b stack" style={{ gap: 12 }}>
            <Field label="Cliente">
              <select
                value={s.customerId ?? ''}
                onChange={(e) =>
                  change((cur) => ({
                    ...cur,
                    customerId: e.target.value || null,
                    posMethod: e.target.value === cfId && cur.posMethod === 'cuenta_corriente' ? 'efectivo' : cur.posMethod,
                    docChoice: e.target.value === cfId && cur.docChoice === 'remito_factura_a' ? 'remito_factura_b' : cur.docChoice,
                  }))
                }
              >
                <option value="">Elegí un cliente…</option>
                {cfId && <option value={cfId}>Consumidor final</option>}
                {customers.map((c) => (
                  <option key={c.id} value={c.id}>
                    {c.name}
                  </option>
                ))}
              </select>
            </Field>
            {isCF && (
              <div className="row" style={{ gap: 8 }}>
                <Field label={needsBuyer ? 'Nombre del comprador' : 'Nombre (opcional)'}>
                  <input type="text" value={s.buyerName} onChange={(e) => change((cur) => ({ ...cur, buyerName: e.target.value }))} required={needsBuyer} />
                </Field>
                <Field label={needsBuyer ? 'DNI o CUIT' : 'DNI o CUIT (opcional)'}>
                  <input type="text" inputMode="numeric" value={s.buyerDocument} onChange={(e) => change((cur) => ({ ...cur, buyerDocument: e.target.value.replace(/\D/g, '') }))} maxLength={11} required={needsBuyer} />
                </Field>
              </div>
            )}
            <div>
              <div className="sub2" style={{ fontWeight: 600, marginBottom: 6 }}>
                Comprobante
              </div>
              <div className="seg compact" role="group" aria-label="Comprobante">
                {DOC_CHOICES.map(([k, l]) => (
                  <button
                    key={k}
                    className={s.docChoice === k ? 'on' : ''}
                    aria-pressed={(s.docChoice ?? 'remito') === k}
                    disabled={k === 'remito_factura_a' && isCF}
                    title={k === 'remito_factura_a' && isCF ? 'A consumidor final se emite factura B' : undefined}
                    onClick={() => change((cur) => ({ ...cur, docChoice: k }))}
                  >
                    {l}
                  </button>
                ))}
              </div>
            </div>
            <div>
              <div className="sub2" style={{ fontWeight: 600, marginBottom: 6 }}>
                Medio de pago
              </div>
              <div className="medios" role="group" aria-label="Medio de pago">
                {methods.map((m) => (
                  <button
                    key={m.key}
                    className={m.key === method ? 'on' : ''}
                    aria-pressed={m.key === method}
                    disabled={m.key === 'cuenta_corriente' && isCF}
                    title={m.key === 'cuenta_corriente' && isCF ? 'Solo para clientes registrados' : undefined}
                    onClick={() => change((cur) => ({ ...cur, posMethod: m.key }))}
                  >
                    {m.label}
                  </button>
                ))}
              </div>
            </div>
            {method === 'efectivo' && (
              <div className="row" style={{ gap: 10 }}>
                <Field label="Paga con">
                  <input type="text" inputMode="decimal" value={cash} onChange={(e) => setCash(e.target.value)} placeholder="Opcional" />
                </Field>
                <div className="field" style={{ flex: 1 }}>
                  <span>Vuelto</span>
                  <b className="num" style={{ fontSize: 18 }} aria-label="Vuelto">
                    {change$ !== null ? formatARS(change$) : '—'}
                  </b>
                </div>
              </div>
            )}
            {method === 'cuenta_corriente' && customer && (
              <div className={`banner ${customer.balanceCents + totals.totalCents > customer.creditLimitCents ? 'bad' : 'info'}`} style={{ margin: 0 }}>
                Cuenta corriente: usa {formatARS(customer.balanceCents)} de {formatARS(customer.creditLimitCents)}
                {customer.balanceCents + totals.totalCents > customer.creditLimitCents && '. Con esta venta supera el tope.'}
              </div>
            )}
            <label className="field" style={{ flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between' }}>
              Descuento general %
              <input
                type="text"
                inputMode="decimal"
                style={{ width: 76 }}
                key={`dg-${s.discountPct}`}
                defaultValue={s.discountPct}
                onBlur={(e) => {
                  const d = Math.min(100, Math.max(0, Number(e.target.value.replace(',', '.')) || 0));
                  if (d !== s.discountPct) change((cur) => ({ ...cur, discountPct: d }));
                }}
              />
            </label>
            <div className="totals num">
              {s.discountPct > 0 && (
                <>
                  <div>
                    <span>Subtotal</span>
                    <span>{formatARS(totals.grossCents)}</span>
                  </div>
                  <div>
                    <span>Descuento {s.discountPct}%</span>
                    <span>−{formatARS(totals.discountCents)}</span>
                  </div>
                </>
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
                <span>Total</span>
                <span aria-label="Total de la venta">{formatARS(totals.totalCents)}</span>
              </div>
            </div>
            {error && (
              <div className="banner bad" role="alert" style={{ margin: 0 }}>
                {error}
              </div>
            )}
            {exceeded && (
              <div className="banner bad" role="alert" style={{ margin: 0, flexDirection: 'column', alignItems: 'stretch' }}>
                <span>
                  {exceeded.limit === 0 ? 'El cliente no tiene cuenta corriente habilitada.' : `Supera el tope de cuenta corriente. Excede por ${formatARS(exceeded.excess)}.`}
                </span>
                {can('credit.override') && exceeded.limit > 0 && (
                  <button className="btn sm" onClick={() => checkout(true)} disabled={busy} data-write>
                    Autorizar y cobrar
                  </button>
                )}
              </div>
            )}
            <button className="btn pri" style={{ justifyContent: 'center', padding: 11 }} disabled={!!cantCharge || busy} onClick={() => checkout()} data-write>
              {cantCharge ?? (busy ? 'Cobrando…' : s.docChoice && s.docChoice !== 'remito' ? `Cobrar · remito + factura ${s.docChoice === 'remito_factura_a' ? 'A' : 'B'}` : 'Cobrar y emitir remito')}
            </button>
            <div className="posalt">
              <button className="btn sm" disabled={!s.customerId || isCF || !can('orders.create')} title={isCF ? 'Elegí un cliente registrado' : undefined} onClick={() => toEditor('pedido')}>
                Cargar como pedido
              </button>
              <button className="btn sm" disabled={!s.customerId || isCF || !can('quotes.manage')} title={isCF ? 'Elegí un cliente registrado' : undefined} onClick={() => toEditor('presupuesto')}>
                Hacer presupuesto
              </button>
            </div>
            {s.items.length > 0 && (
              <div className="posalt">
                <button className="btn sm" onClick={pause} disabled={busy} data-write>
                  Pausar venta
                </button>
                <button className="btn sm" onClick={() => change((cur) => ({ ...cur, items: [], discountPct: 0 }))}>
                  Cancelar venta
                </button>
              </div>
            )}
            {last && (
              <div className="banner" style={{ margin: 0, flexDirection: 'column', alignItems: 'stretch', gap: 4, background: 'var(--ok-soft)', color: 'var(--ok)' }} role="status">
                <b>Última venta: {last.orderNumber}</b>
                <span>Remito R {last.remitoNumber}</span>
                {last.invoiceId && (
                  <span>
                    Factura: {last.invoiceStatus === 'pendiente_manual' ? 'pendiente de cargar en ARCA' : 'solicitando CAE…'}{' '}
                    {can('invoices.issue') && <Link to={`/facturacion/facturas/${last.invoiceId}`}>Ver factura</Link>}
                  </span>
                )}
                <span>
                  {formatARS(last.totalCents)} · {last.posMethodLabel}
                  {last.changeCents > 0 && ` · vuelto ${formatARS(last.changeCents)}`}
                </span>
                <span className="row" style={{ gap: 4 }}>
                  <button className="btn sm" onClick={() => downloadPdf(`/remitos/${last.remitoId}/pdf`).catch((e) => toast(errorText(e)))}>
                    Remito PDF (orig. y dup.)
                  </button>
                  {can('orders.dispatch') && (
                    <Link className="btn sm" to={`/facturacion/remitos/${last.remitoId}`}>
                      Ver remito
                    </Link>
                  )}
                </span>
              </div>
            )}
          </div>
        </section>
      </div>
      {can('reports.view') && <CashPanel />}
      {editor && (
        <OrderEditor
          draft={editor}
          onClose={() => setEditor(null)}
          onSaved={(r) => {
            reset();
            void save(EMPTY);
            toast(`${editor.kind === 'pedido' ? 'Pedido' : 'Presupuesto'} ${r.number} cargado con lo que había en la venta`);
          }}
        />
      )}
    </div>
  );
}

const ORIGINS = [
  ['', 'Todo'],
  ['local', 'Local'],
  ['pedidos', 'Pedidos'],
] as const;
const methodLabel = (k: string) => (k === 'cuenta_corriente' ? 'Cuenta corriente' : paymentMethodLabel(k));

/** 7.5 Caja del día: una sola caja para local y pedidos, por origen y por usuario, con desglose por medio de pago. */
function CashPanel() {
  const [origin, setOrigin] = useState('');
  const [userId, setUserId] = useState('');
  const cash = useCashRegister({ origin: origin || undefined, userId: userId || undefined }).data;
  const t = cash?.totals;
  return (
    <section className="panel" style={{ marginTop: 16 }} aria-label="Caja del día">
      <div className="panel-h" style={{ flexWrap: 'wrap', gap: 8 }}>
        <h2>Caja del día</h2>
        <div className="cash-filters">
          <div className="seg compact" role="group" aria-label="Origen">
            {ORIGINS.map(([k, l]) => (
              <button key={k} className={origin === k ? 'on' : ''} aria-pressed={origin === k} onClick={() => setOrigin(k)}>
                {l}
              </button>
            ))}
          </div>
          <select aria-label="Cajero" value={userId} onChange={(e) => setUserId(e.target.value)}>
            <option value="">Todos los cajeros</option>
            {cash?.users.map((u) => (
              <option key={u.id} value={u.id}>
                {u.name}
              </option>
            ))}
          </select>
        </div>
      </div>
      <div className="panel-b stack" style={{ gap: 12 }}>
        <div className="strip" style={{ margin: 0 }}>
          <div className="stat">
            <div className="l">Ingresos {origin === 'local' ? 'del local' : origin === 'pedidos' ? 'de pedidos' : 'totales'}</div>
            <div className="v num" aria-label="Ingresos">
              {t ? formatARS(t.inRegisterCents) : '—'}
            </div>
          </div>
          <div className="stat">
            <div className="l">Ventas del local</div>
            <div className="v num" aria-label="Ventas del local">
              {t ? formatARS(t.localCents) : '—'}
            </div>
          </div>
          <div className="stat">
            <div className="l">Cobros de pedidos</div>
            <div className="v num" aria-label="Cobros de pedidos">
              {t ? formatARS(t.ordersCents) : '—'}
            </div>
          </div>
          <div className="stat">
            <div className="l">Vendido a cta. cte.</div>
            <div className="v num">{t ? formatARS(t.onAccountCents) : '—'}</div>
          </div>
        </div>
        <div className="row" style={{ gap: 6 }}>
          {t && Object.keys(t.byMethod).length ? (
            Object.entries(t.byMethod).map(([m, v]) => (
              <span key={m} className="pill p-mute" style={{ fontSize: 12.5, padding: '4px 10px' }}>
                {methodLabel(m)}: <b className="num">{formatARS(v)}</b>
              </span>
            ))
          ) : (
            <span className="sub2">Sin ingresos con este filtro.</span>
          )}
        </div>
      </div>
      <div className="tablewrap">
        <table className="rt">
          <thead>
            <tr>
              <th>Hora</th>
              <th>Comprobante</th>
              <th>Origen</th>
              <th>Cliente</th>
              <th>Cajero</th>
              <th>Medio</th>
              <th className="r">Monto</th>
            </tr>
          </thead>
          <tbody>
            {cash?.rows.length === 0 && (
              <tr>
                <td colSpan={7} className="muted">
                  Sin movimientos con este filtro.
                </td>
              </tr>
            )}
            {cash?.rows.map((r) => (
              <tr key={`${r.number}-${r.at}`}>
                <td data-label="Hora" className="num">
                  {fmtTime(r.at)}
                </td>
                <td data-label="Comprobante">
                  <span className="mono">{r.number}</span>
                  <div className="sub2" style={{ overflowWrap: 'anywhere' }}>
                    {r.ref}
                  </div>
                </td>
                <td data-label="Origen">
                  <span className={`pill ${r.origin === 'local' ? 'p-acc' : 'p-info'}`}>{r.origin === 'local' ? 'Local' : 'Pedidos'}</span>
                </td>
                <td data-label="Cliente">{r.customerName}</td>
                <td data-label="Cajero">{r.userName ?? '—'}</td>
                <td data-label="Medio">
                  {methodLabel(r.method)}
                  {!r.inRegister && <span className="pill p-mute"> no ingresa a caja</span>}
                </td>
                <td data-label="Monto" className="r num">
                  <b>{formatARS(r.amountCents)}</b>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </section>
  );
}
