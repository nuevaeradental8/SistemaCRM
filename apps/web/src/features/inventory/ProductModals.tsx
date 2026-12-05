import { formatARS, parseARS, VAT_RATES, type PriceRule, type ProductFilter } from '@ned/shared';
import { useQueryClient } from '@tanstack/react-query';
import { useEffect, useState, type DragEvent, type FormEvent } from 'react';
import { useAuth } from '../../app/auth';
import { CameraScanner } from '../../components/CameraScanner';
import { errorText, Field, Modal, useToast } from '../../components/ui';
import { api } from '../../lib/api';
import { productPhotoForm } from '../../lib/images';
import { useCatalogLists, useDistributors, vatLabel, type Distributor, type Product } from './api';

const pesos = (cents: number) => (cents / 100).toFixed(2).replace('.', ',');

interface VariantRow {
  _id?: string;
  name: string;
  barcode: string;
  minStock: string;
  stock: string;
}

/** Alta y edición de producto (7.7). El precio en la edición se cambia en la tabla (queda en el historial). */
export function ProductModal({ product, onClose }: { product?: Product; onClose: () => void }) {
  const qc = useQueryClient();
  const toast = useToast();
  const { can } = useAuth();
  const dists = useDistributors();
  const lists = useCatalogLists();
  const editing = !!product;
  const [f, setF] = useState({
    sku: product?.sku ?? '',
    name: product?.name ?? '',
    brand: product?.brand ?? '',
    category: product?.category ?? '',
    distributorId: product?.distributorId ?? '',
    unit: product?.unit ?? '',
    price: product ? pesos(product.priceCents) : '',
    cost: product?.lastCostCents ? pesos(product.lastCostCents) : '',
    vatRate: product?.vatRate ?? 2100,
    active: product?.active ?? true,
  });
  const [variants, setVariants] = useState<VariantRow[]>(
    product?.variants.map((v) => ({ _id: v.id, name: v.name, barcode: v.barcode, minStock: String(v.minStock), stock: String(v.stock) })) ?? [
      { name: 'Único', barcode: '', minStock: '0', stock: '0' },
    ],
  );
  const [photo, setPhoto] = useState<File | null>(null);
  const [scanFor, setScanFor] = useState<number | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const setV = (i: number, patch: Partial<VariantRow>) => setVariants((vs) => vs.map((v, j) => (j === i ? { ...v, ...patch } : v)));

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    setError(null);
    const priceCents = parseARS(f.price);
    const cost = f.cost.trim() ? parseARS(f.cost) : null;
    if (!editing && (priceCents === null || priceCents <= 0)) return setError('Escribí un precio mayor a cero');
    if (f.cost.trim() && cost === null) return setError('El costo no es un número válido');
    const body = {
      name: f.name,
      brand: f.brand,
      category: f.category,
      distributorId: f.distributorId || null,
      unit: f.unit,
      vatRate: Number(f.vatRate),
      lastCostCents: cost,
      active: f.active,
      variants: variants.map((v) => ({
        ...(v._id && { _id: v._id }),
        name: v.name.trim(),
        barcode: v.barcode.trim(),
        minStock: Math.max(0, Math.round(Number(v.minStock) || 0)),
        ...(!v._id && { stock: Math.max(0, Math.round(Number(v.stock) || 0)) }),
      })),
    };
    setBusy(true);
    try {
      const saved = editing
        ? await api<Product>(`/products/${product.id}`, { method: 'PATCH', body: { ...body, version: product.version } })
        : await api<Product>('/products', { method: 'POST', body: { ...body, sku: f.sku, priceCents } });
      if (photo) await api(`/products/${saved.id}/photo`, { method: 'POST', body: await productPhotoForm(photo) });
      await qc.invalidateQueries({ queryKey: ['products'] });
      toast(editing ? `${saved.name} actualizado` : `${saved.name} agregado al catálogo`);
      onClose();
    } catch (err) {
      setError(errorText(err));
      setBusy(false);
    }
  };

  return (
    <Modal
      title={editing ? `Editar ${product.name}` : 'Nuevo producto'}
      onClose={onClose}
      wide
      footer={
        <>
          <button className="btn" type="button" onClick={onClose}>
            Cancelar
          </button>
          <button className="btn pri" form="product" disabled={busy} data-write>
            {editing ? 'Guardar' : 'Agregar al catálogo'}
          </button>
        </>
      }
    >
      <form id="product" className="stack" onSubmit={submit}>
        <div className="formgrid">
          <Field label="Nombre" className="full">
            <input type="text" value={f.name} onChange={(e) => setF({ ...f, name: e.target.value })} placeholder="Hipoclorito de sodio 2,5% 1 L" required />
          </Field>
          <Field label="SKU" hint={editing ? 'El SKU no se cambia.' : undefined}>
            <input type="text" value={f.sku} onChange={(e) => setF({ ...f, sku: e.target.value.toUpperCase() })} placeholder="HIP-25-1L" disabled={editing} required autoCapitalize="characters" />
          </Field>
          <Field label="Marca">
            <input type="text" list="brands" value={f.brand} onChange={(e) => setF({ ...f, brand: e.target.value })} />
          </Field>
          <Field label="Categoría">
            <input type="text" list="categories" value={f.category} onChange={(e) => setF({ ...f, category: e.target.value })} required />
          </Field>
          <Field label="Distribuidor">
            <select value={f.distributorId} onChange={(e) => setF({ ...f, distributorId: e.target.value })}>
              <option value="">Sin distribuidor</option>
              {dists.data?.map((d) => (
                <option key={d.id} value={d.id}>
                  {d.name}
                </option>
              ))}
            </select>
          </Field>
          <Field label="Unidad de venta">
            <input type="text" list="units" value={f.unit} onChange={(e) => setF({ ...f, unit: e.target.value })} placeholder="caja x100" />
          </Field>
          <Field label="IVA">
            <select value={f.vatRate} onChange={(e) => setF({ ...f, vatRate: Number(e.target.value) })}>
              {VAT_RATES.map((r) => (
                <option key={r} value={r}>
                  {vatLabel(r)}
                </option>
              ))}
            </select>
          </Field>
          {!editing && (
            <Field label="Precio de lista sin IVA (ARS)">
              <input type="text" inputMode="decimal" value={f.price} onChange={(e) => setF({ ...f, price: e.target.value })} placeholder="6.500" required />
            </Field>
          )}
          {can('prices.edit') && (
            <Field label="Último costo sin IVA (opcional)">
              <input type="text" inputMode="decimal" value={f.cost} onChange={(e) => setF({ ...f, cost: e.target.value })} />
            </Field>
          )}
          <Field label="Foto (opcional)">
            <input type="file" accept="image/*" capture="environment" onChange={(e) => setPhoto(e.target.files?.[0] ?? null)} />
          </Field>
          {editing && (
            <label className="check" style={{ alignSelf: 'end' }}>
              <input type="checkbox" checked={f.active} onChange={(e) => setF({ ...f, active: e.target.checked })} />
              Activo (los inactivos no aparecen en búsquedas ni ventas)
            </label>
          )}
        </div>
        <datalist id="brands">{lists.data?.brands.map((b) => <option key={b.name} value={b.name} />)}</datalist>
        <datalist id="categories">{lists.data?.categories.map((c) => <option key={c.name} value={c.name} />)}</datalist>
        <datalist id="units">{lists.data?.units.map((u) => <option key={u.name} value={u.name} />)}</datalist>

        <div>
          <div className="h3s">Variantes</div>
          <p className="sub" style={{ marginTop: 0 }}>
            El stock vive en cada variante. {editing ? 'El stock existente se cambia con "Ajustar stock".' : 'El stock inicial queda registrado como movimiento.'}
          </p>
          <div className="stack" style={{ gap: 10 }}>
            {variants.map((v, i) => (
              <div key={v._id ?? `n${i}`} className="vrow">
                <Field label="Variante">
                  <input type="text" value={v.name} onChange={(e) => setV(i, { name: e.target.value })} required aria-label={`Nombre de la variante ${i + 1}`} />
                </Field>
                <Field label="Código de barras">
                  <div className="row" style={{ flexWrap: 'nowrap', gap: 4 }}>
                    <input type="text" inputMode="numeric" value={v.barcode} onChange={(e) => setV(i, { barcode: e.target.value.trim() })} aria-label={`Código de barras de la variante ${i + 1}`} />
                    <button type="button" className="btn sm" onClick={() => setScanFor(scanFor === i ? null : i)} aria-label="Escanear con la cámara">
                      📷
                    </button>
                  </div>
                </Field>
                <Field label="Mínimo">
                  <input type="number" inputMode="numeric" min={0} value={v.minStock} onChange={(e) => setV(i, { minStock: e.target.value })} />
                </Field>
                <Field label={v._id ? 'Stock' : 'Stock inicial'}>
                  <input type="number" inputMode="numeric" min={0} value={v.stock} disabled={!!v._id} onChange={(e) => setV(i, { stock: e.target.value })} />
                </Field>
                <button
                  type="button"
                  className="iconbtn"
                  aria-label={`Quitar la variante ${v.name}`}
                  disabled={variants.length === 1}
                  onClick={() => setVariants((vs) => vs.filter((_, j) => j !== i))}
                >
                  ✕
                </button>
                {scanFor === i && (
                  <div className="full" style={{ gridColumn: '1 / -1' }}>
                    <CameraScanner
                      onCode={(code) => {
                        setV(i, { barcode: code });
                        setScanFor(null);
                      }}
                    />
                  </div>
                )}
              </div>
            ))}
            <div>
              <button type="button" className="btn sm" onClick={() => setVariants((vs) => [...vs, { name: '', barcode: '', minStock: vs.at(-1)?.minStock ?? '0', stock: '0' }])}>
                + Agregar variante
              </button>
            </div>
          </div>
        </div>
        {error && (
          <div className="banner bad" role="alert">
            {error}
          </div>
        )}
      </form>
    </Modal>
  );
}

/** Ajuste manual: conteo físico (deja el stock en ese valor) o suma/resta, con motivo obligatorio. */
export function StockAdjustModal({ product, onClose }: { product: Product; onClose: () => void }) {
  const qc = useQueryClient();
  const toast = useToast();
  const [variantId, setVariantId] = useState(product.variants[0]!.id);
  const [mode, setMode] = useState<'set' | 'delta'>('set');
  const [value, setValue] = useState('');
  const [reason, setReason] = useState('');
  const [error, setError] = useState<string | null>(null);
  const v = product.variants.find((x) => x.id === variantId)!;
  const n = Math.round(Number(value));
  const result = value === '' ? null : mode === 'set' ? n : v.stock + n;

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    setError(null);
    try {
      const r = await api<{ balanceAfter: number; changed: boolean }>(`/products/${product.id}/stock-adjustments`, { method: 'POST', body: { variantId, mode, value: n, reason } });
      await qc.invalidateQueries({ queryKey: ['products'] });
      toast(r.changed ? `${product.name} ${v.name}: queda ${r.balanceAfter}` : 'El stock ya tenía ese valor: no hubo cambios.');
      onClose();
    } catch (err) {
      setError(errorText(err));
    }
  };
  return (
    <Modal
      title={`Ajustar stock · ${product.name}`}
      onClose={onClose}
      footer={
        <>
          <button className="btn" type="button" onClick={onClose}>
            Cancelar
          </button>
          <button className="btn pri" form="adjust" disabled={value === '' || reason.trim().length < 3} data-write>
            Guardar ajuste
          </button>
        </>
      }
    >
      <form id="adjust" className="stack" onSubmit={submit}>
        <Field label="Variante">
          <select value={variantId} onChange={(e) => setVariantId(e.target.value)}>
            {product.variants.map((x) => (
              <option key={x.id} value={x.id}>
                {x.name} (hay {x.stock})
              </option>
            ))}
          </select>
        </Field>
        <div className="seg" role="group" aria-label="Tipo de ajuste">
          <button type="button" aria-pressed={mode === 'set'} onClick={() => setMode('set')}>
            Conteo físico
          </button>
          <button type="button" aria-pressed={mode === 'delta'} onClick={() => setMode('delta')}>
            Sumar o restar
          </button>
        </div>
        <Field label={mode === 'set' ? 'Cantidad contada' : 'Cantidad (negativa para restar)'} hint={result !== null ? `Queda en ${result}` : undefined}>
          <input type="number" inputMode="numeric" value={value} onChange={(e) => setValue(e.target.value)} />
        </Field>
        <Field label="Motivo">
          <input type="text" value={reason} onChange={(e) => setReason(e.target.value)} placeholder="Conteo de fin de mes, rotura, vencido…" />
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

interface BulkPreview {
  items: { productId: string; sku: string; name: string; distributorName: string | null; fromCents: number; toCents: number; excluded: boolean }[];
  count: number;
}

const describeFilter = (f: ProductFilter, dists: Distributor[]) => {
  const parts: string[] = [];
  if (f.distributorId) parts.push(`distribuidor ${dists.find((d) => d.id === f.distributorId)?.name ?? ''}`);
  if (f.category) parts.push(`categoría ${f.category}`);
  if (f.brand) parts.push(`marca ${f.brand}`);
  if (f.stockState) parts.push(`stock ${f.stockState.replace('_', ' ')}`);
  if (f.q) parts.push(`búsqueda "${f.q}"`);
  return parts.length ? parts.join(' · ') : 'todo el catálogo';
};

/** Cambio masivo sobre lo filtrado (6.12): vista previa con exclusiones, después se aplica (pide reconfirmar). */
export function BulkPriceModal({ filter, distributors, onClose }: { filter: ProductFilter; distributors: Distributor[]; onClose: () => void }) {
  const qc = useQueryClient();
  const toast = useToast();
  const [type, setType] = useState<PriceRule['type']>('pct');
  const [value, setValue] = useState('10');
  const [rounding, setRounding] = useState<PriceRule['rounding']>(100);
  const [exclude, setExclude] = useState<Set<string>>(new Set());
  const [preview, setPreview] = useState<BulkPreview | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const rule = (): PriceRule | null => {
    const n = type === 'amount' ? parseARS(value) : Number(value.replace(',', '.'));
    return n && n > 0 ? { type, value: n, rounding } : null;
  };
  const ruleJson = JSON.stringify(rule());
  useEffect(() => {
    const r = JSON.parse(ruleJson) as PriceRule | null;
    if (!r) return setPreview(null);
    const t = setTimeout(() => {
      api<BulkPreview>('/products/bulk-price', { method: 'POST', body: { mode: 'preview', filter, rule: r, exclude: [] } })
        .then((p) => (setPreview(p), setError(null)))
        .catch((e) => setError(errorText(e)));
    }, 250);
    return () => clearTimeout(t);
  }, [ruleJson, filter]);

  const included = preview?.items.filter((i) => !exclude.has(i.productId) && i.toCents !== i.fromCents) ?? [];
  const apply = async () => {
    const r = rule();
    if (!r) return;
    setBusy(true);
    try {
      const res = await api<{ count: number }>('/products/bulk-price', { method: 'POST', body: { mode: 'apply', filter, rule: r, exclude: [...exclude] } });
      await qc.invalidateQueries({ queryKey: ['products'] });
      toast(`Precios actualizados en ${res.count} productos. Quedó en el historial.`);
      onClose();
    } catch (e) {
      setError(errorText(e));
      setBusy(false);
    }
  };
  const toggle = (id: string) => setExclude((s) => (s.has(id) ? (s.delete(id), new Set(s)) : new Set(s.add(id))));

  return (
    <Modal
      title="Modificar precios"
      onClose={onClose}
      wide
      footer={
        <>
          <button className="btn" type="button" onClick={onClose}>
            Cancelar
          </button>
          <button className="btn pri" onClick={() => void apply()} disabled={busy || !included.length} data-write>
            Aplicar a {included.length} {included.length === 1 ? 'producto' : 'productos'} 🔒
          </button>
        </>
      }
    >
      <p className="sub" style={{ margin: 0 }}>
        Filtro: <b>{describeFilter(filter, distributors)}</b>. No cambia pedidos ni presupuestos ya cargados.
      </p>
      <div className="formgrid" style={{ gridTemplateColumns: 'repeat(auto-fit, minmax(150px, 1fr))' }}>
        <Field label="Tipo de cambio">
          <select value={type} onChange={(e) => setType(e.target.value as PriceRule['type'])}>
            <option value="pct">Aumentar %</option>
            <option value="pctDown">Bajar %</option>
            <option value="amount">Sumar monto fijo $</option>
          </select>
        </Field>
        <Field label={type === 'amount' ? 'Monto (ARS)' : 'Porcentaje'}>
          <input type="text" inputMode="decimal" value={value} onChange={(e) => setValue(e.target.value)} />
        </Field>
        <Field label="Redondeo">
          <select value={rounding} onChange={(e) => setRounding(Number(e.target.value) as PriceRule['rounding'])}>
            <option value={1}>A $1</option>
            <option value={10}>A $10</option>
            <option value={100}>A $100</option>
            <option value={500}>A $500</option>
          </select>
        </Field>
      </div>
      {error && (
        <div className="banner bad" role="alert">
          {error}
        </div>
      )}
      {preview && (
        <div className="tablewrap" style={{ maxHeight: 360, overflow: 'auto' }}>
          <table className="rt">
            <thead>
              <tr>
                <th>Incluir</th>
                <th>Producto</th>
                <th className="r">Actual</th>
                <th className="r">Nuevo</th>
                <th className="r">Dif.</th>
              </tr>
            </thead>
            <tbody>
              {preview.items.map((i) => {
                const on = !exclude.has(i.productId);
                const diff = ((i.toCents / i.fromCents - 1) * 100).toFixed(1);
                return (
                  <tr key={i.productId} style={{ opacity: on ? 1 : 0.45 }}>
                    <td data-label="Incluir">
                      <input type="checkbox" checked={on} onChange={() => toggle(i.productId)} aria-label={`Incluir ${i.name}`} />
                    </td>
                    <td data-label="Producto">
                      {i.name}
                      <div className="mono muted">{i.distributorName ?? i.sku}</div>
                    </td>
                    <td data-label="Actual" className="r num">
                      {formatARS(i.fromCents)}
                    </td>
                    <td data-label="Nuevo" className="r num">
                      <b>{formatARS(i.toCents)}</b>
                    </td>
                    <td data-label="Dif." className="r num" style={{ color: i.toCents >= i.fromCents ? 'var(--warn)' : 'var(--wa)' }}>
                      {i.toCents >= i.fromCents ? '+' : ''}
                      {diff}%
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      )}
      <div className="alert p-mute">
        Se modifican <b>{included.length}</b> de {preview?.items.length ?? 0} productos. El cambio queda en el historial con tu usuario.
      </div>
    </Modal>
  );
}

interface ImportResult {
  summary: { rows: number; create: number; update: number; skip: number; priceChanges: number; errors: number };
  plan: { sku: string; name: string; action: string; priceFrom: number | null; priceTo: number; newVariants: string[]; stockChanges: { variant: string; from: number; to: number }[] }[];
  errors: { line: number; message: string }[];
}

const SAMPLE = `sku,nombre,marca,categoria,precio,variante,cantidad
HIP-25-1L,Hipoclorito de sodio 2.5% 1 L,Tedequim,endodoncia,6500,1 L,24
HIP-25-1L,Hipoclorito de sodio 2.5% 1 L,Tedequim,endodoncia,6500,5 L,6
EYE-DES-100,Eyectores descartables,Bioseg,descartables,5200,Blanco,40
EYE-DES-100,Eyectores descartables,Bioseg,descartables,5200,Colores,25
BAR-TRI-50,Barbijo triple capa con elástico,Bioseg,descartables,4600,Celeste,30
`;

/** Carga de catálogo desde el CSV del distribuidor (7.7): vista previa con errores por renglón y después aplicar. */
export function ImportCsvModal({ distributors, onClose }: { distributors: Distributor[]; onClose: () => void }) {
  const qc = useQueryClient();
  const toast = useToast();
  const [distributorId, setDistributorId] = useState(distributors[0]?.id ?? '');
  const [mode, setMode] = useState<'actualizar' | 'precio' | 'omitir'>('actualizar');
  const [file, setFile] = useState<File | null>(null);
  const [hot, setHot] = useState(false);
  const [preview, setPreview] = useState<ImportResult | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const send = (step: 'preview' | 'apply') => {
    const form = new FormData();
    form.append('mode', mode);
    form.append('distributorId', distributorId);
    form.append('step', step);
    form.append('file', file!);
    return api<ImportResult>('/products/import-csv', { method: 'POST', body: form });
  };
  useEffect(() => {
    if (!file || !distributorId) return;
    setPreview(null);
    send('preview')
      .then((r) => (setPreview(r), setError(null)))
      .catch((e) => setError(errorText(e)));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [file, distributorId, mode]);

  const apply = async () => {
    setBusy(true);
    try {
      const r = await send('apply');
      await qc.invalidateQueries({ queryKey: ['products'] });
      await qc.invalidateQueries({ queryKey: ['distributors'] });
      toast(`Catálogo importado: ${r.summary.create} nuevos, ${r.summary.update} actualizados.`);
      onClose();
    } catch (e) {
      setError(errorText(e));
      setBusy(false);
    }
  };
  const onDrop = (e: DragEvent) => {
    e.preventDefault();
    setHot(false);
    const f = e.dataTransfer.files[0];
    if (f) setFile(f);
  };

  return (
    <Modal
      title="Cargar catálogo"
      onClose={onClose}
      wide
      footer={
        <>
          <button className="btn" type="button" onClick={() => setFile(new File([SAMPLE], 'lista-precios-ejemplo.csv', { type: 'text/csv' }))}>
            Usar CSV de ejemplo
          </button>
          <span style={{ flex: 1 }} />
          <button className="btn" type="button" onClick={onClose}>
            Cancelar
          </button>
          <button className="btn pri" onClick={() => void apply()} disabled={busy || !preview || preview.errors.length > 0} data-write>
            Importar catálogo 🔒
          </button>
        </>
      }
    >
      <div className="formgrid">
        <Field label="Distribuidor de la lista">
          <select value={distributorId} onChange={(e) => setDistributorId(e.target.value)}>
            {distributors.map((d) => (
              <option key={d.id} value={d.id}>
                {d.name}
              </option>
            ))}
          </select>
        </Field>
        <Field label="Productos que ya existen">
          <select value={mode} onChange={(e) => setMode(e.target.value as typeof mode)}>
            <option value="actualizar">Actualizar precio y stock</option>
            <option value="precio">Actualizar solo el precio</option>
            <option value="omitir">Dejarlos como están</option>
          </select>
        </Field>
      </div>
      <label
        className={`drop${hot ? ' hot' : ''}`}
        onDragOver={(e) => (e.preventDefault(), setHot(true))}
        onDragLeave={() => setHot(false)}
        onDrop={onDrop}
      >
        <b style={{ color: 'var(--ink)' }}>{file ? file.name : 'Arrastrá el CSV del distribuidor'}</b>
        <span>Columnas: sku, nombre, marca, categoria, precio, variante, cantidad (y opcionales costo, codigo_barras). Precios sin IVA.</span>
        <input type="file" accept=".csv,text/csv" className="sr-only" onChange={(e) => setFile(e.target.files?.[0] ?? null)} />
        <span className="btn sm">{file ? 'Elegir otro archivo' : 'Elegir archivo'}</span>
      </label>
      {mode === 'actualizar' && (
        <p className="sub" style={{ margin: 0 }}>
          La cantidad del archivo pasa a ser el stock de cada variante. Cada cambio queda como ajuste en los movimientos.
        </p>
      )}
      {error && (
        <div className="banner bad" role="alert">
          {error}
        </div>
      )}
      {preview && (
        <>
          <div className="row">
            <span className="pill p-ok">{preview.summary.create} nuevos</span>
            <span className="pill p-info">{preview.summary.update} a actualizar</span>
            <span className="pill p-mute">{preview.summary.skip} sin cambios</span>
            {preview.summary.errors > 0 && <span className="pill p-bad">{preview.summary.errors} errores</span>}
          </div>
          {preview.errors.length > 0 && (
            <div className="banner bad" role="alert" style={{ display: 'block' }}>
              Corregí estos renglones y volvé a subir el archivo. No se importa nada mientras haya errores.
              <ul style={{ margin: '6px 0 0', paddingLeft: 18, fontWeight: 400 }}>
                {preview.errors.slice(0, 20).map((e, i) => (
                  <li key={i}>
                    Renglón {e.line}: {e.message}
                  </li>
                ))}
              </ul>
            </div>
          )}
          <div className="tablewrap" style={{ maxHeight: 320, overflow: 'auto' }}>
            <table className="rt">
              <thead>
                <tr>
                  <th>Producto</th>
                  <th>Acción</th>
                  <th className="r">Precio</th>
                  <th>Stock</th>
                </tr>
              </thead>
              <tbody>
                {preview.plan.map((p) => (
                  <tr key={p.sku}>
                    <td data-label="Producto">
                      {p.name}
                      <div className="mono muted">{p.sku}</div>
                    </td>
                    <td data-label="Acción">{{ crear: 'Nuevo', actualizar: 'Actualizar', omitir: 'Se deja igual', sin_cambios: 'Sin cambios' }[p.action] ?? p.action}</td>
                    <td data-label="Precio" className="r num">
                      {p.priceFrom !== null && p.priceFrom !== p.priceTo && <s className="muted">{formatARS(p.priceFrom)} </s>}
                      {formatARS(p.priceTo)}
                    </td>
                    <td data-label="Stock">
                      {p.stockChanges.map((s) => `${s.variant}: ${s.from} → ${s.to}`).join(' · ') || '—'}
                      {p.newVariants.length > 0 && <div className="sub2">Variantes nuevas: {p.newVariants.join(', ')}</div>}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </>
      )}
    </Modal>
  );
}
