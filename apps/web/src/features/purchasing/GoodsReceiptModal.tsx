import { formatARS, GOODS_DOC_TYPES } from '@ned/shared';
import { useQuery } from '@tanstack/react-query';
import { useDeferredValue, useState, type ChangeEvent } from 'react';
import { errorText, Field, Modal, useToast } from '../../components/ui';
import { api, ApiError } from '../../lib/api';
import { toWebp } from '../../lib/images';
import { useDistributors } from '../inventory/api';
import type { LookupHit } from '../price-lookup/PriceLookup';
import { usePurchaseOrders, usePurchasingRefresh, type GoodsReceipt, type Proposal, type ProposalLine } from './api';

const pesos = (c: number | null) => (c === null ? '' : String(c / 100).replace('.', ','));
const toCents = (s: string) => {
  if (!s.trim()) return null;
  const n = Number(s.replace(/\./g, '').replace(',', '.'));
  return Number.isFinite(n) && n >= 0 ? Math.round(n * 100) : null;
};
const MATCH: Record<NonNullable<ProposalLine['match']>, string> = { codigo: 'Código conocido', sku: 'Por SKU', barcode: 'Por código de barras', texto: 'Por descripción: revisá' };
const blankLine = (): ProposalLine => ({ supplierCode: '', description: '', qty: 1, unitCostCents: null, productId: null, variantId: null, productName: null, sku: null, variantName: null, variants: [], match: null });
const emptyProposal = (distributorId: string | null): Proposal => ({
  fileId: null,
  fileUrl: null,
  supplierName: null,
  cuit: null,
  distributorId,
  docType: 'Remito',
  docNumber: '',
  docDate: '',
  lines: [blankLine()],
  openPurchaseOrders: [],
  suggestedPurchaseOrderId: null,
  duplicateOf: null,
});

/**
 * 7.7 Ingreso de mercadería desde la foto o el PDF del comprobante del proveedor (o a mano). La lectura con IA
 * arma una propuesta: la persona revisa (los renglones sin asignar se resaltan), corrige y confirma.
 */
export function GoodsReceiptModal({ distributorId, purchaseOrderId, onClose, onDone }: { distributorId?: string; purchaseOrderId?: string; onClose: () => void; onDone?: (r: GoodsReceipt) => void }) {
  const toast = useToast();
  const refresh = usePurchasingRefresh();
  const distributors = useDistributors().data ?? [];
  const [stage, setStage] = useState<'pick' | 'reading' | 'review'>('pick');
  const [p, setP] = useState<Proposal | null>(null);
  const [poId, setPoId] = useState<string>(purchaseOrderId ?? '');
  const [error, setError] = useState<string | null>(null);
  const [duplicate, setDuplicate] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [key, setKey] = useState(() => crypto.randomUUID());
  const openPos = usePurchaseOrders({ status: 'abiertos', distributorId: p?.distributorId ?? undefined }, !!p?.distributorId).data ?? [];

  const read = async (e: ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    e.target.value = '';
    if (!file) return;
    setError(null);
    setStage('reading');
    try {
      // 12.4.6: la foto se achica en el navegador (~2 MB); el PDF va como está.
      const body = new FormData();
      if (file.type === 'application/pdf') body.append('file', file, file.name);
      else body.append('file', await toWebp(file, 2200, 0.85), 'comprobante.webp');
      const r = await api<Proposal>('/goods-receipts/extract', { method: 'POST', body });
      setP({ ...r, distributorId: r.distributorId ?? distributorId ?? null });
      setPoId(purchaseOrderId ?? r.suggestedPurchaseOrderId ?? '');
      setStage('review');
    } catch (err) {
      setError(errorText(err));
      setStage('pick');
    }
  };
  const manual = () => {
    setP(emptyProposal(distributorId ?? null));
    setStage('review');
  };

  const setLine = (i: number, patch: Partial<ProposalLine>) => setP((cur) => (cur ? { ...cur, lines: cur.lines.map((l, k) => (k === i ? { ...l, ...patch } : l)) } : cur));
  const missing = p?.lines.filter((l) => !l.variantId).length ?? 0;
  const confirm = async (force = false) => {
    if (!p) return;
    setBusy(true);
    setError(null);
    try {
      const r = await api<GoodsReceipt>('/goods-receipts', {
        method: 'POST',
        headers: { 'Idempotency-Key': key },
        body: {
          distributorId: p.distributorId,
          docType: p.docType,
          docNumber: p.docNumber.trim(),
          docDate: p.docDate,
          purchaseOrderId: poId || null,
          fileId: p.fileId,
          extractedBy: p.fileId ? 'ia' : 'manual',
          lines: p.lines.map((l) => ({ supplierCode: l.supplierCode.trim(), description: l.description.trim(), productId: l.productId, variantId: l.variantId, qty: l.qty, unitCostCents: l.unitCostCents })),
          ...(force && { force: true }),
        },
      });
      await refresh();
      toast(`${r.number} ingresado · ${r.units} unidades${r.purchaseOrder ? ` · ${r.purchaseOrder.number} ${r.purchaseOrder.status === 'recibido' ? 'recibido completo' : 'recibido en parte'}` : ''}`);
      onDone?.(r);
      onClose();
    } catch (err) {
      setKey(crypto.randomUUID());
      if (err instanceof ApiError && err.code === 'DUPLICATE') setDuplicate(err.message);
      else setError(errorText(err));
    } finally {
      setBusy(false);
    }
  };

  return (
    <Modal
      title="Cargar mercadería"
      onClose={onClose}
      wide
      footer={
        stage === 'review' ? (
          <>
            <button className="btn" type="button" onClick={onClose}>
              Cancelar
            </button>
            <button className="btn pri" type="button" disabled={busy || missing > 0 || !p?.distributorId || !p.lines.length} onClick={() => confirm()} data-write>
              {missing > 0 ? `Asigná ${missing} renglón${missing > 1 ? 'es' : ''}` : 'Confirmar ingreso'}
            </button>
          </>
        ) : undefined
      }
    >
      {stage !== 'review' && (
        <div className="stack">
          <p className="sub" style={{ marginTop: 0 }}>
            Sacale una foto al remito, la factura o la boleta del proveedor (o subí el PDF). Se leen los renglones y los revisás antes de confirmar.
          </p>
          {stage === 'reading' ? (
            <div className="banner info" role="status">
              Leyendo el comprobante…
            </div>
          ) : (
            <div className="row" style={{ gap: 8 }}>
              <label className="btn pri">
                Sacar foto
                <input type="file" accept="image/*" capture="environment" hidden onChange={read} aria-label="Sacar foto del comprobante" />
              </label>
              <label className="btn">
                Elegir foto o PDF
                <input type="file" accept="image/*,application/pdf" hidden onChange={read} aria-label="Archivo del comprobante" />
              </label>
              <button type="button" className="btn" onClick={manual}>
                Cargar a mano
              </button>
            </div>
          )}
          {error && (
            <div className="banner bad" role="alert">
              {error}
            </div>
          )}
        </div>
      )}

      {stage === 'review' && p && (
        <div className="stack">
          {p.fileId && (
            <div className="banner info" style={{ margin: 0 }}>
              Leído del comprobante{p.supplierName ? ` de ${p.supplierName}` : ''}
              {p.cuit ? ` (CUIT ${p.cuit})` : ''}. Revisá cada renglón antes de confirmar.
              {p.fileUrl && (
                <a href={p.fileUrl} target="_blank" rel="noreferrer" style={{ marginLeft: 6 }}>
                  Ver archivo
                </a>
              )}
            </div>
          )}
          {p.duplicateOf && (
            <div className="banner warn" style={{ margin: 0 }}>
              Este comprobante ya se ingresó ({p.duplicateOf}).
            </div>
          )}
          <div className="formgrid">
            <Field label="Distribuidor">
              <select value={p.distributorId ?? ''} onChange={(e) => (setP({ ...p, distributorId: e.target.value || null }), setPoId(''))}>
                <option value="">Elegí el distribuidor</option>
                {distributors.map((d) => (
                  <option key={d.id} value={d.id}>
                    {d.name}
                  </option>
                ))}
              </select>
            </Field>
            <Field label="Comprobante">
              <select value={p.docType} onChange={(e) => setP({ ...p, docType: e.target.value })}>
                {GOODS_DOC_TYPES.map((t) => (
                  <option key={t}>{t}</option>
                ))}
              </select>
            </Field>
            <Field label="Número">
              <input value={p.docNumber} onChange={(e) => setP({ ...p, docNumber: e.target.value })} placeholder="0001-00012345" />
            </Field>
            <Field label="Fecha">
              <input type="date" value={p.docDate} onChange={(e) => setP({ ...p, docDate: e.target.value })} />
            </Field>
            <Field label="Pedido a distribuidor" className="full">
              <select value={poId} onChange={(e) => setPoId(e.target.value)}>
                <option value="">Sin vincular</option>
                {openPos.map((o) => (
                  <option key={o.id} value={o.id}>
                    {o.number} · {o.pending} u. pendientes
                  </option>
                ))}
              </select>
            </Field>
          </div>

          <div className="stack" role="list" aria-label="Renglones del ingreso" style={{ gap: 8 }}>
            {p.lines.map((l, i) => (
              <ReceiptLine key={i} i={i} l={l} onChange={(patch) => setLine(i, patch)} onRemove={() => setP({ ...p, lines: p.lines.filter((_, k) => k !== i) })} />
            ))}
          </div>
          <button type="button" className="btn sm" style={{ alignSelf: 'flex-start' }} onClick={() => setP({ ...p, lines: [...p.lines, blankLine()] })}>
            Agregar renglón
          </button>
          <p className="sub2" style={{ margin: 0 }}>
            {p.lines.reduce((a, l) => a + l.qty, 0)} unidades en {p.lines.length} renglón{p.lines.length === 1 ? '' : 'es'}
            {missing > 0 && ` · ${missing} sin asignar`}
          </p>
          {duplicate && (
            <div className="banner warn" role="alert" style={{ margin: 0, flexDirection: 'column', alignItems: 'stretch' }}>
              <span>{duplicate}</span>
              <button className="btn sm" onClick={() => confirm(true)} disabled={busy} data-write>
                Confirmar igual
              </button>
            </div>
          )}
          {error && (
            <div className="banner bad" role="alert" style={{ margin: 0 }}>
              {error}
            </div>
          )}
        </div>
      )}
    </Modal>
  );
}

function ReceiptLine({ i, l, onChange, onRemove }: { i: number; l: ProposalLine; onChange: (p: Partial<ProposalLine>) => void; onRemove: () => void }) {
  const [picking, setPicking] = useState(false);
  const unassigned = !l.variantId;
  return (
    <div className={`panel recline${unassigned ? ' unassigned' : ''}`} role="listitem" aria-label={`Renglón ${i + 1}${unassigned ? ' sin asignar' : ''}`}>
      <div className="panel-b stack" style={{ gap: 8 }}>
        <div className="row" style={{ justifyContent: 'space-between', gap: 8 }}>
          <span className="sub2" style={{ minWidth: 0 }}>
            {l.supplierCode && <span className="mono">{l.supplierCode} · </span>}
            {l.description || 'Renglón nuevo'}
          </span>
          <button type="button" className="btn sm" onClick={onRemove} aria-label={`Quitar renglón ${i + 1}`}>
            ✕
          </button>
        </div>
        <div className="row" style={{ gap: 8, alignItems: 'center' }}>
          {l.productId ? (
            <span>
              <b>{l.productName}</b> <span className="mono muted">{l.sku}</span>
            </span>
          ) : (
            <span className="pill p-warn">Sin asignar</span>
          )}
          {l.match && <span className={`pill ${l.match === 'texto' ? 'p-warn' : 'p-ok'}`}>{MATCH[l.match]}</span>}
          <button type="button" className="btn sm" onClick={() => setPicking((x) => !x)} aria-expanded={picking}>
            {l.productId ? 'Cambiar producto' : 'Asignar producto'}
          </button>
        </div>
        {picking && (
          <ProductPick
            initial={l.description}
            onPick={(h) => {
              onChange({ productId: h.productId, variantId: h.variantId, productName: h.name, sku: h.sku, variantName: h.variant, variants: [{ id: h.variantId, name: h.variant }], match: null });
              setPicking(false);
            }}
          />
        )}
        <div className="formgrid">
          {l.productId && l.variants.length > 1 && (
            <Field label="Variante">
              <select value={l.variantId ?? ''} onChange={(e) => onChange({ variantId: e.target.value || null, variantName: l.variants.find((v) => v.id === e.target.value)?.name ?? null })} aria-invalid={!l.variantId}>
                <option value="">Elegí la variante</option>
                {l.variants.map((v) => (
                  <option key={v.id} value={v.id}>
                    {v.name}
                  </option>
                ))}
              </select>
            </Field>
          )}
          <Field label="Cantidad">
            <input inputMode="numeric" value={l.qty} onChange={(e) => onChange({ qty: Math.max(1, Number(e.target.value.replace(/\D/g, '')) || 1) })} aria-label={`Cantidad del renglón ${i + 1}`} />
          </Field>
          <Field label="Costo unit. sin IVA (ARS)" hint={l.unitCostCents !== null ? formatARS(l.unitCostCents) : 'Sin costo: no cambia el último costo'}>
            <input inputMode="decimal" defaultValue={pesos(l.unitCostCents)} key={`${i}-${l.unitCostCents}`} onBlur={(e) => onChange({ unitCostCents: toCents(e.target.value) })} />
          </Field>
          {!l.supplierCode && !l.description && (
            <Field label="Descripción (opcional)">
              <input value={l.description} onChange={(e) => onChange({ description: e.target.value })} />
            </Field>
          )}
        </div>
      </div>
    </div>
  );
}

/** Buscador del catálogo para asignar un renglón (mismo endpoint que Consultar precio). */
function ProductPick({ initial, onPick }: { initial: string; onPick: (h: LookupHit) => void }) {
  const [q, setQ] = useState(initial.split(/\s+/).slice(0, 2).join(' '));
  const term = useDeferredValue(q.trim());
  const hits = useQuery({ queryKey: ['price-lookup', term], queryFn: () => api<LookupHit[]>(`/price-lookup?q=${encodeURIComponent(term)}`), enabled: term.length >= 2 }).data ?? [];
  return (
    <div className="picker panel">
      <div style={{ padding: 8 }}>
        <input type="search" aria-label="Buscar producto del catálogo" value={q} onChange={(e) => setQ(e.target.value)} placeholder="Nombre, SKU o código" autoFocus />
      </div>
      <div className="results">
        {hits.slice(0, 8).map((h) => (
          <button key={h.variantId} type="button" onClick={() => onPick(h)} aria-label={`Asignar ${h.name} ${h.variant}`}>
            <span>
              {h.name} — <b>{h.variant}</b>
            </span>
            <span className="mono muted">{h.sku}</span>
          </button>
        ))}
        {term.length >= 2 && hits.length === 0 && <p className="muted" style={{ margin: 0, padding: '8px 12px' }}>Sin coincidencias.</p>}
      </div>
    </div>
  );
}
