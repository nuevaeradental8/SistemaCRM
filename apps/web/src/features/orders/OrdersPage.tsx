import { complianceLabel, formatARS, orderPaymentLabel } from '@ned/shared';
import { useCallback, useMemo, useState, type FormEvent } from 'react';
import { Link } from 'react-router';
import { useAuth } from '../../app/auth';
import { SectionHeader, useFab } from '../../app/Layout';
import { SECTIONS } from '../../app/nav';
import { errorText, Field, useToast } from '../../components/ui';
import { api, ApiError } from '../../lib/api';
import { fmtTime } from '../../lib/format';
import { itemsText, nowHM, runDay, runLabel, todayAR, useDrivers, useOrders, useOrdersRefresh, usePublicSettings, useRuns, type Draft, type Order, type Run } from './api';
import { OrderEditor } from './Editor';

const COLUMNS = [
  ['nuevo', 'Nuevos'],
  ['preparando', 'En preparación'],
  ['en_tanda', 'En tanda'],
  ['entregado', 'Entregados'],
] as const;
type Col = (typeof COLUMNS)[number][0];

const ICO_OUT = (
  <svg width="16" height="16" viewBox="0 0 16 16" aria-hidden="true" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round">
    <path d="M9.5 2.5h4v4M13.5 2.5 9 7M6.5 13.5h-4v-4M2.5 13.5 7 9" />
  </svg>
);
const ICO_IN = (
  <svg width="16" height="16" viewBox="0 0 16 16" aria-hidden="true" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round">
    <path d="M13.5 6.5h-4v-4M9.5 6.5l4.5-4.5M2.5 9.5h4v4M6.5 9.5 2 14" />
  </svg>
);

/** Abre el editor con un pedido existente, repetido o desde cero. */
export function useEditor() {
  const [draft, setDraft] = useState<Draft | null>(null);
  const toast = useToast();
  const repeat = async (id: string) => {
    try {
      const r = await api<{ customerId: string; repeatOfOrderId: string; repeatOfNumber: string; payment: Draft['payment']; deliveryNote: string; items: (NonNullable<Draft['items']>[number] & { listPriceCents: number })[]; missing: string[] }>(`/orders/${id}/repeat`, { method: 'POST' });
      if (r.missing.length) toast(`No se repiten (desactivados): ${r.missing.join(', ')}`, true);
      setDraft({ kind: 'pedido', customerId: r.customerId, repeatOf: { id: r.repeatOfOrderId, number: r.repeatOfNumber }, payment: r.payment, deliveryNote: r.deliveryNote, items: r.items.map((i) => ({ ...i, listPriceCentsAtEntry: i.listPriceCents })) });
    } catch (e) {
      toast(errorText(e), true);
    }
  };
  const edit = (o: Order) => setDraft({ kind: 'pedido', editId: o.id, editNumber: o.number, version: o.version, customerId: o.customerId, items: o.items, discountPct: o.discountPct, payment: o.payment, deliveryNote: o.deliveryNote });
  const element = draft && <OrderEditor draft={draft} onClose={() => setDraft(null)} />;
  return { open: setDraft, repeat, edit, element };
}

/** 7.3 y 7.4: tablero de pedidos con columnas agrandables, tandas de reparto y registro de entregas. */
export function OrdersPage() {
  const { can } = useAuth();
  const orders = useOrders();
  const editor = useEditor();
  const [focus, setFocus] = useState<Col | null>(null);
  const [mcol, setMcol] = useState<Col>('nuevo');
  const newOrder = useCallback(() => editor.open({ kind: 'pedido' }), [editor]);
  useFab(useMemo(() => (can('orders.create') ? { label: 'Cargar pedido', onClick: newOrder } : null), [can, newOrder]));
  const list = (orders.data ?? []).filter((o) => o.status !== 'anulado');
  const by = (c: Col) => list.filter((o) => o.status === c);
  const tabs = SECTIONS.find((s) => s.id === 'pedidos')!.tabs!.filter((t) => t.to === '/pedidos' || can('quotes.manage'));

  return (
    <>
      <SectionHeader
        title="Pedidos y tandas"
        tabs={tabs}
        actions={
          can('orders.create') && (
            <button className="btn pri desk" onClick={newOrder} data-write>
              Cargar pedido
            </button>
          )
        }
      />
      <div className="secttl">
        <h2>Tablero de pedidos</h2>
        {focus ? (
          <button className="btn sm desk" onClick={() => setFocus(null)}>
            {ICO_IN} Ver todas las columnas
          </button>
        ) : (
          <span className="sub desk">Tocá {ICO_OUT} en una columna para ver solo esa.</span>
        )}
      </div>
      <div className="colchips monly" role="tablist" aria-label="Columnas del tablero">
        {COLUMNS.map(([k, label]) => (
          <button key={k} role="tab" aria-selected={mcol === k} className={mcol === k ? 'on' : ''} onClick={() => setMcol(k)}>
            {label}
            <span>{by(k).length}</span>
          </button>
        ))}
      </div>
      <div className={`board${focus ? ' focus' : ''}`} data-mcol={mcol} style={focus ? { gridTemplateColumns: COLUMNS.map(([k]) => (k === focus ? 'minmax(0,1fr)' : '56px')).join(' ') } : undefined}>
        {COLUMNS.map(([k, label]) => {
          const os = by(k);
          if (focus && focus !== k) {
            return (
              <button key={k} className={`col mini st-${k}`} onClick={() => setFocus(k)} title={`Agrandar ${label}`}>
                <span className="mini-n">{os.length}</span>
                <span className="mini-t">{label}</span>
              </button>
            );
          }
          return (
            <section key={k} className={`col st-${k}${focus === k ? ' big' : ''}`} aria-label={label}>
              <div className="col-h">
                <h3>{label}</h3>
                <span className="cnt2">{os.length}</span>
                <button className="btn sm ico" onClick={() => setFocus(focus === k ? null : k)} aria-label={`${focus === k ? 'Achicar' : 'Agrandar'} ${label}`} title={focus === k ? 'Achicar' : 'Agrandar'}>
                  {focus === k ? ICO_IN : ICO_OUT}
                </button>
              </div>
              <div className="cards">
                {os.length === 0 && <div className="empty">Sin pedidos</div>}
                {os.map((o) => (
                  <OrderCard key={o.id} o={o} onEdit={() => editor.edit(o)} onRepeat={() => void editor.repeat(o.id)} />
                ))}
              </div>
            </section>
          );
        })}
      </div>
      <RunsSection />
      <DeliveryLog orders={list.filter((o) => o.status === 'entregado')} />
      {editor.element}
    </>
  );
}

const payPill = (o: Order) => `${orderPaymentLabel(o.payment.method)}${o.payment.method === 'circulo' && o.payment.installments ? ` · ${o.payment.installments} c.` : ''}`;

function OrderCard({ o, onEdit, onRepeat }: { o: Order; onEdit: () => void; onRepeat: () => void }) {
  const { can } = useAuth();
  const toast = useToast();
  const refresh = useOrdersRefresh();
  const runs = useRuns();
  const [ask, setAsk] = useState<{ kind: 'credit' | 'stock' | 'cancel'; text: string } | null>(null);
  const [reason, setReason] = useState('');
  const [busy, setBusy] = useState(false);

  const act = async (path: string, body: object, ok: string) => {
    setBusy(true);
    try {
      await api(`/orders/${o.id}/${path}`, { method: 'POST', body: { version: o.version, ...body } });
      setAsk(null);
      await refresh();
      toast(ok);
    } catch (e) {
      if (e instanceof ApiError && e.code === 'CREDIT_LIMIT_EXCEEDED') {
        const d = e.details as { balance: number; total: number; limit: number };
        setAsk({ kind: 'credit', text: `Supera el tope de cuenta corriente: con este pedido la cuenta quedaría en ${formatARS(d.balance + d.total)} y el tope es ${formatARS(d.limit)}. ¿Cómo seguimos?` });
      } else if (e instanceof ApiError && e.code === 'INSUFFICIENT_STOCK') setAsk({ kind: 'stock', text: `${e.message} Editá el pedido o cargá mercadería.` });
      else toast(errorText(e), true);
    } finally {
      setBusy(false);
    }
  };
  const confirm = (extra: object = {}) => act('confirm', extra, `${o.number} confirmado: pasa a preparación`);
  const dispatch = (runId?: string) => act('dispatch', runId ? { runId } : {}, `${o.number} asignado a una tanda`);
  const over = o.credit && o.credit.excess > 0;

  return (
    <article className={`card src-${o.source === 'whatsapp' ? 'wa' : 'man'}`} aria-label={`Pedido ${o.number}`}>
      <div className="top">
        <span className="mono" style={{ fontWeight: 600 }}>
          {o.number}
        </span>
        {o.source === 'whatsapp' && o.conversationId && can('whatsapp.reply') ? (
          <Link className="pill p-ok" to={`/whatsapp/${o.conversationId}`} title="Ver la conversación">
            WhatsApp
          </Link>
        ) : (
          <span className={`pill ${o.source === 'whatsapp' ? 'p-ok' : 'p-info'}`} title={o.source === 'whatsapp' && !o.conversationId ? 'Conversación eliminada por antigüedad' : undefined}>
            {o.source === 'whatsapp' ? 'WhatsApp' : 'Manual'}
          </span>
        )}
      </div>
      <div className="who">{o.customer?.name}</div>
      {(o.quoteId || o.repeatOfOrderId) && (
        <div>
          <span className="pill p-acc">{o.quoteId ? 'Desde presupuesto' : 'Repetido'}</span>
        </div>
      )}
      <div className="items">
        {itemsText(o.items)}
        {o.discountPct > 0 && ` · desc. ${o.discountPct}%`}
      </div>
      {o.deliveryNote && <div className="items">📝 {o.deliveryNote}</div>}
      {over && <div><span className="pill p-bad">Supera tope de cta. cte. por {formatARS(o.credit!.excess)}</span></div>}
      {o.creditOverride && o.status !== 'entregado' && <div><span className="pill p-warn">Supera tope · autorizado</span></div>}
      {o.status === 'en_tanda' && can('orders.dispatch') && (
        <select aria-label={`Tanda de ${o.number}`} value={o.run?.id ?? ''} onChange={(e) => void dispatch(e.target.value)} disabled={busy || !!o.run?.departedAt}>
          {(runs.data ?? []).filter((r) => !r.departedAt || r.id === o.run?.id).map((r) => (
            <option key={r.id} value={r.id}>
              {runLabel(r)}
            </option>
          ))}
        </select>
      )}
      {o.status === 'en_tanda' && o.run && !can('orders.dispatch') && <span className="pill p-acc">{runLabel(o.run)}</span>}
      {o.status === 'entregado' && o.delivery.deliveredAt && (
        <div className="row" style={{ gap: 4 }}>
          <span className="pill p-mute">Entregado {fmtTime(o.delivery.deliveredAt)}</span>
          <span className={`pill ${o.delivery.compliance === 'tarde' ? 'p-bad' : 'p-ok'}`}>{complianceLabel(o.delivery.compliance, o.delivery.lateMinutes)}</span>
        </div>
      )}
      {ask && (
        <div className="authbox" role="alert">
          {ask.kind === 'cancel' ? (
            <Field label="Motivo de la anulación">
              <input type="text" value={reason} onChange={(e) => setReason(e.target.value)} autoFocus />
            </Field>
          ) : (
            ask.text
          )}
          <div className="row" style={{ gap: 4, marginTop: 6 }}>
            {ask.kind === 'credit' && can('credit.override') && (
              <button className="btn sm pri" disabled={busy} onClick={() => void confirm({ override: true })} data-write>
                Confirmar igual a cuenta corriente
              </button>
            )}
            {ask.kind === 'credit' && can('orders.edit') && (
              <button className="btn sm" disabled={busy} onClick={() => void confirm({ switchToTransfer: true })} data-write>
                Confirmar cobrando por transferencia
              </button>
            )}
            {ask.kind === 'cancel' && (
              <button className="btn sm danger" disabled={busy || reason.trim().length < 3} onClick={() => void act('cancel', { reason }, `${o.number} anulado`)} data-write>
                Anular pedido
              </button>
            )}
            <button className="btn sm" onClick={() => setAsk(null)}>
              {ask.kind === 'stock' ? 'Cerrar' : ask.kind === 'credit' ? 'Dejarlo sin confirmar' : 'Cancelar'}
            </button>
          </div>
          {ask.kind === 'credit' && can('orders.edit') && <div className="sub2" style={{ marginTop: 6 }}>Cobrando por transferencia el pedido no suma a la cuenta corriente: se registra el cobro cuando llegue la transferencia.</div>}
        </div>
      )}
      <div className="row" style={{ gap: 4 }}>
        <span className="pill p-mute">{payPill(o)}</span>
      </div>
      <div className="bot">
        <b className="num">{formatARS(o.totals.totalCents)}</b>
        <span className="row" style={{ gap: 4 }}>
          {o.status === 'nuevo' && can('orders.edit') && (
            <>
              <button className="btn sm" onClick={() => setAsk({ kind: 'cancel', text: '' })} disabled={busy} data-write>
                Anular
              </button>
              <button className="btn sm" onClick={onEdit} disabled={busy} data-write>
                Editar
              </button>
            </>
          )}
          {(o.status === 'preparando' || o.status === 'en_tanda') && can('orders.confirm') && (
            <button className="btn sm" aria-label={`Volver ${o.number} a ${o.status === 'en_tanda' ? 'preparación' : 'nuevo'}`} onClick={() => void act('revert', {}, `${o.number} volvió a ${o.status === 'en_tanda' ? 'preparación' : 'nuevo'}`)} disabled={busy} data-write>
              ←
            </button>
          )}
          {o.status === 'nuevo' && can('orders.confirm') && (
            <button className="btn sm pri" onClick={() => void confirm()} disabled={busy} data-write>
              Confirmar →
            </button>
          )}
          {o.status === 'preparando' && can('orders.dispatch') && (
            <button className="btn sm pri" onClick={() => void dispatch()} disabled={busy} data-write>
              En tanda →
            </button>
          )}
          {o.remitoId && can('orders.dispatch') && (
            <Link className="btn sm" to={`/facturacion/remitos/${o.remitoId}`} aria-label={`Remito de ${o.number}`}>
              Remito
            </Link>
          )}
          {o.status === 'entregado' && can('orders.create') && (
            <button className="btn sm" onClick={onRepeat} title="Nuevo pedido igual, con precios vigentes" data-write>
              Repetir pedido
            </button>
          )}
        </span>
      </div>
    </article>
  );
}

// ---------- Tandas ----------

export function RunsSection({ title = 'Tandas de reparto' }: { title?: string }) {
  const { can } = useAuth();
  const runs = useRuns();
  // Las que ya salieron y no tienen pendientes quedan en el registro de entregas.
  const list = (runs.data ?? []).filter((r) => !(r.departedAt && r.pending === 0));
  return (
    <>
      <div className="head" id="tandas" style={{ margin: '24px 0 10px' }}>
        <div>
          <h2>{title}</h2>
        </div>
      </div>
      <div className="tandas">
        {list.map((r) => (
          <RunCard key={r.id} r={r} />
        ))}
        {list.length === 0 && runs.data && <p className="sub">No hay tandas próximas.</p>}
        {can('orders.dispatch') && <NewRunForm />}
      </div>
    </>
  );
}

export function RunCard({ r }: { r: Run }) {
  const { can } = useAuth();
  const toast = useToast();
  const refresh = useOrdersRefresh();
  const pending = r.orders.filter((o) => o.status === 'en_tanda');
  const pct = Math.min(100, ((r.pending + r.delivered) / r.capacity) * 100);
  const depart = async () => {
    try {
      await api(`/delivery-runs/${r.id}/depart`, { method: 'POST', body: { version: r.version } });
      await refresh();
      toast(`Tanda ${runLabel(r)} salió a las ${nowHM()}`);
    } catch (e) {
      toast(errorText(e), true);
    }
  };
  return (
    <section className="tanda" aria-label={`Tanda ${runLabel(r)}`}>
      <div className="row" style={{ justifyContent: 'space-between' }}>
        <b>{runDay(r.date)}</b>
        <span className="pill p-acc">
          {r.windowFrom}–{r.windowTo} hs
        </span>
      </div>
      <div className="sub">
        Repartidor: {r.driverName ?? '—'} · {r.pending} pendientes · {r.delivered} entregados · cupo {r.capacity}
        {r.codPendingCents > 0 && (
          <>
            <br />
            A cobrar contra reembolso: <b style={{ color: 'var(--ink)' }}>{formatARS(r.codPendingCents)}</b>
          </>
        )}
      </div>
      <div className="bar">
        <i style={{ width: `${pct}%` }} />
      </div>
      <div className="row">
        {r.departedAt ? (
          <span className="pill p-info">Salió a las {fmtTime(r.departedAt)}</span>
        ) : (
          can('orders.deliver') && (
            <button className="btn sm" onClick={() => void depart()} disabled={!r.pending} data-write>
              Registrar salida ({nowHM()})
            </button>
          )
        )}
      </div>
      <div className="stack" style={{ gap: 8 }}>
        {pending.map((o) => (
          <DeliveryRow key={o.id} o={o} />
        ))}
        {pending.length === 0 && <span className="sub">Sin pedidos pendientes</span>}
      </div>
    </section>
  );
}

function DeliveryRow({ o }: { o: Order }) {
  const { can } = useAuth();
  const toast = useToast();
  const refresh = useOrdersRefresh();
  const [time, setTime] = useState(nowHM());
  const [receivedBy, setReceivedBy] = useState('');
  const [method, setMethod] = useState<'efectivo' | 'transferencia'>('efectivo');
  const [busy, setBusy] = useState(false);
  const cod = o.payment.method === 'contra_reembolso';
  const address = o.customer?.deliveryAddress;
  const phone = o.customer?.phone?.replace(/\D/g, '');
  const deliver = async () => {
    setBusy(true);
    try {
      await api(`/orders/${o.id}/deliver`, { method: 'POST', body: { version: o.version, time, receivedBy: receivedBy.trim() || undefined, ...(cod && { collectedWith: method }) } });
      await refresh();
      toast(`${o.number} entregado a las ${time}${cod ? ` · cobrado ${formatARS(o.totals.totalCents)} en ${method}` : ''}`);
    } catch (e) {
      toast(errorText(e), true);
    } finally {
      setBusy(false);
    }
  };
  return (
    <div className="drow" aria-label={`Entrega de ${o.number}`}>
      <div style={{ fontSize: 13 }}>
        <b className="mono">{o.number}</b> · {o.customer?.name}
      </div>
      {o.deliveryNote && <div className="sub2">📝 {o.deliveryNote}</div>}
      {(address || phone) && (
        <div className="row" style={{ gap: 6, fontSize: 12.5 }}>
          {address && (
            <a className="btn sm" href={`https://www.google.com/maps/search/?api=1&query=${encodeURIComponent(`${address}, Mar del Plata`)}`} target="_blank" rel="noopener noreferrer">
              Mapa: {address}
            </a>
          )}
          {phone && (
            <a className="btn sm" href={`https://wa.me/${phone}`} target="_blank" rel="noopener noreferrer">
              WhatsApp {o.customer?.phone}
            </a>
          )}
        </div>
      )}
      {cod ? (
        <div className="row" style={{ gap: 6 }}>
          <span className="pill p-warn">Cobrar {formatARS(o.totals.totalCents)}</span>
          <select aria-label={`Medio de cobro de ${o.number}`} value={method} onChange={(e) => setMethod(e.target.value as 'efectivo')} style={{ width: 'auto' }}>
            <option value="efectivo">Efectivo</option>
            <option value="transferencia">Transferencia</option>
          </select>
        </div>
      ) : (
        <div>
          <span className="pill p-mute">{payPill(o)}</span>
        </div>
      )}
      {can('orders.deliver') && (
        <div className="row" style={{ gap: 6 }}>
          <input type="time" aria-label={`Hora de entrega de ${o.number}`} value={time} onChange={(e) => setTime(e.target.value)} style={{ width: 110 }} />
          <input type="text" placeholder="Recibió" aria-label={`Quién recibió ${o.number}`} value={receivedBy} onChange={(e) => setReceivedBy(e.target.value)} style={{ flex: 1, minWidth: 90 }} />
          <button className="btn sm pri" onClick={() => void deliver()} disabled={busy || !time} data-write>
            Entregado
          </button>
        </div>
      )}
    </div>
  );
}

function NewRunForm() {
  const toast = useToast();
  const refresh = useOrdersRefresh();
  const settings = usePublicSettings().data;
  const drivers = useDrivers().data ?? [];
  const slots = settings?.delivery.slots ?? [];
  const [date, setDate] = useState(todayAR());
  const [slot, setSlot] = useState(0);
  const [custom, setCustom] = useState({ from: '09:00', to: '12:00' });
  const [driver, setDriver] = useState<string | null>(null);
  const [capacity, setCapacity] = useState<number | null>(null);
  const [busy, setBusy] = useState(false);
  const win = slots[slot] ?? custom;
  const submit = async (e: FormEvent) => {
    e.preventDefault();
    setBusy(true);
    try {
      await api('/delivery-runs', { method: 'POST', body: { date, windowFrom: win.from, windowTo: win.to, driverUserId: (driver ?? settings?.delivery.defaultDriverUserId) || null, capacity: capacity ?? settings?.delivery.defaultCapacity ?? 10 } });
      await refresh();
      toast(`Tanda agregada: ${runDay(date)} · ${win.from}–${win.to}`);
    } catch (err) {
      toast(errorText(err), true);
    } finally {
      setBusy(false);
    }
  };
  return (
    <form className="tanda" style={{ borderStyle: 'dashed' }} onSubmit={submit} aria-label="Nueva tanda">
      <b>Nueva tanda</b>
      <Field label="Día">
        <input type="date" value={date} min={todayAR()} onChange={(e) => setDate(e.target.value)} required />
      </Field>
      <Field label="Franja">
        <select value={slot} onChange={(e) => setSlot(Number(e.target.value))}>
          {slots.map((s, i) => (
            <option key={i} value={i}>
              {s.label} · {s.from}–{s.to}
            </option>
          ))}
          <option value={slots.length}>Otra franja</option>
        </select>
      </Field>
      {slot === slots.length && (
        <div className="row" style={{ gap: 8 }}>
          <Field label="Desde" className="grow">
            <input type="time" value={custom.from} onChange={(e) => setCustom({ ...custom, from: e.target.value })} required />
          </Field>
          <Field label="Hasta" className="grow">
            <input type="time" value={custom.to} onChange={(e) => setCustom({ ...custom, to: e.target.value })} required />
          </Field>
        </div>
      )}
      <div className="row" style={{ gap: 8 }}>
        <Field label="Repartidor" className="grow">
          <select value={driver ?? settings?.delivery.defaultDriverUserId ?? ''} onChange={(e) => setDriver(e.target.value)}>
            <option value="">Sin asignar</option>
            {drivers.map((d) => (
              <option key={d.id} value={d.id}>
                {d.name}
              </option>
            ))}
          </select>
        </Field>
        <Field label="Cupo">
          <input type="text" inputMode="numeric" value={capacity ?? settings?.delivery.defaultCapacity ?? 10} onChange={(e) => setCapacity(Number(e.target.value.replace(/\D/g, '')) || 1)} style={{ width: 80 }} />
        </Field>
      </div>
      <button className="btn" disabled={busy} data-write>
        Agregar tanda
      </button>
    </form>
  );
}

function DeliveryLog({ orders }: { orders: Order[] }) {
  const ok = orders.filter((o) => o.delivery.compliance !== 'tarde').length;
  return (
    <section className="panel" style={{ marginTop: 16 }}>
      <div className="panel-h">
        <h2>Registro de entregas</h2>
        <span className="mono muted">
          {orders.length} entregas · {orders.length ? Math.round((ok / orders.length) * 100) : 0}% dentro de la franja
        </span>
      </div>
      {orders.length === 0 ? (
        <p className="sub" style={{ padding: 16 }}>
          Todavía no hay entregas en los últimos 7 días.
        </p>
      ) : (
        <div className="tablewrap">
          <table className="rt">
            <thead>
              <tr>
                <th>Pedido</th>
                <th>Cliente</th>
                <th>Día</th>
                <th>Franja</th>
                <th className="r">Salida</th>
                <th className="r">Entrega</th>
                <th>Recibió</th>
                <th>Cumplimiento</th>
                <th>Pago</th>
              </tr>
            </thead>
            <tbody>
              {orders.map((o) => (
                <tr key={o.id}>
                  <td data-label="Pedido" className="mono">
                    {o.number}
                  </td>
                  <td data-label="Cliente">{o.customer?.name}</td>
                  <td data-label="Día">{o.run ? runDay(o.run.date) : '—'}</td>
                  <td data-label="Franja" className="num">
                    {o.delivery.windowFrom}–{o.delivery.windowTo}
                  </td>
                  <td data-label="Salida" className="r num">
                    {o.delivery.departedAt ? fmtTime(o.delivery.departedAt) : '—'}
                  </td>
                  <td data-label="Entrega" className="r num">
                    <b>{o.delivery.deliveredAt ? fmtTime(o.delivery.deliveredAt) : '—'}</b>
                  </td>
                  <td data-label="Recibió">{o.delivery.receivedBy || '—'}</td>
                  <td data-label="Cumplimiento">
                    <span className={`pill ${o.delivery.compliance === 'tarde' ? 'p-bad' : 'p-ok'}`}>{complianceLabel(o.delivery.compliance, o.delivery.lateMinutes)}</span>
                  </td>
                  <td data-label="Pago">
                    <span className="pill p-mute">{payPill(o)}</span>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </section>
  );
}

/** "Mi tanda" (12.4.1): el repartidor ve sus tandas, marca la salida, la entrega y el cobro contra reembolso. */
export function MyRunPage() {
  const runs = useRuns();
  const today = todayAR();
  const list = (runs.data ?? []).filter((r) => r.pending > 0 || r.date >= today);
  return (
    <>
      <SectionHeader title="Mi tanda" />
      <div className="tandas">
        {list.map((r) => (
          <RunCard key={r.id} r={r} />
        ))}
      </div>
      {runs.data && list.length === 0 && <p className="sub">No tenés tandas asignadas.</p>}
    </>
  );
}

