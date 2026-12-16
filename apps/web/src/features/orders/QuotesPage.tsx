import { formatARS, formatCuit, quoteStatusLabel } from '@ned/shared';
import { useCallback, useMemo, useState } from 'react';
import { Link, useNavigate, useParams } from 'react-router';
import { useAuth } from '../../app/auth';
import { SectionHeader, useFab } from '../../app/Layout';
import { SECTIONS } from '../../app/nav';
import { Empty, errorText, useToast } from '../../components/ui';
import { api, downloadPdf } from '../../lib/api';
import { fmtDateTime, sendLabel } from '../../lib/format';
import { fmtDay, STATUS_PILL, useOrdersRefresh, useQuotes, type Draft, type Quote } from './api';
import { OrderEditor } from './Editor';

const FILTERS: [string | undefined, string][] = [
  [undefined, 'Todos'],
  ['abiertos', 'Abiertos'],
  ['aceptado', 'Aceptados'],
  ['vencido', 'Vencidos'],
  ['convertido', 'Convertidos'],
];
const EVENT_LABELS: Record<string, string> = {
  created: 'Creado',
  edited: 'Editado',
  sent: 'Enviado',
  accepted: 'Aceptado',
  rejected: 'Rechazado',
  expired: 'Venció',
  prices_refreshed: 'Precios actualizados y renovado',
  duplicated: 'Duplicado',
  converted: 'Convertido en pedido',
};

/** 7.2 Presupuestos. En celular, lista y detalle son pantallas separadas. */
export function QuotesPage() {
  const { id } = useParams();
  const navigate = useNavigate();
  const [filter, setFilter] = useState<string | undefined>(undefined);
  const [draft, setDraft] = useState<Draft | null>(null);
  const q = useQuotes(filter ? { status: filter } : {});
  const newQuote = useCallback(() => setDraft({ kind: 'presupuesto' }), []);
  useFab(useMemo(() => (!id ? { label: 'Nuevo presupuesto', onClick: newQuote } : null), [id, newQuote]));
  const list = q.data?.items ?? [];
  const selectedId = id ?? list[0]?.id;
  const s = q.data?.summary;
  const tabs = SECTIONS.find((x) => x.id === 'pedidos')!.tabs!;

  return (
    <>
      <SectionHeader
        title="Presupuestos"
        tabs={tabs}
        actions={
          <button className="btn pri desk" onClick={newQuote} data-write>
            Nuevo presupuesto
          </button>
        }
      />
      <div className={`cli${id ? ' has-sel' : ''}`}>
        <div className="strip cli-list">
          <div className="stat">
            <div className="l">Abiertos</div>
            <div className="v num">{s?.open ?? '—'}</div>
          </div>
          <div className="stat">
            <div className="l">Aceptados sin pedido</div>
            <div className="v num" style={{ color: s?.acceptedWithoutOrder ? 'var(--warn)' : undefined }}>
              {s?.acceptedWithoutOrder ?? '—'}
            </div>
          </div>
          <div className="stat">
            <div className="l">Monto abierto c/IVA</div>
            <div className="v num">{s ? formatARS(s.openTotalCents) : '—'}</div>
          </div>
          <div className="stat">
            <div className="l">Conversión</div>
            <div className="v num">{s ? `${s.conversionPct}%` : '—'}</div>
          </div>
        </div>
        <div className="grid2 side">
          <section className="panel cli-list">
            <div className="panel-h">
              <div className="seg compact" role="group" aria-label="Filtrar presupuestos" style={{ width: '100%' }}>
                {FILTERS.map(([k, l]) => (
                  <button key={l} type="button" aria-pressed={filter === k} onClick={() => setFilter(k)}>
                    {l}
                  </button>
                ))}
              </div>
            </div>
            <div className="list-pick" style={{ maxHeight: 640 }}>
              {list.map((x) => (
                <button key={x.id} aria-pressed={x.id === selectedId} onClick={() => navigate(`/pedidos/presupuestos/${x.id}`)}>
                  <span style={{ minWidth: 0 }}>
                    <b className="mono">{x.number}</b>
                    <div className="sub2">{x.customer?.name}</div>
                  </span>
                  <span style={{ textAlign: 'right', flex: 'none' }}>
                    <span className="num" style={{ fontWeight: 600 }}>
                      {formatARS(x.totals.totalCents)}
                    </span>
                    <br />
                    {x.stale && <span className="pill p-warn">Precios viejos</span>} <span className={`pill ${STATUS_PILL[x.status]}`}>{quoteStatusLabel(x.status)}</span>
                  </span>
                </button>
              ))}
              {q.data && list.length === 0 && <Empty title="No hay presupuestos en este filtro" />}
            </div>
          </section>
          <div className="cli-detail">{selectedId ? <QuoteDetail id={selectedId} quotes={list} onEdit={setDraft} /> : q.data && <Empty title="Creá el primer presupuesto" />}</div>
        </div>
      </div>
      {draft && <OrderEditor draft={draft} onClose={() => setDraft(null)} onSaved={(r) => (draft.kind === 'presupuesto' ? navigate(`/pedidos/presupuestos/${r.id}`) : navigate('/pedidos'))} />}
    </>
  );
}

function QuoteDetail({ id, quotes, onEdit }: { id: string; quotes: Quote[]; onEdit: (d: Draft) => void }) {
  const { can } = useAuth();
  const toast = useToast();
  const navigate = useNavigate();
  const refresh = useOrdersRefresh();
  const [busy, setBusy] = useState(false);
  const fetched = useQuotes({}, !quotes.some((x) => x.id === id)).data?.items;
  const q = quotes.find((x) => x.id === id) ?? fetched?.find((x) => x.id === id);
  if (!q) return null;

  const act = async (path: string, body: object, ok: string, go?: (r: Quote) => void) => {
    setBusy(true);
    try {
      const r = await api<Quote>(`/quotes/${q.id}/${path}`, { method: 'POST', body });
      await refresh();
      toast(ok);
      go?.(r);
    } catch (e) {
      toast(errorText(e), true);
    } finally {
      setBusy(false);
    }
  };
  const v = { version: q.version };
  const prospect = q.contact && !q.customerId ? q.customer?.name : undefined;
  const edit = () => onEdit({ kind: 'presupuesto', editId: q.id, editNumber: q.number, version: q.version, customerId: q.customerId ?? undefined, prospect, items: q.items, discountPct: q.discountPct, notes: q.notes });
  const toOrder = () => onEdit({ kind: 'pedido', customerId: q.customerId ?? undefined, items: q.items, discountPct: q.discountPct, fromQuote: { id: q.id, number: q.number, version: q.version, prospect } });
  const refreshPrices = () => void act('refresh-prices', v, `${q.number} actualizado a precios de hoy`);
  const duplicate = () => void act('duplicate', {}, 'Copia creada con precios de hoy', (r) => navigate(`/pedidos/presupuestos/${r.id}`));
  const canOrder = can('orders.create');
  const B = ({ onClick, children, pri }: { onClick: () => void; children: string; pri?: boolean }) => (
    <button className={`btn sm${pri ? ' pri' : ''}`} onClick={onClick} disabled={busy} data-write>
      {children}
    </button>
  );

  return (
    <div className="stack">
      <Link to="/pedidos/presupuestos" className="monly btn sm" style={{ alignSelf: 'flex-start' }}>
        ‹ Presupuestos
      </Link>
      <section className="panel" aria-label={`Presupuesto ${q.number}`}>
        <div className="panel-h" style={{ flexWrap: 'wrap', gap: 10 }}>
          <div className="row">
            <b className="mono">{q.number}</b>
            <span className={`pill ${STATUS_PILL[q.status]}`}>{quoteStatusLabel(q.status)}</span>
            <span className="sub">
              Emitido {fmtDay(q.issuedAt)} · vence {fmtDay(q.validUntil)}
            </span>
          </div>
          <div className="row">
            <button className="btn sm" onClick={() => downloadPdf(`/quotes/${q.id}/pdf`).catch((e) => toast(errorText(e), true))}>
              PDF
            </button>
            {q.status === 'borrador' && (
              <>
                <B onClick={() => void act('send', { ...v, channel: 'whatsapp' }, `${q.number} en cola para enviar por WhatsApp con el PDF`)}>Enviar por WhatsApp</B>
                <B onClick={() => void act('send', { ...v, channel: 'email' }, `${q.number} enviado por email con el PDF`)}>Enviar por email</B>
              </>
            )}
            {q.status === 'enviado' && (
              <>
                <B onClick={() => void act('reject', v, `${q.number} marcado como rechazado`)}>Rechazado</B>
                <B onClick={() => void act('accept', v, `${q.number} aceptado`)}>Aceptado</B>
              </>
            )}
            {['borrador', 'enviado', 'aceptado'].includes(q.status) && canOrder && (
              <B pri onClick={toOrder}>
                Crear pedido
              </B>
            )}
            {q.status === 'vencido' && (
              <B pri onClick={refreshPrices}>
                Actualizar precios y renovar
              </B>
            )}
            {(q.status === 'rechazado' || q.status === 'convertido') && <B onClick={duplicate}>{q.status === 'convertido' ? 'Duplicar con precios de hoy' : 'Duplicar'}</B>}
            {q.status === 'convertido' && q.orderNumber && (
              <Link className="btn sm" to="/pedidos">
                Ver pedido {q.orderNumber}
              </Link>
            )}
            {q.status !== 'convertido' && <B onClick={edit}>Editar</B>}
          </div>
        </div>
        {q.stale && q.status !== 'vencido' && (
          <div className="panel-b" style={{ paddingBottom: 0 }}>
            <div className="alert p-warn row" style={{ justifyContent: 'space-between' }}>
              <span>
                <b>Los precios cambiaron desde el {fmtDay(q.priceListDate)}.</b> Con la lista de hoy el total sería {formatARS(q.stale.currentTotalCents)} ({q.stale.diffPct >= 0 ? '+' : ''}
                {q.stale.diffPct.toLocaleString('es-AR')}%).
              </span>
              {q.status !== 'convertido' && (
                <button className="btn sm pri" onClick={refreshPrices} disabled={busy} data-write>
                  Actualizar a precios actuales
                </button>
              )}
            </div>
          </div>
        )}
        {q.stale && q.status === 'vencido' && (
          <div className="panel-b" style={{ paddingBottom: 0 }}>
            <div className="alert p-warn">
              Venció con precios del {fmtDay(q.priceListDate)}. Con la lista de hoy el total sería <b>{formatARS(q.stale.currentTotalCents)}</b> ({q.stale.diffPct >= 0 ? '+' : ''}
              {q.stale.diffPct.toLocaleString('es-AR')}%).
            </div>
          </div>
        )}
        <div className="panel-b stack" style={{ gap: 12 }}>
          <div>
            <b>{q.customer?.name}</b>
            <div className="sub2">
              {q.customer?.cuit ? `CUIT ${formatCuit(q.customer.cuit)} · ` : ''}
              {q.customer?.ivaCondition}
              {q.customer?.circulo.member && ` · Socio Círculo ${q.customer.circulo.license}`}
            </div>
            {q.contact && !q.customerId && (
              <div className="banner info" style={{ marginTop: 8 }}>
                Lo pidió por WhatsApp el número +{q.contact.phone}, que no es de ningún cliente. Para pasarlo a pedido, elegí el cliente al convertirlo (si no existe, cargalo primero en Clientes).
                {q.contact.conversationId && (
                  <>
                    {' '}
                    <Link to={`/whatsapp/${q.contact.conversationId}`}>Ver la conversación</Link>
                  </>
                )}
              </div>
            )}
          </div>
          <div className="tablewrap">
            <table className="rt">
              <thead>
                <tr>
                  <th>Cód.</th>
                  <th>Descripción</th>
                  <th className="r">Cant.</th>
                  <th className="r">P. unit.</th>
                  <th className="r">Desc.</th>
                  <th className="r">Importe</th>
                </tr>
              </thead>
              <tbody>
                {q.items.map((i) => (
                  <tr key={i.variantId}>
                    <td data-label="Cód." className="mono">
                      {i.sku}
                    </td>
                    <td data-label="Descripción">
                      {i.name} — {i.variantName}
                    </td>
                    <td data-label="Cant." className="r num">
                      {i.qty}
                    </td>
                    <td data-label="P. unit." className="r num">
                      {formatARS(i.unitPriceCents)}
                    </td>
                    <td data-label="Desc." className={`r num${i.discountPct ? '' : ' empty'}`}>
                      {i.discountPct ? `${i.discountPct}%` : ''}
                    </td>
                    <td data-label="Importe" className="r num">
                      {formatARS(i.lineNetCents)}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          <div className="totals num">
            {q.discountPct > 0 && (
              <div>
                <span>Descuento general</span>
                <span>{q.discountPct}%</span>
              </div>
            )}
            <div>
              <span>Neto</span>
              <span>{formatARS(q.totals.netCents)}</span>
            </div>
            <div>
              <span>IVA</span>
              <span>{formatARS(q.totals.vatCents)}</span>
            </div>
            <div className="big">
              <span>Total</span>
              <span>{formatARS(q.totals.totalCents)}</span>
            </div>
          </div>
          {q.notes && <p className="sub">{q.notes}</p>}
          {q.sends.length > 0 && <p className="sub">Envíos: {q.sends.map((x) => `${sendLabel(x)} · ${fmtDay(x.at)}`).join(' — ')}</p>}
        </div>
      </section>
      <section className="panel">
        <div className="panel-h">
          <h2>Historial</h2>
        </div>
        <ul className="panel-b stack" style={{ gap: 6, margin: 0, listStyle: 'none' }}>
          {q.events
            .slice()
            .reverse()
            .map((e, i) => (
              <li key={i} className="row" style={{ justifyContent: 'space-between', fontSize: 13 }}>
                <span>
                  {EVENT_LABELS[e.type] ?? e.type}
                  {e.type === 'prices_refreshed' && e.data && ` · ${formatARS(Number(e.data.beforeCents))} → ${formatARS(Number(e.data.afterCents))}`}
                  {e.type === 'sent' && e.data && ` · ${e.data.channel === 'email' ? 'email' : 'WhatsApp'}`}
                </span>
                <span className="muted num">{fmtDateTime(e.at)}</span>
              </li>
            ))}
        </ul>
      </section>
    </div>
  );
}
