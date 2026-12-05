import { useQueryClient } from '@tanstack/react-query';
import { useState, type KeyboardEvent } from 'react';
import { SectionHeader } from '../../app/Layout';
import { SETTINGS_TABS } from '../../app/nav';
import { errorText, Field, useToast } from '../../components/ui';
import { api } from '../../lib/api';
import { useCatalogLists, type CatalogLists } from '../inventory/api';
import { SettingsNotice } from './BusinessPage';
import { SettingsCard, useSectionForm, useSettings, type Settings } from './common';

/** 7.11 Configuración → Inventario. */
export function InventoryPage() {
  const { data } = useSettings();
  return (
    <>
      <SectionHeader title="Configuración" sub="Listas del catálogo, mínimos, stock estricto y lector de códigos." tabs={SETTINGS_TABS} />
      <SettingsNotice />
      <div className="stack">
        {(['categories', 'brands', 'units'] as const).map((list) => (
          <ListCard key={list} list={list} />
        ))}
        {data && <InventoryCard s={data} />}
      </div>
    </>
  );
}

const LIST_TITLES: Record<keyof CatalogLists, [string, string]> = {
  categories: ['Categorías', 'categoría'],
  brands: ['Marcas', 'marca'],
  units: ['Unidades de venta', 'unidad'],
};

/** Agregar, renombrar o fusionar (si el nombre nuevo ya existe). No se quita una que esté en uso. */
function ListCard({ list }: { list: keyof CatalogLists }) {
  const qc = useQueryClient();
  const toast = useToast();
  const lists = useCatalogLists();
  const [name, setName] = useState('');
  const [renaming, setRenaming] = useState<{ from: string; to: string } | null>(null);
  const [error, setError] = useState<string | null>(null);
  const items = lists.data?.[list] ?? [];
  const [title, one] = LIST_TITLES[list];
  const run = async (fn: () => Promise<unknown>, msg: string) => {
    setError(null);
    try {
      await fn();
      await qc.invalidateQueries({ queryKey: ['catalog-lists'] });
      await qc.invalidateQueries({ queryKey: ['products'] });
      toast(msg);
      return true;
    } catch (e) {
      setError(errorText(e));
      return false;
    }
  };
  const add = () => name.trim() && void run(() => api(`/catalog-lists/${list}`, { method: 'POST', body: { name: name.trim() } }), `Se agregó "${name.trim()}"`).then((ok) => ok && setName(''));
  const rename = async () => {
    if (!renaming || !renaming.to.trim()) return;
    const merge = items.some((i) => i.name === renaming.to.trim());
    if (merge && !confirm(`"${renaming.to.trim()}" ya existe: se van a fusionar y los productos de "${renaming.from}" pasan a "${renaming.to.trim()}". ¿Seguimos?`)) return;
    if (await run(() => api(`/catalog-lists/${list}`, { method: 'PATCH', body: { from: renaming.from, to: renaming.to.trim() } }), merge ? 'Fusionadas' : 'Renombrada')) setRenaming(null);
  };
  return (
    <SettingsCard title={title} historyOf={undefined} error={error} hideSave>
      <div className="row" style={{ alignItems: 'end' }}>
        <Field label={`Nueva ${one}`}>
          <input type="text" value={name} onChange={(e) => setName(e.target.value)} onKeyDown={(e: KeyboardEvent) => e.key === 'Enter' && (e.preventDefault(), add())} />
        </Field>
        <button type="button" className="btn" onClick={add} disabled={!name.trim()} data-write>
          Agregar
        </button>
      </div>
      <div className="tablewrap">
        <table className="rt">
          <tbody>
            {items.map((i) => (
              <tr key={i.name}>
                <td data-label={one[0]!.toUpperCase() + one.slice(1)}>
                  {renaming?.from === i.name ? (
                    <input
                      type="text"
                      value={renaming.to}
                      autoFocus
                      aria-label={`Nuevo nombre para ${i.name}`}
                      onChange={(e) => setRenaming({ from: i.name, to: e.target.value })}
                      onKeyDown={(e) => e.key === 'Enter' && (e.preventDefault(), void rename())}
                    />
                  ) : (
                    i.name
                  )}
                </td>
                <td data-label="Productos" className="r num">
                  {i.products}
                </td>
                <td className="r">
                  <div className="row" style={{ justifyContent: 'flex-end' }}>
                    {renaming?.from === i.name ? (
                      <>
                        <button type="button" className="btn sm pri" onClick={() => void rename()} data-write>
                          Guardar
                        </button>
                        <button type="button" className="btn sm" onClick={() => setRenaming(null)}>
                          Cancelar
                        </button>
                      </>
                    ) : (
                      <>
                        <button type="button" className="btn sm" onClick={() => setRenaming({ from: i.name, to: i.name })} data-write>
                          Renombrar o fusionar
                        </button>
                        <button
                          type="button"
                          className="btn sm danger"
                          disabled={i.products > 0}
                          title={i.products > 0 ? 'Está en uso: renombrala o fusionala' : undefined}
                          onClick={() => void run(() => api(`/catalog-lists/${list}/${encodeURIComponent(i.name)}`, { method: 'DELETE' }), `Se quitó "${i.name}"`)}
                          data-write
                        >
                          Quitar
                        </button>
                      </>
                    )}
                  </div>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </SettingsCard>
  );
}

function InventoryCard({ s }: { s: Settings }) {
  const f = useSectionForm('inventory', s.inventory);
  const v = f.value!;
  const [test, setTest] = useState('');
  return (
    <SettingsCard title="Stock y lector de códigos" historyOf="inventory" onSubmit={f.save} saving={f.saving} error={f.error} dirty={f.isDirty} onReset={f.reset}>
      <div className="formgrid">
        <Field label="Mínimo por defecto para variantes nuevas">
          <input type="number" inputMode="numeric" min={0} value={v.defaultMinPerVariant} onChange={(e) => f.set('defaultMinPerVariant', Number(e.target.value))} />
        </Field>
        <Field label="Factor de reposición por defecto" hint="Sugerido = mínimo × factor − stock − en camino (Etapa 7).">
          <input type="number" inputMode="decimal" min={1} max={3} step={0.5} value={v.replenishmentFactor} onChange={(e) => f.set('replenishmentFactor', Number(e.target.value))} />
        </Field>
        <label className="check full">
          <input type="checkbox" checked={v.strictStock} onChange={(e) => f.set('strictStock', e.target.checked)} />
          Stock estricto: no vender ni confirmar pedidos sin stock
        </label>
        <Field label="Tecla final del lector">
          <select value={v.barcodeScanner.suffix} onChange={(e) => f.set('barcodeScanner', { ...v.barcodeScanner, suffix: e.target.value as 'Enter' | 'Tab' })}>
            <option value="Enter">Enter</option>
            <option value="Tab">Tab</option>
          </select>
        </Field>
        <Field label="Largo mínimo del código">
          <input type="number" inputMode="numeric" min={4} max={20} value={v.barcodeScanner.minLength} onChange={(e) => f.set('barcodeScanner', { ...v.barcodeScanner, minLength: Number(e.target.value) })} />
        </Field>
        <Field label="Prueba de lectura" hint="Hacé foco acá y pasá un código por el lector." className="full">
          <input
            type="text"
            inputMode="numeric"
            onKeyDown={(e) => {
              if (e.key === v.barcodeScanner.suffix) {
                e.preventDefault();
                const code = e.currentTarget.value;
                setTest(code.length >= v.barcodeScanner.minLength ? `Leído: ${code} (${code.length} caracteres)` : `Muy corto: ${code.length} caracteres`);
                e.currentTarget.value = '';
              }
            }}
          />
        </Field>
        {test && <div className="alert p-info full">{test}</div>}
      </div>
    </SettingsCard>
  );
}
