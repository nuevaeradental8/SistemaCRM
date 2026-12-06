import { formatARS, orderStatusLabel, quoteStatusLabel } from '@ned/shared';
import { Link } from 'react-router';
import { useAuth } from '../../app/auth';
import { Empty } from '../../components/ui';
import { fmtDay, STATUS_PILL, useOrders, useQuotes } from './api';
import { useEditor } from './OrdersPage';

/** Ficha del cliente (7.8): pedidos y presupuestos, con "Repetir" y accesos para cargar uno nuevo. */
export function CustomerOrders({ customerId }: { customerId: string }) {
  const { can } = useAuth();
  const orders = useOrders({ customerId }, can('orders.confirm')).data ?? [];
  const quotes = useQuotes({ customerId }, can('quotes.manage')).data?.items ?? [];
  const editor = useEditor();
  const rows = [
    ...orders.map((o) => ({ key: o.id, at: o.createdAt, number: o.number, kind: o.source === 'whatsapp' ? 'Pedido · WhatsApp' : 'Pedido · manual', status: o.status, label: orderStatusLabel(o.status), total: o.totals.totalCents, repeat: o.status === 'entregado' ? o.id : null, to: null as string | null })),
    ...quotes.map((q) => ({ key: q.id, at: q.issuedAt, number: q.number, kind: 'Presupuesto', status: q.status, label: quoteStatusLabel(q.status), total: q.totals.totalCents, repeat: null, to: `/pedidos/presupuestos/${q.id}` })),
  ].sort((a, b) => +new Date(b.at) - +new Date(a.at));
  return (
    <section className="panel">
      <div className="panel-h">
        <h2>Pedidos y presupuestos</h2>
        <div className="row">
          {can('quotes.manage') && (
            <button className="btn sm" onClick={() => editor.open({ kind: 'presupuesto', customerId })} data-write>
              Nuevo presupuesto
            </button>
          )}
          {can('orders.create') && (
            <button className="btn sm" onClick={() => editor.open({ kind: 'pedido', customerId })} data-write>
              Nuevo pedido
            </button>
          )}
        </div>
      </div>
      {rows.length === 0 ? (
        <Empty title="Todavía no hay pedidos ni presupuestos" />
      ) : (
        <div className="tablewrap">
          <table className="rt">
            <thead>
              <tr>
                <th>Número</th>
                <th>Fecha</th>
                <th>Tipo</th>
                <th>Estado</th>
                <th className="r">Total</th>
                <th />
              </tr>
            </thead>
            <tbody>
              {rows.map((r) => (
                <tr key={r.key}>
                  <td data-label="Número" className="mono">
                    {r.to ? <Link to={r.to}>{r.number}</Link> : r.number}
                  </td>
                  <td data-label="Fecha" className="num">
                    {fmtDay(r.at)}
                  </td>
                  <td data-label="Tipo" className="muted">
                    {r.kind}
                  </td>
                  <td data-label="Estado">
                    <span className={`pill ${STATUS_PILL[r.status]}`}>{r.label}</span>
                  </td>
                  <td data-label="Total" className="r num">
                    {formatARS(r.total)}
                  </td>
                  <td data-label="" className={`r${r.repeat && can('orders.create') ? '' : ' empty'}`}>
                    {r.repeat && can('orders.create') && (
                      <button className="btn sm" onClick={() => void editor.repeat(r.repeat!)} title="Nuevo pedido igual, con precios vigentes" data-write>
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
      {editor.element}
    </section>
  );
}
