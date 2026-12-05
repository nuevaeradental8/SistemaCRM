import { formatARS, parseARS, type ProductFilter } from '@ned/shared';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useCallback, useMemo, useState, type ChangeEvent } from 'react';
import { useAuth } from '../../app/auth';
import { SectionHeader, useFab } from '../../app/Layout';
import { SECTIONS } from '../../app/nav';
import { Empty, errorText, Sheet, useToast } from '../../components/ui';
import { api, ApiError } from '../../lib/api';
import { fmtDateTime } from '../../lib/format';
import { productPhotoForm } from '../../lib/images';
import { REASON_LABELS, useCatalogLists, useDistributors, useProducts, withVat, type Movement, type PriceChange, type Product } from './api';
import { BulkPriceModal, ImportCsvModal, ProductModal, StockAdjustModal } from './ProductModals';

const TABS = SECTIONS.find((s) => s.id === 'inventario')!.tabs;
const EMPTY: ProductFilter = {};
const productos = (n: number) => `${n} ${n === 1 ? 'producto' : 'productos'}`;

export function ProductsPage() {
  const { can } = useAuth();
  const [filter, setFilter] = useState<ProductFilter>(EMPTY);
  const [page, setPage] = useState(1);
  const [filtersOpen, setFiltersOpen] = useState(false);
  const [modal, setModal] = useState<
    { kind: 'new' } | { kind: 'edit'; product: Product } | { kind: 'bulk' } | { kind: 'import' } | { kind: 'adjust'; product: Product } | null
  >(null);
  const list = useProducts(filter, page);
  const dists = useDistributors();
  const lists = useCatalogLists();

  const set = (patch: ProductFilter) => {
    setPage(1);
    setFilter((f) => ({ ...f, ...patch }));
  };
  const active = Object.values(filter).filter((v) => v !== undefined && v !== '').length;
  const openNew = useCallback(() => setModal({ kind: 'new' }), []);
  useFab(useMemo(() => (can('products.edit') ? { label: 'Nuevo producto', onClick: openNew } : null), [can, openNew]));

  const s = list.data?.summary;
  const items = list.data?.items ?? [];
  const total = list.data?.total ?? 0;
  const pages = Math.max(1, Math.ceil(total / 50));

  const filterFields = () => (
    <>
            <label className="field fsel wide">
              Buscar
              <input type="search" placeholder="Nombre, SKU, marca o código" value={filter.q ?? ''} onChange={(e) => set({ q: e.target.value || undefined })} />
            </label>
            <label className="field fsel">
              Distribuidor
              <select value={filter.distributorId ?? ''} onChange={(e) => set({ distributorId: e.target.value || undefined })}>
                <option value="">Todos</option>
                {dists.data?.map((d) => (
                  <option key={d.id} value={d.id}>
                    {d.name}
                  </option>
                ))}
              </select>
            </label>
            <label className="field fsel">
              Categoría
              <select value={filter.category ?? ''} onChange={(e) => set({ category: e.target.value || undefined })}>
                <option value="">Todas</option>
                {lists.data?.categories.map((c) => (
                  <option key={c.name}>{c.name}</option>
                ))}
              </select>
            </label>
            <label className="field fsel">
              Marca
              <select value={filter.brand ?? ''} onChange={(e) => set({ brand: e.target.value || undefined })}>
                <option value="">Todas</option>
                {lists.data?.brands.map((b) => (
                  <option key={b.name}>{b.name}</option>
                ))}
              </select>
            </label>
            <label className="field fsel">
              Stock
              <select value={filter.stockState ?? ''} onChange={(e) => set({ stockState: (e.target.value || undefined) as ProductFilter['stockState'] })}>
                <option value="">Todos</option>
                <option value="alerta">Con alerta</option>
                <option value="sin_stock">Sin stock</option>
                <option value="bajo_minimo">Bajo mínimo</option>
                <option value="ok">OK</option>
              </select>
            </label>
      </>
  );

  return (
    <>
      <SectionHeader
        title="Inventario"
        sub="Productos con variantes, distribuidor y mínimos de reposición. Los precios son sin IVA."
        tabs={TABS}
        actions={
          <div className="row">
            {can('catalog.import') && (
              <button className="btn" onClick={() => setModal({ kind: 'import' })} data-write>
                Cargar catálogo
              </button>
            )}
            {can('products.edit') && (
              <button className="btn pri desk" onClick={openNew} data-write>
                Nuevo producto
              </button>
            )}
          </div>
        }
      />
      <div className="strip">
        <div className="stat">
          <div className="l">Productos</div>
          <div className="v num">{s?.products ?? '—'}</div>
        </div>
        <div className="stat">
          <div className="l">Variantes</div>
          <div className="v num">{s?.variants ?? '—'}</div>
        </div>
        <div className="stat">
          <div className="l">Con alerta</div>
          <div className="v num" style={{ color: s?.alerts ? 'var(--warn)' : undefined }}>
            {s?.alerts ?? '—'}
          </div>
        </div>
        <div className="stat">
          <div className="l">Distribuidores</div>
          <div className="v num">{s?.distributors ?? '—'}</div>
        </div>
      </div>

      <section className="panel">
        <div className="panel-h monly">
          <button className="btn sm" onClick={() => setFiltersOpen(true)} aria-haspopup="dialog">
            Filtros{active ? ` (${active})` : ''}
          </button>
          <span className="muted">{productos(total)}</span>
        </div>
        <div className="panel-h filters">
          {filterFields()}
        </div>
        <div className="panel-h" style={{ background: 'var(--sunk)' }}>
          <span>
            <b className="num">{total}</b> {total === 1 ? 'producto' : 'productos'}{active ? ' con estos filtros' : ''}
          </span>
          <div className="row">
            {active > 0 && (
              <button className="btn sm" onClick={() => (setFilter(EMPTY), setPage(1))}>
                Limpiar filtros
              </button>
            )}
            {can('prices.bulkUpdate') && (
              <button className="btn sm pri" disabled={!total} onClick={() => setModal({ kind: 'bulk' })} data-write>
                Modificar precios de {total === 1 ? 'este' : `estos ${total}`}
              </button>
            )}
          </div>
        </div>
        {items.length === 0 && !list.isLoading ? (
          <Empty title="Ningún producto coincide con estos filtros" />
        ) : (
          <div className="tablewrap">
            <table className="rt">
              <thead>
                <tr>
                  <th>Producto</th>
                  <th>Distribuidor</th>
                  <th>Variantes y stock</th>
                  <th className="r">Mín. por variante</th>
                  <th className="r">Precio sin IVA</th>
                  <th />
                </tr>
              </thead>
              <tbody>
                {items.map((p) => (
                  <ProductRow key={p.id} p={p} onEdit={() => setModal({ kind: 'edit', product: p })} onAdjust={() => setModal({ kind: 'adjust', product: p })} />
                ))}
              </tbody>
            </table>
          </div>
        )}
        {pages > 1 && (
          <div className="panel-h" style={{ justifyContent: 'center' }}>
            <button className="btn sm" disabled={page === 1} onClick={() => setPage((p) => p - 1)}>
              Anterior
            </button>
            <span className="muted">
              Página {page} de {pages}
            </span>
            <button className="btn sm" disabled={page === pages} onClick={() => setPage((p) => p + 1)}>
              Siguiente
            </button>
          </div>
        )}
      </section>

      <div className="grid2" style={{ marginTop: 16 }}>
        <MovementsPanel products={items} />
        <PriceHistoryPanel />
      </div>

      {filtersOpen && (
        <Sheet label="Filtros" onClose={() => setFiltersOpen(false)}>
          <div className="stack" style={{ gap: 12 }}>
            {filterFields()}
          </div>
          <div className="row">
            {active > 0 && (
              <button className="btn" onClick={() => (setFilter(EMPTY), setPage(1))}>
                Limpiar
              </button>
            )}
            <button className="btn pri" style={{ flex: 1 }} onClick={() => setFiltersOpen(false)}>
              Ver {productos(total)}
            </button>
          </div>
        </Sheet>
      )}
      {modal?.kind === 'new' && <ProductModal onClose={() => setModal(null)} />}
      {modal?.kind === 'edit' && <ProductModal product={modal.product} onClose={() => setModal(null)} />}
      {modal?.kind === 'adjust' && <StockAdjustModal product={modal.product} onClose={() => setModal(null)} />}
      {modal?.kind === 'bulk' && <BulkPriceModal filter={filter} distributors={dists.data ?? []} onClose={() => setModal(null)} />}
      {modal?.kind === 'import' && <ImportCsvModal distributors={dists.data ?? []} onClose={() => setModal(null)} />}
    </>
  );
}

const STATE: Record<Product['stockState'], [string, string]> = {
  sin_stock: ['p-bad', 'Sin stock'],
  bajo_minimo: ['p-warn', 'Bajo mínimo'],
  ok: ['p-ok', 'OK'],
};

function ProductRow({ p, onEdit, onAdjust }: { p: Product; onEdit: () => void; onAdjust: () => void }) {
  const { can } = useAuth();
  const qc = useQueryClient();
  const toast = useToast();
  const mins = [...new Set(p.variants.map((v) => v.minStock))];
  const refresh = () => qc.invalidateQueries({ queryKey: ['products'] });

  const savePrice = async (input: HTMLInputElement) => {
    const cents = parseARS(input.value);
    if (cents === null || cents <= 0) {
      input.value = (p.priceCents / 100).toFixed(2).replace('.', ',');
      return toast('El precio tiene que ser mayor a cero', true);
    }
    if (cents === p.priceCents) return;
    try {
      await api(`/products/${p.id}/price`, { method: 'PATCH', body: { priceCents: cents, version: p.version } });
      toast(`Precio de ${p.name}: ${formatARS(cents)}`);
    } catch (e) {
      toast(e instanceof ApiError && e.code === 'VERSION_CONFLICT' ? 'Otra persona cambió este producto. Mostramos el precio actual.' : errorText(e), true);
    }
    void refresh();
  };
  const saveMin = async (e: ChangeEvent<HTMLInputElement>) => {
    if (e.target.value === '') return;
    try {
      await api(`/products/${p.id}/min-stock`, { method: 'PATCH', body: { minStock: Math.max(0, Math.round(Number(e.target.value))) } });
      toast(`Mínimo de ${p.name}: ${e.target.value} por variante`);
    } catch (err) {
      toast(errorText(err), true);
    }
    void refresh();
  };
  const uploadPhoto = async (e: ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    e.target.value = '';
    if (!file) return;
    try {
      await api(`/products/${p.id}/photo`, { method: 'POST', body: await productPhotoForm(file) });
      toast('Foto actualizada');
      void refresh();
    } catch (err) {
      toast(errorText(err), true);
    }
  };

  return (
    <tr>
      <td data-label="Producto" className="full">
        <div className="prod">
          {can('products.edit') ? (
            <label className="thumb" title="Cambiar foto" style={{ cursor: 'pointer' }}>
              {p.thumbUrl ? <img src={p.thumbUrl} alt="" loading="lazy" /> : p.name[0]}
              <input type="file" accept="image/*" capture="environment" className="sr-only" onChange={uploadPhoto} aria-label={`Foto de ${p.name}`} />
            </label>
          ) : (
            <span className="thumb">{p.thumbUrl ? <img src={p.thumbUrl} alt="" loading="lazy" /> : p.name[0]}</span>
          )}
          <div style={{ minWidth: 0 }}>
            <div style={{ fontWeight: 600 }}>{p.name}</div>
            <div className="mono muted">
              {p.sku}
              {p.brand && ` · ${p.brand}`}
              {p.unit && ` · ${p.unit}`}
            </div>
          </div>
        </div>
      </td>
      <td data-label="Distribuidor">{p.distributorName ?? <span className="muted">—</span>}</td>
      <td data-label="Variantes">
        <div className="variants">
          {p.variants.map((v) => (
            <span key={v.id} className={`vchip ${v.stock === 0 ? 'out' : v.stock < v.minStock ? 'low' : ''}`} title={`Mínimo ${v.minStock}${v.barcode ? ` · ${v.barcode}` : ''}`}>
              {v.name}: {v.stock}
            </span>
          ))}
        </div>
      </td>
      <td data-label="Mínimo" className="r">
        {can('products.edit') ? (
          <input
            type="number"
            inputMode="numeric"
            min={0}
            className="numin"
            defaultValue={mins.length === 1 ? mins[0] : ''}
            placeholder="varía"
            aria-label={`Stock mínimo de ${p.name}`}
            onBlur={saveMin}
            onKeyDown={(e) => e.key === 'Enter' && e.currentTarget.blur()}
            key={`${p.id}-${mins.join()}`}
            data-write
          />
        ) : (
          <span className="num">{mins.length === 1 ? mins[0] : 'varía'}</span>
        )}
      </td>
      <td data-label="Precio sin IVA" className="r">
        <div>
        {can('prices.edit') ? (
          <span className="priceedit">
            <span className="cur">$</span>
            <input
              type="text"
              inputMode="decimal"
              defaultValue={(p.priceCents / 100).toFixed(2).replace('.', ',')}
              key={`${p.id}-${p.version}`}
              aria-label={`Precio de ${p.name}`}
              onBlur={(e) => void savePrice(e.currentTarget)}
              onKeyDown={(e) => e.key === 'Enter' && e.currentTarget.blur()}
              data-write
            />
          </span>
        ) : (
          <b className="num">{formatARS(p.priceCents)}</b>
        )}
        <div className="sub2 num">con IVA {formatARS(withVat(p.priceCents, p.vatRate))}</div>
        {p.lastCostCents ? (
          <div className="sub2 num">
            costo {formatARS(p.lastCostCents)} · margen {Math.round((p.priceCents / p.lastCostCents - 1) * 100)}%
          </div>
        ) : null}
        </div>
      </td>
      <td className="r">
        <div className="row" style={{ justifyContent: 'flex-end' }}>
          <span className={`pill ${STATE[p.stockState][0]}`}>{STATE[p.stockState][1]}</span>
          {can('stock.adjust') && (
            <button className="btn sm" onClick={onAdjust} data-write>
              Ajustar stock
            </button>
          )}
          {can('products.edit') && (
            <button className="btn sm" onClick={onEdit} data-write>
              Editar
            </button>
          )}
        </div>
      </td>
    </tr>
  );
}

function MovementsPanel({ products }: { products: Product[] }) {
  const [productId, setProductId] = useState('');
  const movs = useQuery({
    queryKey: ['stockMovement', productId],
    queryFn: () => api<Movement[]>(`/stock-movements?limit=20${productId ? `&productId=${productId}` : ''}`),
  });
  return (
    <section className="panel">
      <div className="panel-h">
        <h2>Movimientos de stock</h2>
        <select value={productId} onChange={(e) => setProductId(e.target.value)} aria-label="Filtrar por producto" style={{ width: 'auto', maxWidth: '100%' }}>
          <option value="">Todos los productos</option>
          {products.map((p) => (
            <option key={p.id} value={p.id}>
              {p.name}
            </option>
          ))}
        </select>
      </div>
      {movs.data?.length === 0 ? (
        <Empty title="Sin movimientos" />
      ) : (
        <div className="tablewrap">
          <table className="rt">
            <thead>
              <tr>
                <th>Fecha</th>
                <th>Producto</th>
                <th className="r">Movimiento</th>
                <th className="r">Queda</th>
                <th>Motivo</th>
                <th>Usuario</th>
              </tr>
            </thead>
            <tbody>
              {movs.data?.map((m) => (
                <tr key={m._id}>
                  <td data-label="Fecha" className="num">
                    {fmtDateTime(m.at)}
                  </td>
                  <td data-label="Producto">
                    {m.productName} · {m.variantName}
                  </td>
                  <td data-label="Movimiento" className="r num" style={{ fontWeight: 700, color: m.qty < 0 ? 'var(--bad)' : 'var(--wa)' }}>
                    {m.qty > 0 ? '+' : ''}
                    {m.qty}
                  </td>
                  <td data-label="Queda" className="r num">
                    {m.balanceAfter}
                  </td>
                  <td data-label="Motivo">
                    {REASON_LABELS[m.reason] ?? m.reason}
                    {m.note && <div className="sub2">{m.note}</div>}
                  </td>
                  <td data-label="Usuario">{m.userName ?? '—'}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </section>
  );
}

const SCOPE: Record<PriceChange['scope'], string> = { manual: 'Manual', bulk: 'Masivo', pricelist_import: 'Lista importada' };

function PriceHistoryPanel() {
  const hist = useQuery({ queryKey: ['priceChange'], queryFn: () => api<PriceChange[]>('/price-changes?limit=15') });
  return (
    <section className="panel">
      <div className="panel-h">
        <h2>Historial de cambios de precio</h2>
      </div>
      {hist.data?.length === 0 ? (
        <Empty title="Todavía no hubo cambios de precio" />
      ) : (
        <div className="tablewrap">
          <table className="rt">
            <thead>
              <tr>
                <th>Fecha</th>
                <th>Cambio</th>
                <th className="r">Productos</th>
                <th>Usuario</th>
              </tr>
            </thead>
            <tbody>
              {hist.data?.map((h) => (
                <tr key={h._id}>
                  <td data-label="Fecha" className="num">
                    {fmtDateTime(h.at)}
                  </td>
                  <td data-label="Cambio">
                    <span className="pill p-mute">{SCOPE[h.scope]}</span> {h.description}
                    {h.count === 1 && h.items[0] && (
                      <div className="sub2 num">
                        {formatARS(h.items[0].fromCents)} → {formatARS(h.items[0].toCents)}
                      </div>
                    )}
                  </td>
                  <td data-label="Productos" className="r num">
                    {h.count}
                  </td>
                  <td data-label="Usuario">{h.userName ?? '—'}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </section>
  );
}
