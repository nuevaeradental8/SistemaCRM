import { defaultLetter, formatARS, INVOICE_PAYMENTS, invoiceTypeLabel } from '@ned/shared';
import { useQueryClient } from '@tanstack/react-query';
import { useDeferredValue, useState, type FormEvent, type ReactNode } from 'react';
import { Link, useNavigate, useParams } from 'react-router';
import { useAuth } from '../../app/auth';
import { SectionHeader } from '../../app/Layout';
import { SECTIONS } from '../../app/nav';
import { Empty, errorText, Field, Modal, useToast } from '../../components/ui';
import { api, ApiError, downloadPdf, getToken } from '../../lib/api';
import { ReturnModal } from './Returns';
import { fmtDateTime, sendLabel } from '../../lib/format';
import { INVOICE_PILL, invoiceLabel, useInvoice, useInvoices, useSettlement, type Invoice, type Remito } from './api';

const TABS = SECTIONS.find((s) => s.id === 'facturacion')!.tabs;
const STATES = [
  ['', 'Todas'],
  ['pendiente_manual', 'Pendientes de cargar en ARCA'],
  ['rechazado', 'Rechazadas'],
  ['error', 'Con error'],
] as const;
const DOC_TIPO: Record<number, string> = { 80: 'CUIT', 96: 'DNI', 99: 'Sin identificar' };
const CBTE_CODE = (t: number) => String(t).padStart(2, '0');
const pctLabel = (bps: number) => `${String(bps / 100).replace('.', ',')}%`;
const newKey = () => crypto.randomUUID();

export function useInvoicesRefresh() {
  const qc = useQueryClient();
  return () => Promise.all(['invoices', 'invoice', 'remitos', 'remito', 'pending-remitos', 'circulo', 'customer', 'customers', 'ledger'].map((k) => qc.invalidateQueries({ queryKey: [k] })));
}

/** Remitos | Facturas dentro de "Remitos y facturas" (7.9). */
export function DocsToggle({ current }: { current: 'remitos' | 'facturas' }) {
  return (
    <div className="seg compact" role="group" aria-label="Comprobantes" style={{ marginBottom: 12 }}>
      <Link className={current === 'remitos' ? 'on' : ''} to="/facturacion/remitos" aria-current={current === 'remitos' ? 'page' : undefined} style={{ padding: '6px 14px' }}>
        Remitos
      </Link>
      <Link className={current === 'facturas' ? 'on' : ''} to="/facturacion/facturas" aria-current={current === 'facturas' ? 'page' : undefined} style={{ padding: '6px 14px' }}>
        Facturas
      </Link>
    </div>
  );
}

export function InvoicesPage() {
  const { id } = useParams();
  const navigate = useNavigate();
  const [q, setQ] = useState('');
  const [state, setState] = useState('');
  const list = useInvoices({ q: useDeferredValue(q.trim()) || undefined, state: state || undefined });
  const selected = id ?? (window.matchMedia('(min-width: 640px)').matches ? list.data?.[0]?.id : undefined);
  return (
    <>
      <SectionHeader title="Facturación y cobros" tabs={TABS} />
      <DocsToggle current="facturas" />
      <div className={`remitos${id ? ' has-sel' : ''}`}>
        <section className="panel rem-list">
          <div className="panel-b stack" style={{ gap: 10 }}>
            <input type="search" aria-label="Buscar factura" placeholder="Número, cliente o remito" value={q} onChange={(e) => setQ(e.target.value)} />
            <select aria-label="Estado" value={state} onChange={(e) => setState(e.target.value)}>
              {STATES.map(([k, l]) => (
                <option key={k} value={k}>
                  {l}
                </option>
              ))}
            </select>
          </div>
          {list.data?.length === 0 ? (
            <Empty title="No hay facturas con este filtro" />
          ) : (
            <div className="list-pick" style={{ maxHeight: 680 }}>
              {list.data?.map((i) => {
                const [cls, label] = INVOICE_PILL[i.status];
                return (
                  <button key={i.id} className={i.id === selected ? 'on' : ''} onClick={() => navigate(`/facturacion/facturas/${i.id}`)}>
                    <span>
                      <b className="mono">{invoiceLabel(i)}</b>
                      <br />
                      <span className="sub2">
                        {i.customerName}
                        {i.remitoNumbers.length > 0 && ` · ${i.remitoNumbers.length} remito${i.remitoNumbers.length > 1 ? 's' : ''}`}
                      </span>
                    </span>
                    <span style={{ textAlign: 'right' }}>
                      <b className="num" style={{ whiteSpace: 'nowrap' }}>
                        {formatARS(i.totalCents)}
                      </b>
                      <br />
                      <span className={`pill ${i.voided ? 'p-mute' : cls}`}>{i.voided ? 'Anulada' : label}</span>
                    </span>
                  </button>
                );
              })}
            </div>
          )}
        </section>
        <div className="rem-detail">{selected ? <InvoiceDetail id={selected} /> : list.data && list.data.length > 0 && <Empty title="Elegí una factura" />}</div>
      </div>
      <CirculoPanel />
    </>
  );
}

function InvoiceDetail({ id }: { id: string }) {
  const { can } = useAuth();
  const toast = useToast();
  const refresh = useInvoicesRefresh();
  const navigate = useNavigate();
  const i = useInvoice(id).data;
  const [voiding, setVoiding] = useState(false);
  const [returning, setReturning] = useState(false);
  const [sending, setSending] = useState(false);
  const [busy, setBusy] = useState(false);
  if (!i) return <div className="panel panel-b muted">Cargando…</div>;
  const [cls, label] = INVOICE_PILL[i.arca.status];
  const act = async (fn: () => Promise<unknown>, ok: string) => {
    setBusy(true);
    try {
      await fn();
      await refresh();
      toast(ok);
    } catch (e) {
      toast(errorText(e), true);
    } finally {
      setBusy(false);
    }
  };
  const authorized = i.arca.status === 'autorizado';
  return (
    <section className="panel" aria-label={invoiceLabel(i)}>
      <div className="panel-h" style={{ flexWrap: 'wrap', gap: 8 }}>
        <div className="stack" style={{ gap: 4 }}>
          <Link to="/facturacion/facturas" className="monly sub2">
            ‹ Facturas
          </Link>
          <h2 className="mono">{invoiceLabel(i)}</h2>
          <span>
            <span className={`pill ${i.voided ? 'p-mute' : cls}`} role="status">
              {i.voided ? 'Anulada' : label}
            </span>{' '}
            <span className="muted">{i.customer.name}</span>
          </span>
        </div>
        <div className="row" style={{ gap: 6 }}>
          <button className="btn sm" disabled={busy} onClick={() => act(() => downloadPdf(`/invoices/${i.id}/pdf`), 'PDF descargado')}>
            PDF
          </button>
          {authorized && (
            <>
              <button className="btn sm" onClick={() => setSending(true)} data-write>
                Enviar por email
              </button>
              <button className="btn sm" disabled={busy} onClick={() => act(() => api(`/invoices/${i.id}/send`, { method: 'POST', body: { channel: 'whatsapp' } }), 'Envío por WhatsApp registrado')} data-write>
                Registrar envío por WhatsApp
              </button>
            </>
          )}
        </div>
      </div>
      <div className="panel-b stack">
        {i.arca.status === 'pendiente' && (
          <div className="banner info" role="status" style={{ margin: 0 }}>
            Solicitando CAE a ARCA…{i.arca.attempts > 0 && ` (intento ${i.arca.attempts})`} {i.arca.observations.join(' ')}
          </div>
        )}
        {(i.arca.status === 'rechazado' || i.arca.status === 'error') && (
          <div className="banner bad" role="alert" style={{ margin: 0, flexDirection: 'column', alignItems: 'stretch', gap: 8 }}>
            <span>{i.arca.status === 'rechazado' ? 'ARCA rechazó el comprobante:' : 'No se pudo obtener el CAE:'}</span>
            <ul style={{ margin: 0, paddingLeft: 18, fontWeight: 400 }}>
              {i.arca.observations.map((o) => (
                <li key={o}>{o}</li>
              ))}
            </ul>
            {can('invoices.issue') && (
              <span className="row" style={{ gap: 6 }}>
                <button className="btn sm" disabled={busy} onClick={() => act(() => api(`/invoices/${i.id}/retry-cae`, { method: 'POST' }), 'Se vuelve a pedir el CAE')} data-write>
                  Reintentar
                </button>
                <button className="btn sm" disabled={busy} onClick={() => act(() => api(`/invoices/${i.id}/to-manual`, { method: 'POST' }), 'Queda para cargar a mano en ARCA')} data-write>
                  Cargar a mano en ARCA
                </button>
              </span>
            )}
          </div>
        )}
        {i.arca.status === 'pendiente_manual' && can('invoices.issue') && <ManualLoad i={i} onDone={refresh} />}
        {i.voidedBy && (
          <div className="banner warn" style={{ margin: 0 }}>
            {i.voided ? 'Anulada' : 'Se está anulando'} con{' '}
            {i.voidedBy.id ? (
              <Link to={`/facturacion/facturas/${i.voidedBy.id}`}>{i.voidedBy.label}</Link>
            ) : (
              'una nota de crédito'
            )}
            : {i.voidedBy.reason}
          </div>
        )}
        {i.associated && (
          <div className="banner info" style={{ margin: 0 }}>
            Anula <Link to={`/facturacion/facturas/${i.associated.id}`}>{i.associated.label}</Link>
          </div>
        )}
        <div className="kv">
          <div>
            <span>Comprobante</span>
            <b>
              {invoiceTypeLabel(i.type)} {i.letter} · cód. {CBTE_CODE(i.cbteTipo)}
            </b>
          </div>
          <div>
            <span>Emitida</span>
            <b>{fmtDateTime(i.issuedAt)}</b>
          </div>
          <div>
            <span>Condición de venta</span>
            <b>
              {INVOICE_PAYMENTS.find(([k]) => k === i.payment.method)?.[1]}
              {i.payment.method === 'circulo' && ` · ${i.payment.installments} cuota(s) de ${formatARS(i.payment.installmentCents)}`}
            </b>
          </div>
          <div>
            <span>Total</span>
            <b className="num">{formatARS(i.totals.totalCents)}</b>
          </div>
          {i.arca.cae && (
            <div>
              <span>CAE</span>
              <b className="mono">
                {i.arca.cae} · vto. {i.arca.caeExpiry}
              </b>
            </div>
          )}
          <div>
            <span>ARCA</span>
            <b>
              {i.arca.source === 'manual' ? 'Carga manual' : 'Webservice'} · {i.arca.env === 'produccion' ? 'producción' : 'homologación'}
            </b>
          </div>
          {i.remitoNumbers.length > 0 && (
            <div>
              <span>Remitos</span>
              <b className="mono">{i.remitoNumbers.map((r) => `R ${r}`).join(', ')}</b>
            </div>
          )}
        </div>
        <div className="tablewrap">
          <table className="rt">
            <thead>
              <tr>
                <th>Descripción</th>
                <th className="r">Cant.</th>
                <th className="r">Neto</th>
                <th className="r">IVA</th>
              </tr>
            </thead>
            <tbody>
              {i.lines.map((l, k) => (
                <tr key={k}>
                  <td data-label="Descripción" className="full">
                    {l.description}
                  </td>
                  <td data-label="Cant." className="r num">
                    {l.qty}
                  </td>
                  <td data-label="Neto" className="r num">
                    {formatARS(l.netCents)}
                  </td>
                  <td data-label="IVA" className="r num">
                    {pctLabel(l.vatRate)}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
        <div className="totals num">
          {i.discountPct > 0 && (
            <div>
              <span>Descuento {i.discountPct}%</span>
              <span>−{formatARS(i.totals.discountCents)}</span>
            </div>
          )}
          <div>
            <span>Neto gravado</span>
            <span>{formatARS(i.totals.netCents)}</span>
          </div>
          {i.totals.vat.map((v) => (
            <div key={v.rate}>
              <span>IVA {pctLabel(v.rate)}</span>
              <span>{formatARS(v.vatCents)}</span>
            </div>
          ))}
          <div className="big">
            <span>Total</span>
            <span>{formatARS(i.totals.totalCents)}</span>
          </div>
        </div>
        {i.installments.length > 0 && (
          <div className="sub2">
            Cuotas del Círculo: {i.installments.map((x) => `${x.n}/${x.of} ${x.period} ${formatARS(x.amountCents)}${x.voided ? ' (anulada)' : ''}`).join(' · ')}
          </div>
        )}
        {i.sends.length > 0 && <div className="sub2">Envíos: {i.sends.map((s) => `${sendLabel(s)} · ${fmtDateTime(s.at)}`).join(' — ')}</div>}
        <div className="row" style={{ justifyContent: 'space-between', gap: 8 }}>
          <Link className="btn sm" to={`/clientes/${i.customerId}`}>
            Ver ficha del cliente
          </Link>
          <span className="row" style={{ gap: 6 }}>
            {can('returns.create') && authorized && i.type === 'factura' && !i.voidedBy && i.remitoIds.length > 0 && (
              <button className="btn sm" onClick={() => setReturning(true)} data-write>
                Devolución
              </button>
            )}
            {can('documents.void') && authorized && i.type === 'factura' && !i.voidedBy && (
              <button className="btn sm danger" onClick={() => setVoiding(true)} data-write>
                Anular con nota de crédito
              </button>
            )}
          </span>
        </div>
      </div>
      {returning && <ReturnModal remitoId={i.remitoIds.length === 1 ? i.remitoIds[0] : undefined} customerId={i.customerId} onClose={() => setReturning(false)} />}
      {voiding && <VoidInvoiceModal i={i} onClose={() => setVoiding(false)} onDone={(ncId) => (refresh(), navigate(`/facturacion/facturas/${ncId}`))} />}
      {sending && <SendInvoiceModal i={i} onClose={() => setSending(false)} onSent={refresh} />}
    </section>
  );
}

function Copy({ label, value }: { label: string; value: string }) {
  const toast = useToast();
  return (
    <div className="row" style={{ justifyContent: 'space-between', gap: 8, flexWrap: 'nowrap' }}>
      <span className="sub2" style={{ minWidth: 0 }}>
        {label}
      </span>
      <span className="row" style={{ gap: 6, flexWrap: 'nowrap' }}>
        <b className="mono" style={{ overflowWrap: 'anywhere' }}>
          {value}
        </b>
        <button
          type="button"
          className="btn sm"
          aria-label={`Copiar ${label}`}
          onClick={() =>
            navigator.clipboard
              ?.writeText(value)
              .then(() => toast(`${label} copiado`))
              .catch(() => undefined)
          }
        >
          Copiar
        </button>
      </span>
    </div>
  );
}

/** 9.4.2–9.4.4: resumen para copiar en "Comprobantes en línea" y carga de número, CAE y vencimiento. */
function ManualLoad({ i, onDone }: { i: Invoice; onDone: () => Promise<unknown> }) {
  const toast = useToast();
  const [f, setF] = useState({ number: '', cae: '', caeExpiry: '', total: (i.totals.totalCents / 100).toFixed(2).replace('.', ',') });
  const [warnings, setWarnings] = useState<string[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const amt = (c: number) => (c / 100).toFixed(2).replace('.', ',');
  const submit = async (e: FormEvent, force = false) => {
    e.preventDefault();
    setBusy(true);
    setError(null);
    try {
      const totalCents = Math.round(Number(f.total.replace(/\./g, '').replace(',', '.')) * 100);
      await api(`/invoices/${i.id}/manual-authorization`, { method: 'POST', body: { number: Number(f.number), cae: f.cae.trim(), caeExpiry: f.caeExpiry, totalCents, ...(force && { force: true }) } });
      await onDone();
      toast(`${invoiceLabel(i)} cargada como autorizada`);
    } catch (err) {
      if (err instanceof ApiError && (err.details as { warnings?: string[] } | undefined)?.warnings) setWarnings((err.details as { warnings: string[] }).warnings);
      else setError(errorText(err));
    } finally {
      setBusy(false);
    }
  };
  return (
    <section className="panel" aria-label="Carga manual en ARCA" style={{ background: 'var(--sunk)' }}>
      <div className="panel-h">
        <h2>Cargar en "Comprobantes en línea"</h2>
      </div>
      <div className="panel-b stack" style={{ gap: 8 }}>
        <Copy label="Comprobante" value={`${invoiceTypeLabel(i.type)} ${i.letter} (${CBTE_CODE(i.cbteTipo)})`} />
        <Copy label="Punto de venta" value={String(i.pointOfSale)} />
        <Copy label={`Receptor (${DOC_TIPO[i.receptor.docTipo] ?? i.receptor.docTipo})`} value={i.receptor.docNro} />
        <Copy label="Condición frente al IVA" value={i.customer.ivaCondition} />
        {i.lines.map((l, k) => (
          <Copy key={k} label={`Renglón ${k + 1}: ${l.description} × ${l.qty}`} value={`${amt(l.netCents)} · IVA ${pctLabel(l.vatRate)}`} />
        ))}
        {i.totals.vat.map((v) => (
          <Copy key={v.rate} label={`IVA ${pctLabel(v.rate)} sobre ${amt(v.baseCents)}`} value={amt(v.vatCents)} />
        ))}
        <Copy label="Neto gravado" value={amt(i.totals.netCents)} />
        <Copy label="IVA" value={amt(i.totals.vatCents)} />
        <Copy label="Total" value={amt(i.totals.totalCents)} />
        <form className="formgrid" onSubmit={(e) => void submit(e)} style={{ marginTop: 8 }}>
          <Field label="Número que asignó ARCA">
            <input inputMode="numeric" value={f.number} onChange={(e) => setF({ ...f, number: e.target.value.replace(/\D/g, '') })} required />
          </Field>
          <Field label="CAE (14 dígitos)">
            <input inputMode="numeric" value={f.cae} onChange={(e) => setF({ ...f, cae: e.target.value.replace(/\D/g, '') })} maxLength={14} required />
          </Field>
          <Field label="Vencimiento del CAE">
            <input type="date" value={f.caeExpiry} onChange={(e) => setF({ ...f, caeExpiry: e.target.value })} required />
          </Field>
          <Field label="Total del comprobante emitido">
            <input inputMode="decimal" value={f.total} onChange={(e) => setF({ ...f, total: e.target.value })} required />
          </Field>
          <div className="row" style={{ gridColumn: '1 / -1', gap: 8 }}>
            <button className="btn pri" disabled={busy} data-write>
              Guardar como autorizada
            </button>
          </div>
        </form>
        {warnings && (
          <div className="banner warn" role="alert" style={{ margin: 0, flexDirection: 'column', alignItems: 'stretch' }}>
            {warnings.map((w) => (
              <span key={w}>{w}</span>
            ))}
            <button className="btn sm" onClick={(e) => void submit(e, true)} disabled={busy} data-write>
              Guardar igual
            </button>
          </div>
        )}
        {error && (
          <div className="banner bad" role="alert" style={{ margin: 0 }}>
            {error}
          </div>
        )}
      </div>
    </section>
  );
}

function SendInvoiceModal({ i, onClose, onSent }: { i: Invoice; onClose: () => void; onSent: () => Promise<unknown> }) {
  const toast = useToast();
  const [to, setTo] = useState(i.customerEmail);
  const [error, setError] = useState<string | null>(null);
  const submit = async (e: FormEvent) => {
    e.preventDefault();
    try {
      await api(`/invoices/${i.id}/send`, { method: 'POST', body: { channel: 'email', to } });
      await onSent();
      toast(`${invoiceLabel(i)} enviada a ${to}`);
      onClose();
    } catch (err) {
      setError(errorText(err));
    }
  };
  return (
    <Modal
      title="Enviar factura por email"
      onClose={onClose}
      footer={
        <>
          <button className="btn" type="button" onClick={onClose}>
            Cancelar
          </button>
          <button className="btn pri" form="send-inv" disabled={!to} data-write>
            Enviar con el PDF
          </button>
        </>
      }
    >
      <form id="send-inv" className="stack" onSubmit={submit}>
        <Field label="Email">
          <input type="email" value={to} onChange={(e) => setTo(e.target.value)} required />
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

function VoidInvoiceModal({ i, onClose, onDone }: { i: Invoice; onClose: () => void; onDone: (ncId: string) => void }) {
  const [reason, setReason] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [key] = useState(newKey);
  const submit = async (e: FormEvent) => {
    e.preventDefault();
    try {
      const nc = await api<Invoice>(`/invoices/${i.id}/void`, { method: 'POST', body: { reason }, headers: { 'Idempotency-Key': key } });
      onClose();
      onDone(nc.id);
    } catch (err) {
      setError(errorText(err));
    }
  };
  return (
    <Modal
      title={`Anular ${invoiceLabel(i)}`}
      onClose={onClose}
      footer={
        <>
          <button className="btn" type="button" onClick={onClose}>
            Cancelar
          </button>
          <button className="btn pri" form="void-inv" disabled={reason.trim().length < 3} data-write>
            Emitir nota de crédito
          </button>
        </>
      }
    >
      <form id="void-inv" className="stack" onSubmit={submit}>
        <p className="sub">
          Se emite una nota de crédito {i.letter} por {formatARS(i.totals.totalCents)} asociada a esta factura. Cuando ARCA la autoriza, se revierte lo que asentó la factura en la cuenta corriente
          {i.remitoNumbers.length > 0 && ', los remitos quedan libres para volver a facturarlos'}
          {i.installments.length > 0 && ' y se dan de baja las cuotas del Círculo'}.
        </p>
        <Field label="Motivo">
          <input type="text" value={reason} onChange={(e) => setReason(e.target.value)} placeholder="Datos del cliente equivocados, descuento mal aplicado…" />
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

/** "Pasar a factura" desde un remito (7.9): letra, forma de pago y, si hace falta, carga manual en ARCA. */
export function InvoiceRemitoModal({ r, onClose }: { r: Remito; onClose: () => void }) {
  const navigate = useNavigate();
  const toast = useToast();
  const refresh = useInvoicesRefresh();
  const cf = r.customerIsSystem;
  const [letter, setLetter] = useState<'A' | 'B'>(cf ? 'B' : defaultLetter(r.customer.ivaCondition));
  const [method, setMethod] = useState(r.payment.method === 'contado' ? 'cobrado' : r.payment.method === 'circulo' ? 'circulo' : 'cuenta_corriente');
  const [installments, setInstallments] = useState<1 | 3 | 6>(3);
  const [manual, setManual] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [key] = useState(newKey);
  const submit = async (e: FormEvent) => {
    e.preventDefault();
    try {
      const inv = await api<Invoice>('/invoices/from-remitos', {
        method: 'POST',
        headers: { 'Idempotency-Key': key },
        body: { customerId: r.customerId, remitoIds: [r.id], letter, discountPct: 0, payment: { method, ...(method === 'circulo' && { installments }) }, ...(manual && { manual: true }) },
      });
      await refresh();
      toast(`${invoiceLabel(inv)} creada`);
      onClose();
      navigate(`/facturacion/facturas/${inv.id}`);
    } catch (err) {
      setError(errorText(err));
    }
  };
  return (
    <Modal
      title={`Facturar remito R ${r.formatted}`}
      onClose={onClose}
      footer={
        <>
          <button className="btn" type="button" onClick={onClose}>
            Cancelar
          </button>
          <button className="btn pri" form="inv-remito" data-write>
            Emitir factura {letter}
          </button>
        </>
      }
    >
      <form id="inv-remito" className="stack" onSubmit={submit}>
        <p className="sub">
          {r.customer.name} · {r.customer.ivaCondition} · {formatARS(r.totals.totalCents)}
        </p>
        <LetterAndPayment letter={letter} setLetter={setLetter} cf={cf} method={method} setMethod={setMethod} installments={installments} setInstallments={setInstallments} circulo={!!r.customer.circulo} />
        <label className="row" style={{ gap: 8 }}>
          <input type="checkbox" checked={manual} onChange={(e) => setManual(e.target.checked)} /> Cargarla a mano en "Comprobantes en línea" de ARCA
        </label>
        {error && (
          <div className="banner bad" role="alert">
            {error}
          </div>
        )}
      </form>
    </Modal>
  );
}

export function LetterAndPayment(p: {
  letter: 'A' | 'B';
  setLetter: (l: 'A' | 'B') => void;
  cf: boolean;
  method: string;
  setMethod: (m: string) => void;
  installments: 1 | 3 | 6;
  setInstallments: (n: 1 | 3 | 6) => void;
  circulo: boolean;
  extra?: ReactNode;
}) {
  return (
    <>
      <div className="row" style={{ justifyContent: 'space-between' }}>
        <span className="sub2" style={{ fontWeight: 600 }}>
          Tipo de factura
        </span>
        <div className="seg compact" role="group" aria-label="Tipo de factura">
          {(['A', 'B'] as const).map((l) => (
            <button key={l} type="button" className={p.letter === l ? 'on' : ''} aria-pressed={p.letter === l} disabled={l === 'A' && p.cf} onClick={() => p.setLetter(l)}>
              Factura {l}
            </button>
          ))}
        </div>
      </div>
      <Field label="Forma de pago">
        <select value={p.method} onChange={(e) => p.setMethod(e.target.value)}>
          {INVOICE_PAYMENTS.filter(([k]) => (k !== 'circulo' || p.circulo) && (k !== 'cuenta_corriente' || !p.cf)).map(([k, l]) => (
            <option key={k} value={k}>
              {l}
            </option>
          ))}
        </select>
      </Field>
      {p.method === 'circulo' && (
        <div className="seg compact" role="group" aria-label="Cuotas">
          {([1, 3, 6] as const).map((n) => (
            <button key={n} type="button" className={p.installments === n ? 'on' : ''} aria-pressed={p.installments === n} onClick={() => p.setInstallments(n)}>
              {n} cuota{n > 1 ? 's' : ''}
            </button>
          ))}
        </div>
      )}
      {p.extra}
    </>
  );
}

const thisPeriod = () => new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Argentina/Buenos_Aires', year: 'numeric', month: '2-digit' }).format(new Date());

/** 7.9 Archivo de liquidación del Círculo: cuotas del período, total, copiar y descargar. */
export function CirculoPanel() {
  const toast = useToast();
  const [period, setPeriod] = useState(thisPeriod);
  const st = useSettlement(period).data;
  const download = async () => {
    try {
      const res = await fetch(`/api/v1/circulo/settlement/file?period=${period}`, { headers: { Authorization: `Bearer ${getToken()}`, 'X-Requested-With': 'XMLHttpRequest' } });
      if (!res.ok) throw new Error('No se pudo generar el archivo');
      const text = await res.text();
      const url = URL.createObjectURL(new Blob([text], { type: 'text/plain' }));
      const a = document.createElement('a');
      a.href = url;
      a.download = `circulo-${period}.txt`;
      document.body.append(a);
      a.click();
      a.remove();
      setTimeout(() => URL.revokeObjectURL(url), 60_000);
    } catch (e) {
      toast(errorText(e), true);
    }
  };
  return (
    <section className="panel" style={{ marginTop: 16 }} aria-label="Archivo de liquidación del Círculo">
      <div className="panel-h" style={{ flexWrap: 'wrap', gap: 8 }}>
        <h2>Archivo de liquidación del Círculo</h2>
        <label className="row" style={{ gap: 6 }}>
          <span className="sub2">Período</span>
          <input type="month" aria-label="Período" value={period} onChange={(e) => setPeriod(e.target.value)} style={{ width: 170 }} />
        </label>
      </div>
      {st && st.items.length === 0 ? (
        <Empty title="No hay cuotas del Círculo en este período" />
      ) : (
        <>
          <div className="tablewrap">
            <table className="rt">
              <thead>
                <tr>
                  <th>Matrícula</th>
                  <th>Socio</th>
                  <th>Comprobante</th>
                  <th>Cuota</th>
                  <th className="r">Importe</th>
                </tr>
              </thead>
              <tbody>
                {st?.items.map((x) => (
                  <tr key={`${x.invoiceId}-${x.n}`}>
                    <td data-label="Matrícula" className="mono">
                      {x.license}
                    </td>
                    <td data-label="Socio">{x.customerName}</td>
                    <td data-label="Comprobante">
                      <Link to={`/facturacion/facturas/${x.invoiceId}`}>{x.invoice}</Link>
                    </td>
                    <td data-label="Cuota" className="num">
                      {x.n}/{x.of}
                    </td>
                    <td data-label="Importe" className="r num">
                      <b>{formatARS(x.amountCents)}</b>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          <div className="panel-b row" style={{ justifyContent: 'space-between', gap: 8 }}>
            <span>
              Total a liquidar: <b className="num">{st ? formatARS(st.totalCents) : '—'}</b> · {st?.items.length ?? 0} cuota(s)
            </span>
            <button className="btn sm" onClick={download}>
              Descargar archivo
            </button>
          </div>
        </>
      )}
    </section>
  );
}
