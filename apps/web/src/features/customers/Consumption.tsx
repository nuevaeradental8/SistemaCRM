import { formatARS } from '@ned/shared';
import { useQuery } from '@tanstack/react-query';
import { useState } from 'react';
import { useAuth } from '../../app/auth';
import { api } from '../../lib/api';
import { fmtDateTime } from '../../lib/format';
import { useEditor } from '../orders/OrdersPage';

interface Consumption {
  months: number;
  totalCents: number;
  previousTotalCents: number;
  changePct: number | null;
  monthlyAvgCents: number;
  purchases: number;
  avgTicketCents: number;
  lastPurchaseAt: string | null;
  byMonth: { month: string; totalCents: number }[];
  topProducts: { productId: string; sku: string; name: string; variantName: string; units: number; totalCents: number; lastAt: string }[];
  list: { id: string; number: string; at: string; channel: 'whatsapp' | 'manual' | 'local'; items: string; totalCents: number; returnedCents: number; repeatable: boolean }[];
}

const CHANNEL: Record<string, [string, string]> = { whatsapp: ['p-ok', 'WhatsApp'], manual: ['p-info', 'Manual'], local: ['p-acc', 'Local'] };
const day = (d: string) => fmtDateTime(d).split(' ')[0]!.replace(',', '');
const monthLabel = (m: string) => new Date(`${m}-15T12:00:00-03:00`).toLocaleDateString('es-AR', { month: 'short' }).replace('.', '');
/** Montos cortos para el eje del gráfico. */
const short = (c: number) => (c >= 100_000_000 ? `$${Math.round(c / 100_000_000)}M` : c >= 100_000 ? `$${Math.round(c / 100_000)}k` : formatARS(c));

/** 7.8 Historial de consumo: período de 3, 6 o 12 meses, comparación, barras por mes, productos y compras con "Repetir". */
export function ConsumptionPanel({ customerId }: { customerId: string }) {
  const { can } = useAuth();
  const editor = useEditor();
  const [months, setMonths] = useState(3);
  const h = useQuery({ queryKey: ['consumption', customerId, months], queryFn: () => api<Consumption>(`/customers/${customerId}/consumption?months=${months}`) }).data;
  const max = Math.max(1, ...(h?.byMonth.map((m) => m.totalCents) ?? [1]));
  return (
    <section className="panel" aria-labelledby="consumo">
      <div className="panel-h" style={{ flexWrap: 'wrap', gap: 8 }}>
        <div>
          <h2 id="consumo">Historial de consumo</h2>
          <span className="sub2">Pedidos por WhatsApp, manuales y el local, con lo devuelto descontado</span>
        </div>
        <div className="seg" role="group" aria-label="Período">
          {[3, 6, 12].map((m) => (
            <button key={m} type="button" aria-pressed={months === m} onClick={() => setMonths(m)}>
              {m} meses
            </button>
          ))}
        </div>
      </div>
      {h && (
        <div className="panel-b stack" style={{ gap: 14 }}>
          <div className="strip" style={{ margin: 0 }}>
            <div className="stat">
              <div className="l">Total comprado</div>
              <div className="v num">{formatARS(h.totalCents)}</div>
              <div className="sub2" style={{ color: h.changePct === null ? undefined : h.changePct >= 0 ? 'var(--wa)' : 'var(--bad)' }}>
                {h.changePct === null ? 'Sin compras en el período anterior' : `${h.changePct >= 0 ? '+' : ''}${h.changePct}% vs. período anterior`}
              </div>
            </div>
            <div className="stat">
              <div className="l">Promedio mensual</div>
              <div className="v num">{formatARS(h.monthlyAvgCents)}</div>
            </div>
            <div className="stat">
              <div className="l">Compras · ticket promedio</div>
              <div className="v num">{h.purchases}</div>
              <div className="sub2">{formatARS(h.avgTicketCents)}</div>
            </div>
            <div className="stat">
              <div className="l">Última compra</div>
              <div className="v num" style={{ fontSize: 18 }}>
                {h.lastPurchaseAt ? day(h.lastPurchaseAt) : '—'}
              </div>
            </div>
          </div>

          <svg viewBox={`0 0 ${h.byMonth.length * 60} 150`} role="img" aria-label="Compras por mes" style={{ width: '100%', maxHeight: 180 }}>
            {h.byMonth.map((m, i) => {
              const hgt = Math.round((m.totalCents / max) * 100);
              return (
                <g key={m.month}>
                  <title>{`${monthLabel(m.month)}: ${formatARS(m.totalCents)}`}</title>
                  <rect x={i * 60 + 12} y={120 - hgt} width={36} height={Math.max(hgt, 1)} rx={4} fill="var(--accent)" opacity={m.totalCents ? 1 : 0.25} />
                  <text x={i * 60 + 30} y={140} textAnchor="middle" fontSize={11} fill="var(--muted)">
                    {monthLabel(m.month)}
                  </text>
                  {m.totalCents > 0 && (
                    <text x={i * 60 + 30} y={114 - hgt} textAnchor="middle" fontSize={10} fill="var(--ink)">
                      {short(m.totalCents)}
                    </text>
                  )}
                </g>
              );
            })}
          </svg>

          {h.topProducts.length > 0 && (
            <div>
              <b>Productos que más compra</b>
              <div className="tablewrap" style={{ marginTop: 6 }}>
                <table className="rt">
                  <thead>
                    <tr>
                      <th>Producto</th>
                      <th className="r">Unidades</th>
                      <th className="r">Monto</th>
                      <th>Última vez</th>
                    </tr>
                  </thead>
                  <tbody>
                    {h.topProducts.map((p) => (
                      <tr key={`${p.productId}-${p.variantName}`}>
                        <td data-label="Producto">
                          {p.name} <span className="mono muted">{p.variantName}</span>
                        </td>
                        <td data-label="Unidades" className="r num">
                          {p.units}
                        </td>
                        <td data-label="Monto" className="r num">
                          {formatARS(p.totalCents)}
                        </td>
                        <td data-label="Última vez">{day(p.lastAt)}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </div>
          )}

          <div>
            <b>Compras</b>
            {h.list.length === 0 ? (
              <p className="muted">Sin compras en el período.</p>
            ) : (
              <div className="tablewrap" style={{ marginTop: 6 }}>
                <table className="rt">
                  <thead>
                    <tr>
                      <th>Fecha</th>
                      <th>Compra</th>
                      <th>Canal</th>
                      <th>Productos</th>
                      <th className="r">Total</th>
                      <th />
                    </tr>
                  </thead>
                  <tbody>
                    {h.list.map((p) => (
                      <tr key={p.id}>
                        <td data-label="Fecha">{day(p.at)}</td>
                        <td data-label="Compra" className="mono">
                          {p.number}
                        </td>
                        <td data-label="Canal">
                          <span className={`pill ${CHANNEL[p.channel]![0]}`}>{CHANNEL[p.channel]![1]}</span>
                        </td>
                        <td data-label="Productos" className="sub2">
                          {p.items}
                        </td>
                        <td data-label="Total" className="r num">
                          {formatARS(p.totalCents)}
                          {p.returnedCents > 0 && <span className="sub2"> (devuelto {formatARS(p.returnedCents)})</span>}
                        </td>
                        <td className={`r${p.repeatable && can('orders.create') ? '' : ' empty'}`}>
                          {p.repeatable && can('orders.create') && (
                            <button className="btn sm" onClick={() => void editor.repeat(p.id)} title="Nuevo pedido igual, con precios vigentes" aria-label={`Repetir ${p.number}`} data-write>
                              Repetir
                            </button>
                          )}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </div>
        </div>
      )}
    </section>
  );
}
