import { circuloSurchargeNet, defaultLetter, formatARS, invoiceTotals, parseARS, VAT_RATES } from '@ned/shared';
import { useEffect, useState, type FormEvent } from 'react';
import { useNavigate } from 'react-router';
import { Empty, errorText, Field, useToast } from '../../components/ui';
import { api } from '../../lib/api';
import { useCustomers } from '../customers/api';
import { vatLabel } from '../inventory/api';
import { fmtDay, usePublicSettings } from '../orders/api';
import { invoiceLabel, usePendingRemitos, type Invoice } from './api';
import { LetterAndPayment, useInvoicesRefresh } from './InvoicesPage';

/** 7.9 Facturar remitos acumulados de un cliente: selección parcial, descuento %, forma de pago y letra. */
export function AccumulatedPanel() {
  const navigate = useNavigate();
  const toast = useToast();
  const refresh = useInvoicesRefresh();
  const surcharges = usePublicSettings().data?.circuloSurcharges ?? null;
  const customers = useCustomers({}).data?.items ?? [];
  const [customerId, setCustomerId] = useState('');
  const c = customers.find((x) => x.id === customerId);
  const pending = usePendingRemitos(customerId || undefined).data ?? [];
  const [sel, setSel] = useState<Record<string, boolean>>({});
  const [discount, setDiscount] = useState('0');
  const [letter, setLetter] = useState<'A' | 'B'>('B');
  const [method, setMethod] = useState('cuenta_corriente');
  const [installments, setInstallments] = useState<1 | 3 | 6>(3);
  const [manual, setManual] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [key, setKey] = useState(() => crypto.randomUUID());

  const pick = (id: string) => {
    setCustomerId(id);
    const cu = customers.find((x) => x.id === id);
    setLetter(cu ? defaultLetter(cu.ivaCondition) : 'B');
    setMethod(cu?.preferredPayment === 'circulo' && cu.circulo.member ? 'circulo' : 'cuenta_corriente');
    setSel({});
    setError(null);
  };
  useEffect(() => setSel(Object.fromEntries(pending.map((r) => [r.id, true]))), [pending.map((r) => r.id).join()]); // eslint-disable-line react-hooks/exhaustive-deps

  const chosen = pending.filter((r) => sel[r.id]);
  const pct = Math.min(100, Math.max(0, Number(discount.replace(',', '.')) || 0));
  // Vista previa: el total de los remitos con el descuento (aproximado con IVA 21%) más el recargo; el servidor calcula el definitivo.
  const gross = chosen.reduce((a, r) => a + r.totalCents, 0);
  const afterDiscount = Math.round(gross * (1 - pct / 100));
  const bps = method === 'circulo' ? (surcharges?.[String(installments)] ?? 0) : 0;
  const preview = afterDiscount + circuloSurchargeNet(afterDiscount, bps);

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    setBusy(true);
    setError(null);
    try {
      const inv = await api<Invoice>('/invoices/from-remitos', {
        method: 'POST',
        headers: { 'Idempotency-Key': key },
        body: { customerId, remitoIds: chosen.map((r) => r.id), letter, discountPct: pct, payment: { method, ...(method === 'circulo' && { installments }) }, ...(manual && { manual: true }) },
      });
      setKey(crypto.randomUUID());
      await refresh();
      toast(`${invoiceLabel(inv)} creada por ${chosen.length} remito(s)`);
      navigate(`/facturacion/facturas/${inv.id}`);
    } catch (err) {
      setError(errorText(err));
    } finally {
      setBusy(false);
    }
  };

  return (
    <section className="panel" aria-label="Facturar remitos acumulados">
      <div className="panel-h">
        <h2>Facturar remitos acumulados</h2>
      </div>
      <form className="panel-b stack" onSubmit={submit}>
        <Field label="Cliente">
          <select value={customerId} onChange={(e) => pick(e.target.value)}>
            <option value="">Elegí un cliente</option>
            {customers.map((x) => (
              <option key={x.id} value={x.id}>
                {x.name}
              </option>
            ))}
          </select>
        </Field>
        {customerId && pending.length === 0 && <Empty title={`${c?.name ?? 'El cliente'} no tiene remitos sin facturar`} />}
        {pending.length > 0 && (
          <>
            <div className="tablewrap">
              <table className="rt">
                <thead>
                  <tr>
                    <th>
                      <input type="checkbox" aria-label="Todos los remitos" checked={chosen.length === pending.length} onChange={(e) => setSel(Object.fromEntries(pending.map((r) => [r.id, e.target.checked])))} />
                    </th>
                    <th>Remito</th>
                    <th>Fecha</th>
                    <th>Detalle</th>
                    <th className="r">Total</th>
                  </tr>
                </thead>
                <tbody>
                  {pending.map((r) => (
                    <tr key={r.id} style={sel[r.id] ? undefined : { opacity: 0.55 }}>
                      <td data-label="Incluir">
                        <input type="checkbox" aria-label={`Incluir R ${r.formatted}`} checked={!!sel[r.id]} onChange={(e) => setSel({ ...sel, [r.id]: e.target.checked })} />
                      </td>
                      <td data-label="Remito" className="mono">
                        R {r.formatted}
                        {r.decision === 'solo_remito' && <span className="pill p-mute"> solo remito</span>}
                      </td>
                      <td data-label="Fecha" className="num">
                        {fmtDay(r.issuedAt)}
                      </td>
                      <td data-label="Detalle" className="muted">
                        {r.orderNumber} · {r.items}
                      </td>
                      <td data-label="Total" className="r num">
                        <b>{formatARS(r.totalCents)}</b>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
            <LetterAndPayment
              letter={letter}
              setLetter={setLetter}
              cf={false}
              method={method}
              setMethod={setMethod}
              installments={installments}
              setInstallments={setInstallments}
              circulo={!!c?.circulo.member}
              extra={
                <Field label="Descuento %">
                  <input inputMode="decimal" value={discount} onChange={(e) => setDiscount(e.target.value)} style={{ maxWidth: 120 }} />
                </Field>
              }
            />
            <label className="row" style={{ gap: 8 }}>
              <input type="checkbox" checked={manual} onChange={(e) => setManual(e.target.checked)} /> Cargarla a mano en "Comprobantes en línea" de ARCA
            </label>
            <div className="totals num">
              <div>
                <span>{chosen.length} remito(s)</span>
                <span>{formatARS(gross)}</span>
              </div>
              {pct > 0 && (
                <div>
                  <span>Descuento {pct}%</span>
                  <span>−{formatARS(gross - afterDiscount)}</span>
                </div>
              )}
              {bps > 0 && (
                <div>
                  <span>
                    Recargo {installments} cuotas ({bps / 100}%)
                  </span>
                  <span>{formatARS(preview - afterDiscount)}</span>
                </div>
              )}
              <div className="big">
                <span>Total aprox.</span>
                <span>{formatARS(preview)}</span>
              </div>
              {method === 'circulo' && (
                <div>
                  <span>{installments} cuota(s) de</span>
                  <span>{formatARS(Math.ceil(preview / installments))}</span>
                </div>
              )}
            </div>
            {error && (
              <div className="banner bad" role="alert" style={{ margin: 0 }}>
                {error}
              </div>
            )}
            <button className="btn pri" disabled={!chosen.length || busy} data-write>
              Emitir factura {letter} por {chosen.length} remito{chosen.length === 1 ? '' : 's'}
            </button>
          </>
        )}
      </form>
    </section>
  );
}

interface FreeLine {
  description: string;
  qty: string;
  price: string;
  vatRate: number;
}
const blank = (): FreeLine => ({ description: '', qty: '1', price: '', vatRate: 2100 });

/** 6.8 Factura manual con renglones libres. */
export function ManualInvoicePanel() {
  const navigate = useNavigate();
  const toast = useToast();
  const refresh = useInvoicesRefresh();
  const customers = useCustomers({}).data?.items ?? [];
  const [customerId, setCustomerId] = useState('');
  const c = customers.find((x) => x.id === customerId);
  const [lines, setLines] = useState<FreeLine[]>([blank()]);
  const [letter, setLetter] = useState<'A' | 'B'>('B');
  const [method, setMethod] = useState('cuenta_corriente');
  const [installments, setInstallments] = useState<1 | 3 | 6>(3);
  const [manual, setManual] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [key, setKey] = useState(() => crypto.randomUUID());
  const parsed = lines.map((l) => ({ description: l.description.trim(), qty: Math.max(1, Math.floor(Number(l.qty) || 0)), unitPriceCents: parseARS(l.price) ?? 0, vatRate: l.vatRate }));
  const totals = invoiceTotals(parsed.map((l) => ({ netCents: l.qty * l.unitPriceCents, vatRate: l.vatRate, kind: 'item' as const })));
  const valid = customerId && parsed.every((l) => l.description && l.unitPriceCents > 0);
  const set = (k: number, patch: Partial<FreeLine>) => setLines(lines.map((l, i) => (i === k ? { ...l, ...patch } : l)));

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    setBusy(true);
    setError(null);
    try {
      const inv = await api<Invoice>('/invoices/manual', {
        method: 'POST',
        headers: { 'Idempotency-Key': key },
        body: { customerId, letter, lines: parsed, payment: { method, ...(method === 'circulo' && { installments }) }, ...(manual && { manual: true }) },
      });
      setKey(crypto.randomUUID());
      setLines([blank()]);
      await refresh();
      toast(`${invoiceLabel(inv)} creada`);
      navigate(`/facturacion/facturas/${inv.id}`);
    } catch (err) {
      setError(errorText(err));
    } finally {
      setBusy(false);
    }
  };

  return (
    <section className="panel" aria-label="Factura manual">
      <div className="panel-h">
        <h2>Factura manual</h2>
      </div>
      <form className="panel-b stack" onSubmit={submit}>
        <Field label="Cliente">
          <select
            value={customerId}
            onChange={(e) => {
              setCustomerId(e.target.value);
              const cu = customers.find((x) => x.id === e.target.value);
              setLetter(cu ? defaultLetter(cu.ivaCondition) : 'B');
            }}
          >
            <option value="">Elegí un cliente</option>
            {customers.map((x) => (
              <option key={x.id} value={x.id}>
                {x.name}
              </option>
            ))}
          </select>
        </Field>
        {lines.map((l, k) => (
          <div key={k} className="formgrid" style={{ alignItems: 'end' }}>
            <Field label={`Descripción ${k + 1}`}>
              <input value={l.description} onChange={(e) => set(k, { description: e.target.value })} placeholder="Servicio técnico, flete, insumo sin código…" />
            </Field>
            <Field label="Cantidad">
              <input inputMode="numeric" value={l.qty} onChange={(e) => set(k, { qty: e.target.value.replace(/\D/g, '') })} />
            </Field>
            <Field label="Precio unitario sin IVA (ARS)">
              <input inputMode="decimal" value={l.price} onChange={(e) => set(k, { price: e.target.value })} />
            </Field>
            <Field label="IVA">
              <select value={l.vatRate} onChange={(e) => set(k, { vatRate: Number(e.target.value) })}>
                {VAT_RATES.map((r) => (
                  <option key={r} value={r}>
                    {vatLabel(r)}
                  </option>
                ))}
              </select>
            </Field>
            {lines.length > 1 && (
              <button type="button" className="btn sm" onClick={() => setLines(lines.filter((_, i) => i !== k))} aria-label={`Quitar renglón ${k + 1}`}>
                Quitar
              </button>
            )}
          </div>
        ))}
        <button type="button" className="btn sm" onClick={() => setLines([...lines, blank()])} style={{ alignSelf: 'flex-start' }}>
          Agregar renglón
        </button>
        <LetterAndPayment letter={letter} setLetter={setLetter} cf={false} method={method} setMethod={setMethod} installments={installments} setInstallments={setInstallments} circulo={!!c?.circulo.member} />
        <label className="row" style={{ gap: 8 }}>
          <input type="checkbox" checked={manual} onChange={(e) => setManual(e.target.checked)} /> Cargarla a mano en "Comprobantes en línea" de ARCA
        </label>
        <div className="totals num">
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
            <span>{formatARS(totals.totalCents)}</span>
          </div>
        </div>
        {error && (
          <div className="banner bad" role="alert" style={{ margin: 0 }}>
            {error}
          </div>
        )}
        <button className="btn pri" disabled={!valid || busy} data-write>
          Emitir factura manual {letter}
        </button>
      </form>
    </section>
  );
}
