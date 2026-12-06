import { formatARS, PAYMENT_TERMS } from '@ned/shared';
import { useQueryClient } from '@tanstack/react-query';
import { useCallback, useMemo, useState, type FormEvent } from 'react';
import { Link } from 'react-router';
import { useAuth } from '../../app/auth';
import { SectionHeader, useFab } from '../../app/Layout';
import { SECTIONS } from '../../app/nav';
import { Empty, errorText, Field, Modal, useToast } from '../../components/ui';
import { api } from '../../lib/api';
import { fmtDateTime } from '../../lib/format';
import { useDistributors, useProducts, type Distributor } from './api';

const TABS = SECTIONS.find((s) => s.id === 'inventario')!.tabs;
const waLink = (phone: string) => `https://wa.me/${phone.replace(/\D/g, '')}`;

/** 7.7 Distribuidores: ficha con condiciones y lista de precios, y productos que provee. */
export function DistributorsPage() {
  const { can } = useAuth();
  const list = useDistributors();
  const [selected, setSelected] = useState<string | null>(null);
  const [editing, setEditing] = useState<Distributor | 'new' | null>(null);
  const openNew = useCallback(() => setEditing('new'), []);
  useFab(useMemo(() => (can('purchasing.manage') ? { label: 'Nuevo distribuidor', onClick: openNew } : null), [can, openNew]));
  const current = list.data?.find((d) => d.id === selected) ?? list.data?.[0];

  return (
    <>
      <SectionHeader
        title="Inventario"
        tabs={TABS}
        actions={
          can('purchasing.manage') && (
            <button className="btn pri desk" onClick={openNew} data-write>
              Nuevo distribuidor
            </button>
          )
        }
      />
      {list.data?.length === 0 ? (
        <div className="panel">
          <Empty title="Todavía no hay distribuidores" />
        </div>
      ) : (
        <div className="grid2 side">
          <section className="panel">
            <div className="list-pick">
              {list.data?.map((d) => (
                <button key={d.id} aria-pressed={d.id === current?.id} onClick={() => setSelected(d.id)}>
                  <span>
                    <b>{d.name}</b>
                    <div className="sub2">
                      {d.products ?? 0} productos{d.paymentTerms && ` · ${d.paymentTerms}`}
                    </div>
                  </span>
                  {(d.alerts ?? 0) > 0 && <span className="pill p-warn">{d.alerts} a reponer</span>}
                </button>
              ))}
            </div>
          </section>
          {current && <DistributorDetail d={current} onEdit={() => setEditing(current)} />}
        </div>
      )}
      {editing && <DistributorModal distributor={editing === 'new' ? undefined : editing} onClose={() => setEditing(null)} />}
    </>
  );
}

function DistributorDetail({ d, onEdit }: { d: Distributor; onEdit: () => void }) {
  const { can } = useAuth();
  const products = useProducts({ distributorId: d.id }, 1);
  return (
    <div className="stack">
      <section className="panel">
        <div className="panel-h">
          <h2>{d.name}</h2>
          <span className="row" style={{ gap: 6 }}>
            <Link className="btn sm" to={`/inventario/reposicion?distributorId=${d.id}`}>
              Pedido de reposición sugerido
            </Link>
            {can('purchasing.manage') && (
              <button className="btn sm" onClick={onEdit} data-write>
                Editar
              </button>
            )}
          </span>
        </div>
        <div className="panel-b kv">
          <div>
            <span>CUIT</span>
            <b className="mono">{d.cuit ? `${d.cuit.slice(0, 2)}-${d.cuit.slice(2, 10)}-${d.cuit.slice(10)}` : '—'}</b>
          </div>
          <div>
            <span>Contacto</span>
            <b>{d.contactName || '—'}</b>
          </div>
          <div>
            <span>Teléfono</span>
            <b>
              {d.phone ? (
                <>
                  <a href={waLink(d.phone)} target="_blank" rel="noreferrer">
                    WhatsApp
                  </a>{' '}
                  · <a href={`tel:${d.phone.replace(/[^\d+]/g, '')}`}>{d.phone}</a>
                </>
              ) : (
                '—'
              )}
            </b>
          </div>
          <div>
            <span>Email</span>
            <b>{d.email ? <a href={`mailto:${d.email}`}>{d.email}</a> : '—'}</b>
          </div>
          <div>
            <span>Condición de pago</span>
            <b>{d.paymentTerms ?? '—'}</b>
          </div>
          <div>
            <span>Demora de entrega</span>
            <b>{d.leadTimeDays != null ? `${d.leadTimeDays} días` : '—'}</b>
          </div>
          <div>
            <span>Lista de precios</span>
            <b>{d.priceListUpdatedAt ? fmtDateTime(d.priceListUpdatedAt) : 'Sin cargar'}</b>
          </div>
          {d.notes && (
            <div style={{ gridColumn: '1 / -1' }}>
              <span>Notas</span>
              <b>{d.notes}</b>
            </div>
          )}
        </div>
      </section>
      <section className="panel">
        <div className="panel-h">
          <h2>Productos que provee</h2>
          <span className="muted">{products.data?.total ?? 0}</span>
        </div>
        {products.data?.items.length === 0 ? (
          <Empty title="Ningún producto asignado" />
        ) : (
          <div className="tablewrap">
            <table className="rt">
              <tbody>
                {products.data?.items.map((p) => (
                  <tr key={p.id}>
                    <td data-label="Producto">
                      {p.name}
                      <div className="mono muted">{p.sku}</div>
                    </td>
                    <td data-label="Variantes">
                      <div className="variants" style={{ justifyContent: 'flex-end' }}>
                        {p.variants.map((v) => (
                          <span key={v.id} className={`vchip ${v.stock === 0 ? 'out' : v.stock < v.minStock ? 'low' : ''}`}>
                            {v.name}: {v.stock}
                          </span>
                        ))}
                      </div>
                    </td>
                    <td data-label="Precio" className="r num">
                      {formatARS(p.priceCents)}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
        <p className="sub" style={{ padding: '0 16px 12px' }}>
          El pedido de reposición sugerido se suma en la Etapa 7.
        </p>
      </section>
    </div>
  );
}

function DistributorModal({ distributor, onClose }: { distributor?: Distributor; onClose: () => void }) {
  const qc = useQueryClient();
  const toast = useToast();
  const [f, setF] = useState({
    name: distributor?.name ?? '',
    cuit: distributor?.cuit ?? '',
    contactName: distributor?.contactName ?? '',
    phone: distributor?.phone ?? '',
    email: distributor?.email ?? '',
    paymentTerms: distributor?.paymentTerms ?? '30 días',
    leadTimeDays: distributor?.leadTimeDays != null ? String(distributor.leadTimeDays) : '',
    notes: distributor?.notes ?? '',
    active: distributor?.active ?? true,
  });
  const [error, setError] = useState<string | null>(null);
  const submit = async (e: FormEvent) => {
    e.preventDefault();
    setError(null);
    const body = { ...f, cuit: f.cuit.replace(/\D/g, ''), leadTimeDays: f.leadTimeDays === '' ? null : Number(f.leadTimeDays) };
    try {
      await api(distributor ? `/distributors/${distributor.id}` : '/distributors', { method: distributor ? 'PATCH' : 'POST', body });
      await qc.invalidateQueries({ queryKey: ['distributors'] });
      toast(distributor ? 'Distribuidor actualizado' : `${f.name} agregado`);
      onClose();
    } catch (err) {
      setError(errorText(err));
    }
  };
  const input = (k: 'name' | 'cuit' | 'contactName' | 'phone' | 'email', label: string, props: Record<string, unknown> = {}) => (
    <Field label={label}>
      <input type="text" value={f[k]} onChange={(e) => setF({ ...f, [k]: e.target.value })} {...props} />
    </Field>
  );
  return (
    <Modal
      title={distributor ? `Editar ${distributor.name}` : 'Nuevo distribuidor'}
      onClose={onClose}
      footer={
        <>
          <button className="btn" type="button" onClick={onClose}>
            Cancelar
          </button>
          <button className="btn pri" form="dist" disabled={!f.name.trim()} data-write>
            Guardar
          </button>
        </>
      }
    >
      <form id="dist" className="formgrid" onSubmit={submit}>
        {input('name', 'Nombre o razón social', { required: true })}
        {input('cuit', 'CUIT', { inputMode: 'numeric', placeholder: '30-71402288-5' })}
        {input('contactName', 'Contacto')}
        {input('phone', 'Teléfono / WhatsApp', { type: 'tel', inputMode: 'tel' })}
        {input('email', 'Email', { type: 'email', inputMode: 'email' })}
        <Field label="Condición de pago">
          <select value={f.paymentTerms} onChange={(e) => setF({ ...f, paymentTerms: e.target.value })}>
            {PAYMENT_TERMS.map((t) => (
              <option key={t}>{t}</option>
            ))}
          </select>
        </Field>
        <Field label="Demora de entrega (días)">
          <input type="number" inputMode="numeric" min={0} value={f.leadTimeDays} onChange={(e) => setF({ ...f, leadTimeDays: e.target.value })} />
        </Field>
        <Field label="Notas" className="full">
          <textarea rows={2} value={f.notes} onChange={(e) => setF({ ...f, notes: e.target.value })} />
        </Field>
        {distributor && (
          <label className="check full">
            <input type="checkbox" checked={f.active} onChange={(e) => setF({ ...f, active: e.target.checked })} />
            Activo
          </label>
        )}
        {error && (
          <div className="banner bad full" role="alert">
            {error}
          </div>
        )}
      </form>
    </Modal>
  );
}
