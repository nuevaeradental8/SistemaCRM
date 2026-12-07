import { formatARS } from '@ned/shared';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { Link } from 'react-router';
import { useAuth } from '../app/auth';
import { SectionHeader } from '../app/Layout';
import { can, SECTIONS } from '../app/nav';
import { errorText, useToast } from '../components/ui';
import { api } from '../lib/api';

const QUICK = [
  { to: '/pedidos', label: 'Cargar pedido', sub: 'Manual o desde presupuesto', section: 'pedidos' },
  { to: '/mostrador', label: 'Venta en mostrador', sub: 'Con lector de códigos', section: 'mostrador' },
  { to: '/facturacion/cobranzas', label: 'Registrar pago', sub: 'Transferencia, efectivo, cheque', section: 'facturacion' },
  { to: '/inventario/reposicion', label: 'Cargar mercadería', sub: 'Desde foto o PDF del remito', section: 'inventario' },
  { to: '/pedidos/presupuestos', label: 'Nuevo presupuesto', sub: 'Se envía con membrete', section: 'pedidos' },
];

interface Dashboard {
  indicators: { toConfirm: number | null; toDeliver: number | null; receivableCents: number | null; belowMin: number | null };
  attention: { key: string; severity: 'bad' | 'warn' | 'info'; text: string; link: string; section: string; notificationId?: string }[];
  runs: { id: string; date: string; windowFrom: string; windowTo: string; driver: string | null; orders: number; capacity: number }[];
  cash: { totalCents: number; localCents: number; ordersCents: number } | null;
}

const dayLabel = (d: string) => new Date(`${d}T12:00:00-03:00`).toLocaleDateString('es-AR', { weekday: 'short', day: 'numeric', month: 'numeric' });

/** 7.10 Inicio: accesos rápidos, indicadores, "Para atender" (ordenado por gravedad), próximas tandas y caja de hoy. */
export function HomePage() {
  const { me } = useAuth();
  const toast = useToast();
  const qc = useQueryClient();
  const perms = me?.effectivePermissions ?? [];
  const quick = QUICK.filter((q) => can(perms, SECTIONS.find((s) => s.id === q.section)!.anyOf));
  const d = useQuery({ queryKey: ['dashboard'], queryFn: () => api<Dashboard>('/dashboard') }).data;
  const i = d?.indicators;
  const dismiss = async (id: string) => {
    try {
      await api(`/notifications/${id}/dismiss`, { method: 'POST' });
      await qc.invalidateQueries({ queryKey: ['dashboard'] });
    } catch (e) {
      toast(errorText(e), true);
    }
  };
  const stats = [
    i?.toConfirm !== null && { label: 'Pedidos por confirmar', value: i?.toConfirm, to: '/pedidos', warn: !!i?.toConfirm },
    i?.toDeliver !== null && { label: 'Para entregar', value: i?.toDeliver, to: '/pedidos' },
    i?.receivableCents !== null && { label: 'A cobrar', value: i ? formatARS(i.receivableCents ?? 0) : undefined, to: '/facturacion/cobranzas' },
    i?.belowMin !== null && { label: 'Bajo mínimo', value: i?.belowMin, to: '/inventario/reposicion', warn: !!i?.belowMin },
  ].filter(Boolean) as { label: string; value: string | number | undefined; to: string; warn?: boolean }[];

  return (
    <>
      <SectionHeader title="Inicio" />
      {quick.length > 0 && (
        <div className="quick">
          {quick.map((q) => (
            <Link key={q.label} to={q.to}>
              <b>{q.label}</b>
              <small>{q.sub}</small>
            </Link>
          ))}
        </div>
      )}
      {stats.length > 0 && (
        <div className="strip">
          {stats.map((s) => (
            <Link key={s.label} to={s.to} className="stat link">
              <div className="l">{s.label}</div>
              <div className={`v num${s.warn ? ' warn' : ''}`}>{s.value ?? '—'}</div>
            </Link>
          ))}
        </div>
      )}
      <div className="grid2">
        <section className="panel" aria-labelledby="para-atender">
          <div className="panel-h">
            <h2 id="para-atender">Para atender</h2>
            <span className="mono muted">{d?.attention.length ?? ''}</span>
          </div>
          <div className="todo">
            {d && d.attention.length === 0 && <p className="muted" style={{ margin: 0, padding: 16 }}>Nada pendiente. Todo al día.</p>}
            {d?.attention.map((a) => (
              <div key={a.key} className="todo-i">
                <span className={`sev ${a.severity}`} aria-label={a.severity === 'bad' ? 'Urgente' : a.severity === 'warn' ? 'Importante' : 'Para revisar'} />
                <Link to={a.link}>{a.text}</Link>
                <span className="go">
                  {a.notificationId ? (
                    <button className="btn sm" onClick={() => void dismiss(a.notificationId!)} aria-label={`Descartar aviso: ${a.text}`}>
                      Listo
                    </button>
                  ) : (
                    <>{a.section} ›</>
                  )}
                </span>
              </div>
            ))}
          </div>
        </section>
        <div className="stack">
          {d && (d.runs.length > 0 || i?.toDeliver !== null) && (
            <section className="panel">
              <div className="panel-h">
                <h2>Próximas tandas</h2>
                <Link className="btn sm" to="/pedidos">
                  Ver tablero
                </Link>
              </div>
              <div className="panel-b stack" style={{ gap: 8 }}>
                {d.runs.length === 0 && <span className="muted">Sin tandas programadas.</span>}
                {d.runs.map((r) => (
                  <div key={r.id} className="row" style={{ justifyContent: 'space-between' }}>
                    <span>
                      <b>{dayLabel(r.date)}</b> · {r.windowFrom}–{r.windowTo} hs
                      <br />
                      <span className="sub2">{r.driver ?? 'Sin repartidor'}</span>
                    </span>
                    <span className={`pill ${r.orders ? 'p-acc' : 'p-mute'}`}>
                      {r.orders}/{r.capacity} pedidos
                    </span>
                  </div>
                ))}
              </div>
            </section>
          )}
          {d?.cash && (
            <section className="panel">
              <div className="panel-h">
                <h2>Caja de hoy</h2>
                <Link className="btn sm" to="/mostrador">
                  Ver caja
                </Link>
              </div>
              <div className="panel-b">
                <div className="num" style={{ fontFamily: 'var(--f-display)', fontSize: 26, fontWeight: 700 }}>
                  {formatARS(d.cash.totalCents)}
                </div>
                <div className="sub2">
                  Local {formatARS(d.cash.localCents)} · Pedidos {formatARS(d.cash.ordersCents)}
                </div>
              </div>
            </section>
          )}
        </div>
      </div>
    </>
  );
}
