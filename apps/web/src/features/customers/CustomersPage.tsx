import { formatARS, formatCuit, ledgerTypeLabel, PREFERRED_PAYMENTS } from '@ned/shared';
import { useCallback, useMemo, useState } from 'react';
import { Link, useNavigate, useParams } from 'react-router';
import { useAuth } from '../../app/auth';
import { SectionHeader, useFab } from '../../app/Layout';
import { useQueryClient } from '@tanstack/react-query';
import { Empty, errorText, useToast } from '../../components/ui';
import { api } from '../../lib/api';
import { useConversations } from '../whatsapp/api';
import { fmtDateTime } from '../../lib/format';
import { creditPill, useCustomer, useCustomerSummary, useCustomers, useLedger, type Customer, type CustomerFilter } from './api';
import { CustomerOrders } from '../orders/CustomerOrders';
import { ReturnsPanel } from '../billing/Returns';
import { ConsumptionPanel } from './Consumption';
import { AdjustmentModal, CreditLimitModal, CustomerModal, PaymentModal } from './Modals';

const STATES: [CustomerFilter['state'] | undefined, string][] = [
  [undefined, 'Todos'],
  ['con_saldo', 'Con saldo'],
  ['vencidos', 'Vencidos'],
  ['sobre_tope', 'Sobre tope'],
];
const fmtDate = (d: string) => fmtDateTime(d).split(' ')[0]!.replace(',', '');
const prefLabel = (k: string) => PREFERRED_PAYMENTS.find(([p]) => p === k)?.[1] ?? k;

/** 7.8 Clientes: ficha, cuenta corriente con tope y movimientos. En celular, lista y ficha son pantallas separadas. */
export function CustomersPage() {
  const { id } = useParams();
  const navigate = useNavigate();
  const { can } = useAuth();
  const [filter, setFilter] = useState<CustomerFilter>({});
  const [creating, setCreating] = useState(false);
  const list = useCustomers(filter);
  const summary = useCustomerSummary();
  const openNew = useCallback(() => setCreating(true), []);
  useFab(useMemo(() => (can('customers.edit') && !id ? { label: 'Nuevo cliente', onClick: openNew } : null), [can, openNew, id]));
  const selected = id ?? list.data?.items[0]?.id;
  const s = summary.data;

  return (
    <>
      <SectionHeader
        title="Clientes"
        actions={
          can('customers.edit') && (
            <button className="btn pri desk" onClick={openNew} data-write>
              Nuevo cliente
            </button>
          )
        }
      />
      <div className={`cli${id ? ' has-sel' : ''}`}>
        <div className="strip cli-list">
          <div className="stat">
            <div className="l">Clientes</div>
            <div className="v num">{s?.customers ?? '—'}</div>
          </div>
          <div className="stat">
            <div className="l">Socios del Círculo</div>
            <div className="v num">{s?.circulo ?? '—'}</div>
          </div>
          <div className="stat">
            <div className="l">Saldo a cobrar</div>
            <div className="v num">{s ? formatARS(s.receivableCents) : '—'}</div>
          </div>
          <div className="stat">
            <div className="l">Vencidos / sobre el tope</div>
            <div className="v num" style={{ color: s && (s.overdue || s.overLimit) ? 'var(--bad)' : undefined }}>
              {s ? `${s.overdue} / ${s.overLimit}` : '—'}
            </div>
          </div>
        </div>
        <div className="grid2 side">
          <section className="panel cli-list">
            <div className="panel-h stack" style={{ alignItems: 'stretch', gap: 8 }}>
              <input type="search" aria-label="Buscar cliente" placeholder="Buscar por nombre, CUIT o teléfono" value={filter.q ?? ''} onChange={(e) => setFilter({ ...filter, q: e.target.value || undefined })} />
              <div className="seg compact" role="group" aria-label="Filtrar por estado">
                {STATES.map(([k, l]) => (
                  <button key={l} type="button" aria-pressed={filter.state === k} onClick={() => setFilter({ ...filter, state: k })}>
                    {l}
                  </button>
                ))}
              </div>
            </div>
            <div className="list-pick" style={{ maxHeight: 640 }}>
              {list.data?.items.map((c) => {
                const [cls, label] = creditPill(c.credit);
                return (
                  <button key={c.id} aria-pressed={c.id === selected} onClick={() => navigate(`/clientes/${c.id}`)}>
                    <span style={{ minWidth: 0 }}>
                      <b>{c.name}</b>
                      <div className="sub2">
                        {c.code}
                        {c.circulo.member && ' · Círculo'}
                        {!c.active && ' · inactivo'}
                      </div>
                    </span>
                    <span style={{ textAlign: 'right', flex: 'none' }}>
                      <span className="num" style={{ fontWeight: 600 }}>
                        {formatARS(Math.max(0, c.balanceCents))}
                      </span>
                      <br />
                      <span className={`pill ${cls}`}>{label}</span>
                    </span>
                  </button>
                );
              })}
              {list.data?.items.length === 0 && <Empty title="Sin resultados" />}
            </div>
          </section>
          <div className="cli-detail">{selected ? <CustomerDetail id={selected} /> : list.data && <Empty title="Todavía no hay clientes" />}</div>
        </div>
      </div>
      {creating && <CustomerModal onClose={() => setCreating(false)} onSaved={(c) => navigate(`/clientes/${c.id}`)} />}
    </>
  );
}

function CustomerDetail({ id }: { id: string }) {
  const { can } = useAuth();
  const q = useCustomer(id);
  const [modal, setModal] = useState<'edit' | 'pay' | 'adjust' | 'limit' | null>(null);
  const c = q.data;
  if (q.isError) return <Empty title="No existe ese cliente" />;
  if (!c) return null;
  const cr = c.credit;
  const pct = cr.limitCents ? Math.min(100, (Math.max(0, cr.balanceCents) / cr.limitCents) * 100) : cr.balanceCents > 0 ? 100 : 0;
  return (
    <div className="stack">
      <Link to="/clientes" className="monly btn sm" style={{ alignSelf: 'flex-start' }}>
        ‹ Clientes
      </Link>
      <section className="panel">
        <div className="panel-h" style={{ flexWrap: 'wrap', gap: 10 }}>
          <div className="stack" style={{ gap: 6 }}>
            <h2>{c.name}</h2>
            <div className="row" style={{ gap: 4, flexWrap: 'wrap' }}>
              <span className="pill p-mute">{c.code}</span>
              <span className="pill p-mute">{c.ivaCondition}</span>
              {c.circulo.member && <span className="pill p-acc">Socio Círculo{c.circulo.license && ` · ${c.circulo.license}`}</span>}
              <span className="pill p-info">Paga por {prefLabel(c.preferredPayment).toLowerCase()}</span>
              {!c.active && <span className="pill p-warn">Inactivo</span>}
            </div>
          </div>
          <div className="row" style={{ flexWrap: 'wrap' }}>
            {can('customers.edit') && (
              <button className="btn sm" onClick={() => setModal('edit')} data-write>
                Editar
              </button>
            )}
            {can('account.adjust') && (
              <button className="btn sm" onClick={() => setModal('adjust')} data-write>
                Movimiento manual
              </button>
            )}
            {can('payments.register') && (
              <button className="btn sm pri" onClick={() => setModal('pay')} data-write>
                Registrar cobro
              </button>
            )}
          </div>
        </div>
        <div className="panel-b stack" style={{ gap: 14 }}>
          <div className="kv">
            <div>
              <span>CUIT</span>
              <b className="mono">{c.cuit ? formatCuit(c.cuit) : '—'}</b>
            </div>
            <div>
              <span>WhatsApp</span>
              <b className="mono">{c.phone ? <a href={`https://wa.me/${c.phone.slice(1)}`} target="_blank" rel="noreferrer">{c.phone}</a> : '—'}</b>
            </div>
            <div>
              <span>Email</span>
              <b>{c.email ? <a href={`mailto:${c.email}`}>{c.email}</a> : '—'}</b>
            </div>
            <div>
              <span>Dirección de entrega</span>
              <b>{c.deliveryAddress || '—'}</b>
            </div>
            {c.notes && (
              <div style={{ gridColumn: '1 / -1' }}>
                <span>Notas</span>
                <b>{c.notes}</b>
              </div>
            )}
          </div>
          <CreditBox c={c} pct={pct} onLimit={can('credit.override') ? () => setModal('limit') : undefined} />
        </div>
      </section>
      <LedgerPanel c={c} />
      <CustomerOrders customerId={c.id} />
      {(can('whatsapp.reply') || can('settings.agent')) && <CustomerWhatsapp customerId={c.id} />}
      <ConsumptionPanel customerId={c.id} />
      <ReturnsPanel customerId={c.id} allowNew />
      {modal === 'edit' && <CustomerModal customer={c} onClose={() => setModal(null)} />}
      {modal === 'pay' && <PaymentModal customerId={c.id} onClose={() => setModal(null)} />}
      {modal === 'adjust' && <AdjustmentModal customerId={c.id} onClose={() => setModal(null)} />}
      {modal === 'limit' && <CreditLimitModal customer={c} onClose={() => setModal(null)} />}
    </div>
  );
}

function CreditBox({ c, pct, onLimit }: { c: Customer; pct: number; onLimit?: () => void }) {
  const cr = c.credit;
  return (
    <div className="stack" style={{ gap: 6 }}>
      <div className="row" style={{ justifyContent: 'space-between', flexWrap: 'wrap', gap: 6, fontSize: 13 }}>
        <span>
          Saldo <b className="num">{formatARS(cr.balanceCents)}</b> · tope <b className="num">{formatARS(cr.limitCents)}</b> · disponible <b className="num">{formatARS(cr.availableCents)}</b>
          {onLimit && (
            <>
              {' '}
              <button type="button" className="btn sm" onClick={onLimit} data-write>
                Cambiar tope
              </button>
            </>
          )}
        </span>
        {cr.overLimit ? (
          <span className="pill p-bad">Supera el tope por {formatARS(cr.balanceCents - cr.limitCents)}</span>
        ) : cr.overdueCents > 0 ? (
          <span className="pill p-bad">Vencido {formatARS(cr.overdueCents)}</span>
        ) : (
          <span className="pill p-ok">Sin vencidos</span>
        )}
      </div>
      <div className="bar" role="meter" aria-label="Uso del tope" aria-valuemin={0} aria-valuemax={100} aria-valuenow={Math.round(pct)}>
        <i style={{ width: `${pct}%`, background: pct >= 90 || cr.overdueCents ? 'var(--bad)' : undefined }} />
      </div>
      {cr.limitCents === 0 && <span className="sub">Sin cuenta corriente habilitada (tope $0).</span>}
      {cr.overdueCents > 0 && cr.oldestOverdueAt && (
        <span className="sub">
          Deuda más vieja impaga desde el {fmtDate(cr.oldestOverdueAt)} (plazo {c.termDays} días).
        </span>
      )}
    </div>
  );
}

function LedgerPanel({ c }: { c: Customer }) {
  const { can } = useAuth();
  const [page, setPage] = useState(1);
  const q = useLedger(c.id, page);
  const rows = q.data?.items ?? [];
  const pages = q.data ? Math.max(1, Math.ceil(q.data.total / q.data.limit)) : 1;
  return (
    <section className="panel">
      <div className="panel-h">
        <h2>Cuenta corriente</h2>
        <span className="num">
          Saldo: <b>{formatARS(c.balanceCents)}</b>
        </span>
      </div>
      {rows.length === 0 ? (
        <Empty title="Sin movimientos todavía" />
      ) : (
        <div className="tablewrap">
          <table className="rt">
            <thead>
              <tr>
                <th>Fecha</th>
                <th>Comprobante</th>
                <th>Detalle</th>
                <th className="r">Debe</th>
                <th className="r">Haber</th>
                <th className="r">Saldo</th>
              </tr>
            </thead>
            <tbody>
              {rows.map((r) => (
                <tr key={r.id}>
                  <td data-label="Fecha" className="num">
                    {fmtDate(r.docDate ?? r.at)}
                  </td>
                  <td data-label="Comprobante" className="mono">
                    {r.refType === 'remito' && r.refId && can('orders.dispatch') ? (
                      <Link to={`/facturacion/remitos/${r.refId}`}>
                        {ledgerTypeLabel(r.type)} {r.refNumber}
                      </Link>
                    ) : (
                      <>
                        {ledgerTypeLabel(r.type)} {r.refNumber}
                      </>
                    )}
                  </td>
                  <td data-label="Detalle" className="muted">
                    {r.description}
                    {r.userName && <div className="sub2">por {r.userName}</div>}
                  </td>
                  <td data-label="Debe" className={`r num${r.debitCents ? '' : ' empty'}`}>
                    {r.debitCents ? formatARS(r.debitCents) : ''}
                  </td>
                  <td data-label="Haber" className={`r num${r.creditCents ? '' : ' empty'}`} style={{ color: 'var(--wa)' }}>
                    {r.creditCents ? formatARS(r.creditCents) : ''}
                  </td>
                  <td data-label="Saldo" className="r num">
                    <b>{formatARS(r.balanceAfterCents)}</b>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
      {pages > 1 && (
        <div className="row" style={{ justifyContent: 'center', padding: 10 }}>
          <button className="btn sm" disabled={page <= 1} onClick={() => setPage(page - 1)}>
            Más nuevos
          </button>
          <span className="muted">
            {page} de {pages}
          </span>
          <button className="btn sm" disabled={page >= pages} onClick={() => setPage(page + 1)}>
            Más viejos
          </button>
        </div>
      )}
    </section>
  );
}

/** Conversaciones de WhatsApp del cliente; el admin puede borrarlas ya si el cliente lo pide (Ley 25.326, 10.6.7). */
function CustomerWhatsapp({ customerId }: { customerId: string }) {
  const { can } = useAuth();
  const toast = useToast();
  const qc = useQueryClient();
  const convs = useConversations({ customerId });
  const list = convs.data ?? [];
  if (!list.length && !can('settings.agent')) return null;
  const remove = async () => {
    if (!confirm('¿Borrar todas las conversaciones de WhatsApp de este cliente? No se puede deshacer. Sus pedidos y comprobantes quedan.')) return;
    try {
      const r = await api<{ conversations: number; messages: number }>(`/customers/${customerId}/conversations`, { method: 'DELETE' });
      await qc.invalidateQueries({ queryKey: ['conversations'] });
      toast(`Se borraron ${r.conversations} conversaciones (${r.messages} mensajes)`);
    } catch (e) {
      toast(errorText(e), true);
    }
  };
  return (
    <section className="panel">
      <div className="panel-h">
        <h2>WhatsApp</h2>
        {can('settings.agent') && list.length > 0 && (
          <button className="btn sm danger" onClick={() => void remove()} data-write>
            Borrar conversaciones 🔒
          </button>
        )}
      </div>
      <div className="panel-b">
        {list.length === 0 ? (
          <p className="muted" style={{ margin: 0 }}>Sin conversaciones.</p>
        ) : (
          list.map((x) => (
            <p key={x.id} style={{ margin: 0 }}>
              <Link to={`/whatsapp/${x.id}`}>Ver conversación</Link> <span className="muted">· último mensaje {fmtDateTime(x.lastMessageAt)}</span>
              {x.status === 'humano' && <span className="pill p-info"> Persona</span>}
            </p>
          ))
        )}
      </div>
    </section>
  );
}
