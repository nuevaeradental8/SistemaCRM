import { ADJUSTMENT_KINDS, formatARS, PAYMENT_METHODS, paymentMethodLabel } from '@ned/shared';
import { useCallback, useMemo, useState } from 'react';
import { Link } from 'react-router';
import { useAuth } from '../../app/auth';
import { SectionHeader, useFab } from '../../app/Layout';
import { SECTIONS } from '../../app/nav';
import { Empty, errorText, useToast } from '../../components/ui';
import { api } from '../../lib/api';
import { useTransferProofs, type TransferProof } from '../whatsapp/api';
import { useQueryClient } from '@tanstack/react-query';
import { fmtDateTime } from '../../lib/format';
import { creditPill, useAdjustments, useCustomers, useCustomerSummary, usePayments } from '../customers/api';
import { AdjustmentForm, PaymentModal, VoidModal } from '../customers/Modals';
import { AccumulatedPanel, ManualInvoicePanel } from './InvoiceForms';
import { ReturnsPanel } from './Returns';

const TABS = SECTIONS.find((s) => s.id === 'facturacion')!.tabs;
const fmtDate = (d: string) => fmtDateTime(d).split(' ')[0]!.replace(',', '');
type VoidTarget = { id: string; number: string; amountCents: number; customerName: string };

/** Comprobantes de transferencia que mandaron los clientes por WhatsApp (10.2): se confirman con el cobro registrado. */
function TransferProofsPanel() {
  const { can } = useAuth();
  const toast = useToast();
  const qc = useQueryClient();
  const proofs = useTransferProofs('pendiente');
  const [paying, setPaying] = useState<TransferProof | null>(null);
  if (!proofs.data?.length) return null;
  const resolve = async (p: TransferProof, body: object, ok: string) => {
    try {
      await api(`/transfer-proofs/${p.id}`, { method: 'PATCH', body });
      await qc.invalidateQueries({ queryKey: ['transfer-proofs'] });
      toast(ok);
    } catch (e) {
      toast(errorText(e), true);
    }
  };
  return (
    <section className="panel" style={{ marginBottom: 16 }}>
      <div className="panel-h">
        <h2>Transferencias por confirmar</h2>
        <span className="pill p-warn">{proofs.data.length}</span>
      </div>
      <div className="tablewrap">
        <table className="rt">
          <thead>
            <tr>
              <th>Recibido</th>
              <th>Cliente</th>
              <th>Pedido</th>
              <th>Comprobante</th>
              <th />
            </tr>
          </thead>
          <tbody>
            {proofs.data.map((p) => (
              <tr key={p.id}>
                <td data-label="Recibido">{fmtDateTime(p.createdAt)}</td>
                <td data-label="Cliente">{p.customer ? <Link to={`/clientes/${p.customer.id}`}>{p.customer.name}</Link> : '—'}</td>
                <td data-label="Pedido">{p.order ? `${p.order.number} · ${formatARS(p.order.totalCents)}` : '—'}</td>
                <td data-label="Comprobante">
                  {p.fileUrl ? (
                    <a href={p.fileUrl} target="_blank" rel="noopener noreferrer">
                      Ver foto
                    </a>
                  ) : (
                    <span className="muted">Descargando…</span>
                  )}
                  {p.conversationId && (
                    <>
                      {' · '}
                      <Link to={`/whatsapp/${p.conversationId}`}>Conversación</Link>
                    </>
                  )}
                </td>
                <td className="r full">
                  {can('payments.register') && (
                    <span className="row" style={{ gap: 6, justifyContent: 'flex-end' }}>
                      <button className="btn sm pri" onClick={() => setPaying(p)} data-write>
                        Registrar cobro y confirmar
                      </button>
                      <button className="btn sm" onClick={() => void resolve(p, { status: 'descartado' }, 'Comprobante descartado')} data-write>
                        Descartar
                      </button>
                    </span>
                  )}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      {paying && (
        <PaymentModal
          customerId={paying.customer?.id}
          amountCents={paying.order?.totalCents}
          reference={`Comprobante por WhatsApp${paying.order ? ` · ${paying.order.number}` : ''}`}
          onClose={() => setPaying(null)}
          onSaved={(paymentId) => resolve(paying, { status: 'confirmado', paymentId }, 'Transferencia confirmada')}
        />
      )}
    </section>
  );
}

/** 7.9 Cobranzas (Etapa 3): saldos por cliente y pagos recibidos. Los pendientes por pedido y transferencia llegan con la Etapa 5. */
export function CollectionsPage() {
  const { can } = useAuth();
  const [paying, setPaying] = useState<string | true | null>(null);
  const [voiding, setVoiding] = useState<VoidTarget | null>(null);
  const [method, setMethod] = useState('');
  const summary = useCustomerSummary();
  const debtors = useCustomers({ state: 'con_saldo' });
  const payments = usePayments({ method: method || undefined });
  const openNew = useCallback(() => setPaying(true), []);
  useFab(useMemo(() => (can('payments.register') ? { label: 'Registrar cobro', onClick: openNew } : null), [can, openNew]));
  const s = summary.data;

  return (
    <>
      <SectionHeader
        title="Facturación y cobros"
        tabs={TABS}
        actions={
          can('payments.register') && (
            <button className="btn pri desk" onClick={openNew} data-write>
              Registrar cobro
            </button>
          )
        }
      />
      <div className="strip">
        <div className="stat">
          <div className="l">Saldo a cobrar</div>
          <div className="v num">{s ? formatARS(s.receivableCents) : '—'}</div>
        </div>
        <div className="stat">
          <div className="l">Cta. cte. vencida</div>
          <div className="v num" style={{ color: s?.overdueCents ? 'var(--bad)' : undefined }}>
            {s ? formatARS(s.overdueCents) : '—'}
          </div>
        </div>
        <div className="stat">
          <div className="l">Sobre el tope</div>
          <div className="v num" style={{ color: s?.overLimit ? 'var(--bad)' : undefined }}>
            {s?.overLimit ?? '—'}
          </div>
        </div>
        <div className="stat">
          <div className="l">Cobrado (30 días)</div>
          <div className="v num">{payments.data ? formatARS(payments.data.last30DaysCents) : '—'}</div>
        </div>
      </div>

      <section className="panel" style={{ marginBottom: 16 }}>
        <div className="panel-h">
          <h2>Clientes con saldo</h2>
          <span className="muted">{debtors.data?.total ?? 0}</span>
        </div>
        {debtors.data?.items.length === 0 ? (
          <Empty title="Nadie debe nada" />
        ) : (
          <div className="tablewrap">
            <table className="rt">
              <thead>
                <tr>
                  <th>Cliente</th>
                  <th className="r">Saldo</th>
                  <th className="r">Vencido</th>
                  <th className="r">Tope</th>
                  <th>Situación</th>
                  <th />
                </tr>
              </thead>
              <tbody>
                {debtors.data?.items.map((c) => {
                  const [cls, label] = creditPill(c.credit);
                  return (
                    <tr key={c.id}>
                      <td data-label="Cliente">
                        <Link to={`/clientes/${c.id}`}>{c.name}</Link>
                      </td>
                      <td data-label="Saldo" className="r num">
                        <b>{formatARS(c.balanceCents)}</b>
                      </td>
                      <td data-label="Vencido" className="r num" style={{ color: c.credit.overdueCents ? 'var(--bad)' : undefined }}>
                        {c.credit.overdueCents ? formatARS(c.credit.overdueCents) : '—'}
                      </td>
                      <td data-label="Tope" className="r num">
                        {formatARS(c.creditLimitCents)}
                      </td>
                      <td data-label="Situación">
                        <span className={`pill ${cls}`}>{label}</span>
                      </td>
                      <td className="r full">
                        {can('payments.register') && (
                          <button className="btn sm" onClick={() => setPaying(c.id)} aria-label={`Registrar cobro de ${c.name}`} data-write>
                            Registrar cobro
                          </button>
                        )}
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}
      </section>

      <TransferProofsPanel />

      <section className="panel">
        <div className="panel-h" style={{ flexWrap: 'wrap', gap: 8 }}>
          <h2>Cobros recibidos</h2>
          <label className="field fsel">
            <span className="sr-only">Medio de cobro</span>
            <select aria-label="Medio de cobro" value={method} onChange={(e) => setMethod(e.target.value)}>
              <option value="">Todos los medios</option>
              {PAYMENT_METHODS.map(([k, l]) => (
                <option key={k} value={k}>
                  {l}
                </option>
              ))}
            </select>
          </label>
        </div>
        {payments.data?.items.length === 0 ? (
          <Empty title="Todavía no hay cobros" />
        ) : (
          <div className="tablewrap">
            <table className="rt">
              <thead>
                <tr>
                  <th>Recibo</th>
                  <th>Fecha</th>
                  <th>Cliente</th>
                  <th>Medio</th>
                  <th>Referencia</th>
                  <th className="r">Monto</th>
                  <th />
                </tr>
              </thead>
              <tbody>
                {payments.data?.items.map((p) => (
                  <tr key={p.id} style={p.voided ? { opacity: 0.55 } : undefined}>
                    <td data-label="Recibo" className="mono">
                      {p.number}
                    </td>
                    <td data-label="Fecha" className="num">
                      {fmtDate(p.at)}
                    </td>
                    <td data-label="Cliente">{p.customerName}</td>
                    <td data-label="Medio">{paymentMethodLabel(p.method)}</td>
                    <td data-label="Referencia" className="muted">
                      {p.reference || '—'}
                      {p.userName && <div className="sub2">por {p.userName}</div>}
                    </td>
                    <td data-label="Monto" className="r num">
                      <b style={p.voided ? { textDecoration: 'line-through' } : undefined}>{formatARS(p.amountCents)}</b>
                    </td>
                    <td className="r full">
                      {p.voided ? (
                        <span className="pill p-mute" title={p.voided.reason}>
                          Anulado
                        </span>
                      ) : (
                        can('documents.void') && (
                          <button className="btn sm" onClick={() => setVoiding(p)} aria-label={`Anular ${p.number}`} data-write>
                            Anular
                          </button>
                        )
                      )}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </section>
      {paying && <PaymentModal customerId={paying === true ? undefined : paying} onClose={() => setPaying(null)} />}
      {voiding && <VoidModal doc={voiding} path="payments" onClose={() => setVoiding(null)} />}
    </>
  );
}

const kindLabel = (k: string) => (k === 'monto_pendiente' ? 'Monto pendiente' : (ADJUSTMENT_KINDS.find(([x]) => x === k)?.[1] ?? k));

/** 7.9 Factura manual y ajustes: facturar remitos acumulados, factura manual, y monto pendiente, descuento y acreditación. */
export function AdjustmentsPage() {
  const { can } = useAuth();
  const list = useAdjustments();
  const [voiding, setVoiding] = useState<VoidTarget | null>(null);
  return (
    <>
      <SectionHeader title="Facturación y cobros" tabs={TABS} />
      {can('invoices.issue') && (
        <div className="grid2" style={{ marginBottom: 16 }}>
          <AccumulatedPanel />
          <ManualInvoicePanel />
        </div>
      )}
      <section className="panel">
        <div className="panel-h">
          <h2>Movimiento manual</h2>
        </div>
        <div className="panel-b">{can('account.adjust') ? <AdjustmentForm id="adj-inline" /> : <Empty title="No tenés permiso para registrar ajustes" />}</div>
      </section>
      <section className="panel" style={{ marginTop: 16 }}>
        <div className="panel-h">
          <h2>Historial de ajustes</h2>
          <span className="muted">{list.data?.length ?? 0}</span>
        </div>
        {list.data?.length === 0 ? (
          <Empty title="Todavía no hay movimientos manuales" />
        ) : (
          <div className="tablewrap">
            <table className="rt">
              <thead>
                <tr>
                  <th>Fecha</th>
                  <th>Comprobante</th>
                  <th>Cliente</th>
                  <th>Detalle</th>
                  <th className="r">Importe</th>
                  <th />
                </tr>
              </thead>
              <tbody>
                {list.data?.map((a) => (
                  <tr key={a.id} style={a.voided ? { opacity: 0.55 } : undefined}>
                    <td data-label="Fecha" className="num">
                      {fmtDate(a.at)}
                    </td>
                    <td data-label="Comprobante" className="mono">
                      {a.number}
                    </td>
                    <td data-label="Cliente">
                      <Link to={`/clientes/${a.customerId}`}>{a.customerName}</Link>
                    </td>
                    <td data-label="Detalle" className="muted">
                      {kindLabel(a.kind)} · {a.concept}
                      {a.userName && <div className="sub2">por {a.userName}</div>}
                    </td>
                    <td data-label="Importe" className="r num" style={{ color: a.sign < 0 ? 'var(--wa)' : undefined }}>
                      <span style={a.voided ? { textDecoration: 'line-through' } : undefined}>
                        {a.sign < 0 ? '−' : ''}
                        {formatARS(a.amountCents)}
                      </span>
                    </td>
                    <td className="r full">
                      {a.voided ? (
                        <span className="pill p-mute" title={a.voided.reason}>
                          Anulado
                        </span>
                      ) : (
                        can('documents.void') && (
                          <button className="btn sm" onClick={() => setVoiding(a)} aria-label={`Anular ${a.number}`} data-write>
                            Anular
                          </button>
                        )
                      )}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </section>
      <div style={{ marginTop: 16 }}>
        <ReturnsPanel title="Devoluciones" allowNew={false} />
      </div>
      {voiding && <VoidModal doc={voiding} path="account-adjustments" onClose={() => setVoiding(null)} />}
    </>
  );
}
