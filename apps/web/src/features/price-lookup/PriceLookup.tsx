import { formatARS } from '@ned/shared';
import { useQuery } from '@tanstack/react-query';
import { createContext, useCallback, useContext, useDeferredValue, useEffect, useState, type ReactNode } from 'react';
import { useAuth } from '../../app/auth';
import { CameraScanner } from '../../components/CameraScanner';
import { Empty, Modal } from '../../components/ui';
import { api } from '../../lib/api';

interface Hit {
  productId: string;
  variantId: string;
  sku: string;
  name: string;
  brand: string;
  unit: string;
  variant: string;
  barcode: string;
  stock: number;
  minStock: number;
  priceCents: number;
  priceWithVatCents: number;
  thumbUrl: string | null;
}

const Ctx = createContext<() => void>(() => {});
/** Abre la consulta de precio desde cualquier pantalla. */
export const usePriceLookup = () => useContext(Ctx);

export type LookupHit = Hit;
type AddFn = ((h: Hit) => void) | null;
const AddCtx = createContext<(fn: AddFn) => void>(() => {});
/** 7.6: en mostrador, la consulta permite "Agregar a la venta". La pantalla registra a dónde se agrega. */
export function useAddFromLookup(fn: AddFn) {
  const set = useContext(AddCtx);
  useEffect(() => {
    set(fn);
    return () => set(null);
  }, [fn, set]);
}

/** 7.6 Consultar precio: botón del menú y tecla F2 en escritorio, lupa en celular. No modifica lo que está en curso. */
export function PriceLookupProvider({ children }: { children: ReactNode }) {
  const { status, locked } = useAuth();
  const [open, setOpen] = useState(false);
  const [add, setAdd] = useState<{ fn: AddFn }>({ fn: null });
  const registerAdd = useCallback((fn: AddFn) => setAdd({ fn }), []);
  const show = useCallback(() => setOpen(true), []);
  useEffect(() => {
    if (status !== 'authed' || locked) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'F2') {
        e.preventDefault();
        setOpen(true);
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [status, locked]);
  return (
    <Ctx.Provider value={show}>
      <AddCtx.Provider value={registerAdd}>
        {children}
        {open && <PriceLookupModal onClose={() => setOpen(false)} onAdd={add.fn} />}
      </AddCtx.Provider>
    </Ctx.Provider>
  );
}

function PriceLookupModal({ onClose, onAdd }: { onClose: () => void; onAdd: AddFn }) {
  const [q, setQ] = useState('');
  const [scan, setScan] = useState(false);
  const term = useDeferredValue(q.trim());
  const results = useQuery({
    queryKey: ['price-lookup', term],
    queryFn: () => api<Hit[]>(`/price-lookup?q=${encodeURIComponent(term)}`),
    enabled: term.length >= 2,
    staleTime: 10_000,
  });
  const onCode = useCallback((code: string) => {
    setScan(false);
    setQ(code);
  }, []);
  const hasCamera = typeof navigator !== 'undefined' && !!navigator.mediaDevices?.getUserMedia;

  return (
    <Modal title="Consultar precio" onClose={onClose} wide>
      <div className="row" style={{ flexWrap: 'nowrap' }}>
        <input
          type="search"
          aria-label="Buscar producto"
          placeholder="Nombre, SKU, marca o código de barras"
          value={q}
          onChange={(e) => setQ(e.target.value)}
          autoFocus
          enterKeyHint="search"
          style={{ flex: 1 }}
        />
        {hasCamera && (
          <button type="button" className="btn" onClick={() => setScan((s) => !s)} aria-pressed={scan}>
            {scan ? 'Cerrar cámara' : 'Escanear'}
          </button>
        )}
      </div>
      {scan && <CameraScanner onCode={onCode} />}
      {term.length < 2 ? (
        <p className="muted">Escribí al menos 2 letras, o pasá el código por el lector.</p>
      ) : results.data?.length === 0 ? (
        <Empty title="Sin coincidencias" />
      ) : (
        <div className="tablewrap">
          <table className="rt">
            <thead>
              <tr>
                <th>Producto</th>
                <th>Variante</th>
                <th className="r">Stock</th>
                <th className="r">Precio lista</th>
                <th className="r">Con IVA</th>
                {onAdd && <th />}
              </tr>
            </thead>
            <tbody>
              {results.data?.map((h) => (
                <tr key={h.variantId}>
                  <td data-label="Producto" className="full">
                    {h.name}
                    <div className="mono muted">
                      {h.sku}
                      {h.barcode && ` · ${h.barcode}`}
                    </div>
                  </td>
                  <td data-label="Variante">{h.variant}</td>
                  <td data-label="Stock" className="r">
                    <span className={`pill ${h.stock === 0 ? 'p-bad' : h.stock < h.minStock ? 'p-warn' : 'p-ok'}`} title={`Mínimo ${h.minStock}`}>
                      {h.stock}
                    </span>
                    <span className="sub2"> mín. {h.minStock}</span>
                  </td>
                  <td data-label="Precio lista" className="r num">
                    <b>{formatARS(h.priceCents)}</b>
                  </td>
                  <td data-label="Con IVA" className="r num muted">
                    {formatARS(h.priceWithVatCents)}
                  </td>
                  {onAdd && (
                    <td className="r full">
                      <button className="btn sm pri" disabled={h.stock === 0} onClick={() => (onAdd(h), onClose())} aria-label={`Agregar ${h.name} ${h.variant} a la venta`}>
                        Agregar a la venta
                      </button>
                    </td>
                  )}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </Modal>
  );
}
