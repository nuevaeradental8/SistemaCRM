import { formatARS } from '@ned/shared';
import { useQueryClient } from '@tanstack/react-query';
import { useDeferredValue, useState, type FormEvent } from 'react';
import { Link, useNavigate, useParams, useSearchParams } from 'react-router';
import { useAuth } from '../../app/auth';
import { SectionHeader } from '../../app/Layout';
import { SECTIONS } from '../../app/nav';
import { Empty, errorText, Field, Modal, useToast } from '../../components/ui';
import { api, downloadPdf } from '../../lib/api';
import { ReturnModal, ReturnsPanel } from './Returns';
import { fmtDateTime, sendLabel } from '../../lib/format';
import { fmtDay } from '../orders/api';
import { REMITO_PILL, useRemito, useRemitos, type Remito } from './api';
import { DocsToggle, InvoiceRemitoModal } from './InvoicesPage';

const TABS = SECTIONS.find((s) => s.id === 'facturacion')!.tabs;
const STATES = [
  ['', 'Todos'],
  ['pendiente', 'Sin decidir'],
  ['solo_remito', 'Solo remito'],
  ['facturado', 'Facturados'],
  ['anulado', 'Anulados'],
] as const;

function useRemitosRefresh() {
  const qc = useQueryClient();
  return () => Promise.all(['remitos', 'remito', 'orders', 'customer', 'customers', 'ledger', 'products'].map((k) => qc.invalidateQueries({ queryKey: [k] })));
}

/** 7.9 Remitos y facturas (Etapa 5): remitos por pedido con vista previa, PDF con original y duplicado, envío y decisión. La factura llega con ARCA (Etapa 6). */
export function RemitosPage() {
  const { id } = useParams();
  const [sp] = useSearchParams();
  const navigate = useNavigate();
  const [q, setQ] = useState('');
  const [state, setState] = useState('');
  const customerId = sp.get('customerId') ?? undefined;
  const list = useRemitos({ q: useDeferredValue(q.trim()) || undefined, state: state || undefined, customerId });
  const selected = id ?? (window.matchMedia('(min-width: 640px)').matches ? list.data?.[0]?.id : undefined);

  return (
    <>
      <SectionHeader title="Facturación y cobros" tabs={TABS} />
      <DocsToggle current="remitos" />
      <div className={`remitos${id ? ' has-sel' : ''}`}>
        <section className="panel rem-list">
          <div className="panel-b stack" style={{ gap: 10 }}>
            <input type="search" aria-label="Buscar remito" placeholder="Número, pedido o cliente" value={q} onChange={(e) => setQ(e.target.value)} />
            <div className="seg compact" role="group" aria-label="Estado">
              {STATES.map(([k, l]) => (
                <button key={k} className={state === k ? 'on' : ''} onClick={() => setState(k)} aria-pressed={state === k}>
                  {l}
                </button>
              ))}
            </div>
            {customerId && (
              <div className="row" style={{ justifyContent: 'space-between' }}>
                <span className="muted">Remitos de {list.data?.[0]?.customerName ?? 'un cliente'}</span>
                <button className="btn sm" onClick={() => navigate('/facturacion/remitos')}>
                  Ver todos
                </button>
              </div>
            )}
          </div>
          {list.data?.length === 0 ? (
            <Empty title="No hay remitos con este filtro" />
          ) : (
            <div className="list-pick" style={{ maxHeight: 680 }}>
              {list.data?.map((r) => {
                const [cls, label] = REMITO_PILL[r.state];
                return (
                  <button key={r.id} className={r.id === selected ? 'on' : ''} onClick={() => navigate(`/facturacion/remitos/${r.id}${customerId ? `?customerId=${customerId}` : ''}`)}>
                    <span>
                      <b className="mono">R {r.formatted}</b>
                      <br />
                      <span className="sub2">
                        {r.customerName} · {r.orderNumber}
                      </span>
                    </span>
                    <span style={{ textAlign: 'right' }}>
                      <b className="num" style={{ whiteSpace: 'nowrap' }}>{formatARS(r.totalCents)}</b>
                      <br />
                      <span className={`pill ${cls}`}>{label}</span>
                    </span>
                  </button>
                );
              })}
            </div>
          )}
        </section>
        <div className="rem-detail">{selected ? <RemitoDetail id={selected} /> : list.data && list.data.length > 0 && <Empty title="Elegí un remito" />}</div>
      </div>
    </>
  );
}

function RemitoDetail({ id }: { id: string }) {
  const { can } = useAuth();
  const toast = useToast();
  const refresh = useRemitosRefresh();
  const r = useRemito(id).data;
  const [sending, setSending] = useState(false);
  const [voiding, setVoiding] = useState(false);
  const [returning, setReturning] = useState(false);
  const [invoicing, setInvoicing] = useState(false);
  const [busy, setBusy] = useState(false);
  if (!r) return <div className="panel panel-b muted">Cargando…</div>;
  const [cls, label] = REMITO_PILL[r.state];
  const open = r.state === 'pendiente' || r.state === 'solo_remito';

  const act = async (fn: () => Promise<unknown>, ok: string) => {
    setBusy(true);
    try {
      await fn();
      await refresh();
      toast(ok);
    } catch (e) {
      toast(errorText(e));
    } finally {
      setBusy(false);
    }
  };
  const pdf = () => act(() => downloadPdf(`/remitos/${r.id}/pdf`), `Remito R ${r.formatted} descargado`);
  const whatsapp = () => act(() => api(`/remitos/${r.id}/send`, { method: 'POST', body: { channel: 'whatsapp' } }), 'Envío por WhatsApp registrado');
  const decide = (decision: 'solo_remito' | 'pendiente') =>
    act(() => api(`/remitos/${r.id}/decision`, { method: 'POST', body: { decision, version: r.version } }), decision === 'solo_remito' ? 'Queda como remito, sin factura' : 'Remito sin decidir');

  return (
    <section className="panel">
      <div className="panel-h" style={{ flexWrap: 'wrap', gap: 8 }}>
        <div className="stack" style={{ gap: 4 }}>
          <Link to="/facturacion/remitos" className="monly sub2">
            ‹ Remitos
          </Link>
          <h2 className="mono">R {r.formatted}</h2>
          <span>
            <span className={`pill ${cls}`}>{label}</span> <span className="muted">{r.customer.name}</span>
          </span>
        </div>
        <div className="row" style={{ gap: 6 }}>
          <button className="btn sm" onClick={pdf} disabled={busy}>
            PDF original y duplicado
          </button>
          {can('invoices.issue') && r.state !== 'anulado' && (
            <>
              <button className="btn sm" onClick={() => setSending(true)} data-write>
                Enviar por email
              </button>
              <button className="btn sm" onClick={whatsapp} disabled={busy} data-write>
                Registrar envío por WhatsApp
              </button>
            </>
          )}
        </div>
      </div>
      <div className="panel-b stack">
        {r.voided && (
          <div className="banner bad" role="status">
            Anulado el {fmtDateTime(r.voided.at)}
            {r.voided.userName && ` por ${r.voided.userName}`}: {r.voided.reason}
          </div>
        )}
        {open && can('invoices.issue') && (
          <div className="banner info" style={{ display: 'flex', flexWrap: 'wrap', gap: 8, alignItems: 'center', justifyContent: 'space-between' }}>
            {r.state === 'pendiente' ? (
              <>
                <span>
                  <b>¿Pasar a factura electrónica?</b> Se emite en ARCA con los mismos productos e importes, o queda como remito.
                </span>
                <span className="row" style={{ gap: 6 }}>
                  <button className="btn sm pri" onClick={() => setInvoicing(true)} disabled={busy} data-write>
                    Pasar a factura
                  </button>
                  <button className="btn sm" onClick={() => decide('solo_remito')} disabled={busy} data-write>
                    Dejar como remito
                  </button>
                </span>
              </>
            ) : (
              <>
                <span>
                  <b>Queda como remito.</b> No se emite factura para este pedido.
                </span>
                <button className="btn sm" onClick={() => decide('pendiente')} disabled={busy} data-write>
                  Volver a sin decidir
                </button>
              </>
            )}
          </div>
        )}
        {r.invoiceId && can('invoices.issue') && (
          <div className="banner info" style={{ margin: 0 }}>
            Facturado · <Link to={`/facturacion/facturas/${r.invoiceId}`}>Ver factura</Link>
          </div>
        )}
        <div className="kv">
          <div>
            <span>Pedido</span>
            <b className="mono">{r.orderNumber}</b>
          </div>
          <div>
            <span>Fecha</span>
            <b>{fmtDateTime(r.issuedAt)}</b>
          </div>
          <div>
            <span>Condición de venta</span>
            <b>{r.payment.label}</b>
          </div>
          <div>
            <span>Entrega</span>
            <b>{r.delivery}</b>
          </div>
          <div>
            <span>Total</span>
            <b className="num">{formatARS(r.totals.totalCents)}</b>
          </div>
          {r.userName && (
            <div>
              <span>Emitido por</span>
              <b>{r.userName}</b>
            </div>
          )}
        </div>
        {/* 12.4.4: en celular, resumen y botón del PDF; la hoja A4 solo en pantallas grandes. */}
        <div className="desk">
          <div className="copias">
            {r.issuer.copies.map((c, i) => (
              <span key={c} className={i === 0 ? 'on' : ''}>
                {c}
              </span>
            ))}
            <span className="muted">El PDF trae {r.issuer.copies.length === 1 ? 'una copia' : `las ${r.issuer.copies.length} copias`}</span>
          </div>
          <RemitoSheet r={r} />
        </div>
        <ul className="monly stack" style={{ margin: 0, paddingLeft: 18 }}>
          {r.items.map((i) => (
            <li key={i.variantId}>
              {i.qty}× {i.name} {i.variantName} · <b className="num">{formatARS(i.lineNetCents)}</b>
            </li>
          ))}
        </ul>
        {r.accountSnapshot && (
          <div className="monly banner info">
            Cuenta corriente: saldo anterior {formatARS(r.accountSnapshot.previousBalanceCents)} · compra {formatARS(r.accountSnapshot.purchaseCents)} · saldo total <b>{formatARS(r.accountSnapshot.newBalanceCents)}</b>
          </div>
        )}
        {r.sends.length > 0 && (
          <div className="sub2">
            Envíos:{' '}
            {r.sends
              .map((s) => `${sendLabel(s)} · ${fmtDateTime(s.at)}${s.userName ? ` · ${s.userName}` : ''}`)
              .join(' — ')}
          </div>
        )}
        <div className="row" style={{ gap: 8, justifyContent: 'space-between' }}>
          <Link to={`/clientes/${r.customerId}`} className="btn sm">
            Ver ficha del cliente
          </Link>
          <span className="row" style={{ gap: 6 }}>
            {can('returns.create') && !r.voided && (
              <button className="btn sm" onClick={() => setReturning(true)} data-write>
                Devolución
              </button>
            )}
            {can('documents.void') && open && (
              <button className="btn sm danger" onClick={() => setVoiding(true)} data-write>
                Anular remito
              </button>
            )}
          </span>
        </div>
        <ReturnsPanel remitoId={r.id} title="Devoluciones de este remito" />
      </div>
      {returning && <ReturnModal remitoId={r.id} onClose={() => setReturning(false)} />}
      {sending && <SendModal r={r} onClose={() => setSending(false)} onSent={refresh} />}
      {voiding && <VoidRemitoModal r={r} onClose={() => setVoiding(false)} onDone={refresh} />}
      {invoicing && <InvoiceRemitoModal r={r} onClose={() => setInvoicing(false)} />}
    </section>
  );
}

/** Hoja del remito como en la demo (vista previa del PDF). */
function RemitoSheet({ r }: { r: Remito }) {
  const b = r.issuer.business;
  return (
    <div className="doc" aria-label="Vista previa del remito">
      <div className="dh">
        <div className="mbrete">
          <div>
            <div className="dt">{b.name}</div>
            <div className="muted">{[b.legalName, b.address, [b.phone, b.email].filter(Boolean).join(' · ')].filter(Boolean).map((l) => (
              <div key={l}>{l}</div>
            ))}</div>
          </div>
        </div>
        <div className="letterwrap">
          <div className="letter">R</div>
          <span>COD. 91</span>
        </div>
        <div style={{ textAlign: 'right' }}>
          <div className="dt">REMITO</div>
          <div className="mono">N° {r.formatted}</div>
          <div className="muted">
            Fecha: {fmtDay(r.issuedAt)}
            {b.cuit && <div>CUIT {b.cuit}{b.iibb && ` · IIBB ${b.iibb}`}</div>}
          </div>
        </div>
      </div>
      <div className="leyenda">{r.voided ? 'Anulado · ' : ''}Documento no válido como factura</div>
      <div className="docparty">
        <div>
          <span className="muted">Cliente</span>
          <br />
          <b>{r.customer.name}</b>
          <br />
          <span className="muted">
            {[r.customer.cuit && `CUIT/DNI ${r.customer.cuit}`, r.customer.ivaCondition, r.customer.circulo && `Socio Círculo ${r.customer.circulo}`].filter(Boolean).join(' · ')}
            {r.customer.address && <div>Entrega: {r.customer.address}</div>}
          </span>
        </div>
        <div>
          <span className="muted">Pedido:</span> {r.orderNumber}
          <br />
          <span className="muted">Condición de venta:</span> {r.payment.label}
          <br />
          <span className="muted">Entrega:</span> {r.delivery}
        </div>
      </div>
      <div className="tablewrap">
        <table>
          <thead>
            <tr>
              <th>Cód.</th>
              <th>Descripción</th>
              <th className="r">Cant.</th>
              <th className="r">P. unit.</th>
              <th className="r">Importe</th>
            </tr>
          </thead>
          <tbody>
            {r.items.map((i) => (
              <tr key={i.variantId}>
                <td className="mono">{i.sku}</td>
                <td>
                  {i.name} — {i.variantName}
                  {i.discountPct > 0 && ` (desc. ${i.discountPct}%)`}
                </td>
                <td className="r num">{i.qty}</td>
                <td className="r num">{formatARS(i.unitPriceCents)}</td>
                <td className="r num">{formatARS(i.lineNetCents)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      <div className="doctail">
        {r.accountSnapshot ? (
          <div className="ccbox">
            <div className="cct">Cuenta corriente</div>
            <div>
              <span>Saldo anterior</span>
              <b className="num">{formatARS(r.accountSnapshot.previousBalanceCents)}</b>
            </div>
            <div>
              <span>Compra del día</span>
              <b className="num">{formatARS(r.accountSnapshot.purchaseCents)}</b>
            </div>
            <div className="cctot">
              <span>Saldo total</span>
              <b className="num">{formatARS(r.accountSnapshot.newBalanceCents)}</b>
            </div>
          </div>
        ) : (
          <div />
        )}
        <div className="tot num">
          {r.discountPct > 0 && (
            <>
              <div>Subtotal: {formatARS(r.totals.grossCents)}</div>
              <div>
                Descuento {r.discountPct}%: −{formatARS(r.totals.discountCents)}
              </div>
            </>
          )}
          <div>Neto: {formatARS(r.totals.netCents)}</div>
          <div>IVA: {formatARS(r.totals.vatCents)}</div>
          <div className="big">Total: {formatARS(r.totals.totalCents)}</div>
        </div>
      </div>
      {r.issuer.footer && <div className="muted" style={{ marginTop: 8, fontSize: 11.5 }}>{r.issuer.footer}</div>}
      <div className="firmas">
        <span>Recibí conforme · Firma</span>
        <span>Aclaración</span>
        <span>DNI</span>
      </div>
    </div>
  );
}

function SendModal({ r, onClose, onSent }: { r: Remito; onClose: () => void; onSent: () => Promise<unknown> }) {
  const toast = useToast();
  const [to, setTo] = useState(r.customerEmail);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const submit = async (e: FormEvent) => {
    e.preventDefault();
    setBusy(true);
    try {
      await api(`/remitos/${r.id}/send`, { method: 'POST', body: { channel: 'email', to } });
      await onSent();
      toast(`Remito R ${r.formatted} enviado a ${to}`);
      onClose();
    } catch (err) {
      setError(errorText(err));
    } finally {
      setBusy(false);
    }
  };
  return (
    <Modal
      title="Enviar remito por email"
      onClose={onClose}
      footer={
        <>
          <button className="btn" type="button" onClick={onClose}>
            Cancelar
          </button>
          <button className="btn pri" form="send-remito" disabled={busy || !to} data-write>
            Enviar con el PDF
          </button>
        </>
      }
    >
      <form id="send-remito" className="stack" onSubmit={submit}>
        <Field label="Email">
          <input type="email" value={to} onChange={(e) => setTo(e.target.value)} required />
        </Field>
        <p className="sub2">Sale con el PDF adjunto (original y duplicado).</p>
        {error && (
          <div className="banner bad" role="alert">
            {error}
          </div>
        )}
      </form>
    </Modal>
  );
}

function VoidRemitoModal({ r, onClose, onDone }: { r: Remito; onClose: () => void; onDone: () => Promise<unknown> }) {
  const toast = useToast();
  const [reason, setReason] = useState('');
  const [error, setError] = useState<string | null>(null);
  const submit = async (e: FormEvent) => {
    e.preventDefault();
    try {
      await api(`/remitos/${r.id}/void`, { method: 'POST', body: { reason, version: r.version } });
      await onDone();
      toast(`Remito R ${r.formatted} anulado`);
      onClose();
    } catch (err) {
      setError(errorText(err));
    }
  };
  return (
    <Modal
      title={`Anular remito R ${r.formatted}`}
      onClose={onClose}
      footer={
        <>
          <button className="btn" type="button" onClick={onClose}>
            Cancelar
          </button>
          <button className="btn pri" form="void-remito" disabled={reason.trim().length < 3} data-write>
            Anular remito
          </button>
        </>
      }
    >
      <form id="void-remito" className="stack" onSubmit={submit}>
        <p className="sub">
          {r.customer.name} · {formatARS(r.totals.totalCents)}. Se repone el stock y se compensa la venta en la cuenta corriente.{' '}
          {r.orderSource === 'pos' ? 'La venta de mostrador queda anulada.' : `El pedido ${r.orderNumber} vuelve a "nuevo".`} Los cobros no se tocan: se anulan aparte.
        </p>
        <Field label="Motivo">
          <input type="text" value={reason} onChange={(e) => setReason(e.target.value)} placeholder="Error de carga, el cliente no lo recibió…" />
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
