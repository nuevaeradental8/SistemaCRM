import { Injectable } from '@nestjs/common';
import { InjectConnection, InjectModel } from '@nestjs/mongoose';
import { gtinValid, normalizeSearch, parseARS, skuSchema } from '@ned/shared';
import { Types, type Connection, type Model } from 'mongoose';
import { op } from '../../common/db';
import { AppError, notFound } from '../../common/errors';
import { withTransaction } from '../../common/transaction';
import { AuditService, type Actor } from '../audit/audit.service';
import { SettingsService } from '../settings/settings.service';
import { CatalogService } from './catalog';
import type { DistributorDoc, ProductDoc, VariantDoc } from './models';
import { searchTextOf } from './products.service';
import { applyStock } from './stock';

// Carga de catálogo desde el CSV del distribuidor (7.7).
// Formato: sku, nombre, marca, categoria, precio, variante, cantidad [, costo, codigo_barras].
// TODO(confirmar): formato real de las listas que mandan los distribuidores (15.13). Si cada uno manda otro formato,
// se suma un paso para mapear columnas por distribuidor.

export type ImportMode = 'actualizar' | 'precio' | 'omitir';
const MAX_ROWS = 5000;

/** Texto del archivo: UTF-8 si es válido; si no, Latin-1 (el CSV que exporta Excel en Argentina). */
export function decodeCsv(buf: Buffer): string {
  let text: string;
  try {
    text = new TextDecoder('utf-8', { fatal: true }).decode(buf);
  } catch {
    text = new TextDecoder('latin1').decode(buf);
  }
  return text.replace(/^\uFEFF/, '');
}

/** CSV con comillas, separador `,` o `;` (se detecta en el encabezado). */
export function parseCsv(text: string): string[][] {
  const firstLine = text.split(/\r?\n/, 1)[0] ?? '';
  const sep = (firstLine.match(/;/g)?.length ?? 0) > (firstLine.match(/,/g)?.length ?? 0) ? ';' : ',';
  const rows: string[][] = [];
  let row: string[] = [];
  let field = '';
  let quoted = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i]!;
    if (quoted) {
      if (ch === '"' && text[i + 1] === '"') {
        field += '"';
        i++;
      } else if (ch === '"') quoted = false;
      else field += ch;
    } else if (ch === '"' && field === '') quoted = true;
    else if (ch === sep) {
      row.push(field);
      field = '';
    } else if (ch === '\n' || ch === '\r') {
      if (ch === '\r' && text[i + 1] === '\n') i++;
      row.push(field);
      if (row.some((c) => c.trim() !== '')) rows.push(row);
      row = [];
      field = '';
    } else field += ch;
  }
  row.push(field);
  if (row.some((c) => c.trim() !== '')) rows.push(row);
  return rows;
}

const HEADERS: Record<string, string[]> = {
  sku: ['sku', 'codigo', 'cod'],
  name: ['nombre', 'descripcion', 'producto'],
  brand: ['marca'],
  category: ['categoria', 'rubro'],
  price: ['precio', 'precio_lista', 'precio lista'],
  variant: ['variante'],
  qty: ['cantidad', 'stock'],
  cost: ['costo', 'costo_unitario'],
  barcode: ['codigo_barras', 'codigo de barras', 'ean', 'barcode'],
};

export interface CatalogRow {
  line: number;
  sku: string;
  name: string;
  brand: string;
  category: string;
  priceCents: number;
  variant: string;
  qty: number | null;
  costCents: number | null;
  barcode: string;
}

export function readCatalog(text: string): { rows: CatalogRow[]; errors: { line: number; message: string }[] } {
  const table = parseCsv(text);
  const errors: { line: number; message: string }[] = [];
  if (table.length < 2) return { rows: [], errors: [{ line: 1, message: 'El archivo está vacío o no tiene renglones' }] };
  if (table.length - 1 > MAX_ROWS) return { rows: [], errors: [{ line: 1, message: `El archivo tiene más de ${MAX_ROWS} renglones` }] };
  const header = table[0]!.map((h) => normalizeSearch(h).replace(/\s+/g, ' '));
  const col = Object.fromEntries(Object.entries(HEADERS).map(([k, names]) => [k, header.findIndex((h) => names.includes(h))]));
  for (const k of ['sku', 'price']) {
    if (col[k] === -1) errors.push({ line: 1, message: `Falta la columna "${HEADERS[k]![0]}"` });
  }
  if (errors.length) return { rows: [], errors };

  const rows: CatalogRow[] = [];
  table.slice(1).forEach((cells, i) => {
    const line = i + 2;
    const get = (k: string) => (col[k]! >= 0 ? (cells[col[k]!] ?? '').trim() : '');
    const sku = skuSchema.safeParse(get('sku'));
    if (!sku.success) return errors.push({ line, message: `SKU inválido: "${get('sku')}"` });
    const priceCents = parseARS(get('price'));
    if (priceCents === null || priceCents <= 0) return errors.push({ line, message: `Precio inválido: "${get('price')}"` });
    const qtyText = get('qty');
    const qty = qtyText === '' ? null : Number(qtyText.replace(/\./g, ''));
    if (qty !== null && (!Number.isInteger(qty) || qty < 0)) return errors.push({ line, message: `Cantidad inválida: "${qtyText}"` });
    const costText = get('cost');
    const costCents = costText === '' ? null : parseARS(costText);
    if (costText !== '' && (costCents === null || costCents < 0)) return errors.push({ line, message: `Costo inválido: "${costText}"` });
    const barcode = get('barcode');
    if (barcode && !gtinValid(barcode)) return errors.push({ line, message: `Código de barras inválido: "${barcode}"` });
    rows.push({ line, sku: sku.data, name: get('name'), brand: get('brand'), category: get('category').toLowerCase(), priceCents, variant: get('variant') || 'Único', qty, costCents, barcode });
  });
  return { rows, errors };
}

export interface ImportPlanItem {
  sku: string;
  name: string;
  action: 'crear' | 'actualizar' | 'omitir' | 'sin_cambios';
  priceFrom: number | null;
  priceTo: number;
  newVariants: string[];
  stockChanges: { variant: string; from: number; to: number }[];
}

@Injectable()
export class ImportCsvService {
  constructor(
    @InjectModel('Product') private readonly products: Model<ProductDoc>,
    @InjectModel('Distributor') private readonly distributors: Model<DistributorDoc>,
    @InjectModel('Barcode') private readonly barcodes: Model<{ _id: string; productId: Types.ObjectId; variantId: Types.ObjectId }>,
    @InjectModel('PriceChange') private readonly priceChanges: Model<Record<string, unknown>>,
    @InjectConnection() private readonly conn: Connection,
    private readonly audit: AuditService,
    private readonly catalog: CatalogService,
    private readonly settings: SettingsService,
  ) {}

  /** Vista previa (no escribe nada) o aplicación, todo o nada. */
  async run(buf: Buffer, opts: { mode: ImportMode; distributorId: string; apply: boolean }, actor: Actor) {
    const distributor = Types.ObjectId.isValid(opts.distributorId) ? await this.distributors.findById(opts.distributorId).lean() : null;
    if (!distributor) throw notFound('Elegí el distribuidor de la lista');
    const { rows, errors } = readCatalog(decodeCsv(buf));

    // Agrupa por SKU y valida consistencia.
    const groups = new Map<string, CatalogRow[]>();
    for (const r of rows) groups.set(r.sku, [...(groups.get(r.sku) ?? []), r]);
    for (const [sku, g] of groups) {
      if (new Set(g.map((r) => r.priceCents)).size > 1) errors.push({ line: g[1]!.line, message: `El SKU ${sku} tiene precios distintos en sus renglones` });
      const names = g.map((r) => r.variant.toLowerCase());
      if (new Set(names).size !== names.length) errors.push({ line: g[0]!.line, message: `El SKU ${sku} repite una variante` });
    }
    const existing = new Map((await this.products.find({ sku: op({ $in: [...groups.keys()] }) }).lean()).map((p) => [p.sku, p]));
    for (const [sku, g] of groups) {
      if (!existing.has(sku) && (!g[0]!.name || !g[0]!.category)) {
        errors.push({ line: g[0]!.line, message: `El SKU ${sku} es nuevo: necesita nombre y categoría` });
      }
    }
    const codes = rows.filter((r) => r.barcode).map((r) => r.barcode);
    const taken = await this.barcodes.find({ _id: op({ $in: codes }) }).lean();
    for (const t of taken) {
      const row = rows.find((r) => r.barcode === t._id)!;
      const owner = existing.get(row.sku);
      if (!owner || !owner._id.equals(t.productId)) errors.push({ line: row.line, message: `El código de barras ${t._id} ya lo usa otro producto` });
    }

    const plan: ImportPlanItem[] = [...groups].map(([sku, g]) => {
      const p = existing.get(sku);
      const priceTo = g[0]!.priceCents;
      if (!p) return { sku, name: g[0]!.name, action: 'crear', priceFrom: null, priceTo, newVariants: g.map((r) => r.variant), stockChanges: g.filter((r) => r.qty).map((r) => ({ variant: r.variant, from: 0, to: r.qty! })) };
      if (opts.mode === 'omitir') return { sku, name: p.name, action: 'omitir', priceFrom: p.priceCents, priceTo: p.priceCents, newVariants: [], stockChanges: [] };
      const byName = new Map(p.variants.map((v) => [v.name.toLowerCase(), v]));
      const newVariants = g.filter((r) => !byName.has(r.variant.toLowerCase())).map((r) => r.variant);
      const stockChanges =
        opts.mode === 'actualizar'
          ? g.flatMap((r) => {
              const v = byName.get(r.variant.toLowerCase());
              const from = v?.stock ?? 0;
              return r.qty !== null && r.qty !== from ? [{ variant: r.variant, from, to: r.qty }] : [];
            })
          : [];
      const changed = priceTo !== p.priceCents || newVariants.length > 0 || stockChanges.length > 0;
      return { sku, name: p.name, action: changed ? 'actualizar' : 'sin_cambios', priceFrom: p.priceCents, priceTo, newVariants, stockChanges };
    });
    const summary = {
      rows: rows.length,
      create: plan.filter((x) => x.action === 'crear').length,
      update: plan.filter((x) => x.action === 'actualizar').length,
      skip: plan.filter((x) => x.action === 'omitir' || x.action === 'sin_cambios').length,
      priceChanges: plan.filter((x) => x.action === 'actualizar' && x.priceFrom !== x.priceTo).length,
      errors: errors.length,
    };
    errors.sort((a, b) => a.line - b.line);
    if (!opts.apply) return { summary, plan, errors };
    if (errors.length) throw new AppError('VALIDATION_ERROR', 400, 'El archivo tiene errores: corregilos y volvé a intentar. No se importó nada.', errors);

    const minDefault = (await this.settings.get()).inventory.defaultMinPerVariant;
    await withTransaction(this.conn, async (session) => {
      const userId = actor.userId ? new Types.ObjectId(actor.userId) : null;
      const priceItems: Record<string, unknown>[] = [];
      for (const item of plan) {
        if (item.action === 'omitir' || item.action === 'sin_cambios') continue;
        const g = groups.get(item.sku)!;
        const first = g[0]!;
        let p: ProductDoc | null = (existing.get(item.sku) as ProductDoc | undefined) ?? null;
        if (!p) {
          const variants: VariantDoc[] = g.map((r) => ({ _id: new Types.ObjectId(), name: r.variant, barcode: r.barcode || undefined, stock: 0, minStock: minDefault }));
          const [doc] = await this.products.create(
            [{ sku: item.sku, name: first.name, brand: first.brand, category: first.category, distributorId: distributor._id, unit: 'unidad', priceCents: first.priceCents, lastCostCents: first.costCents, variants, searchText: searchTextOf({ sku: item.sku, name: first.name, brand: first.brand, variants }), createdBy: userId, updatedBy: userId }],
            { session },
          );
          p = doc!.toObject() as ProductDoc;
        } else {
          const add = g.filter((r) => item.newVariants.includes(r.variant)).map((r) => ({ _id: new Types.ObjectId(), name: r.variant, barcode: r.barcode || undefined, stock: 0, minStock: minDefault }));
          await this.products.updateOne(
            { _id: p._id },
            {
              $set: { priceCents: first.priceCents, distributorId: distributor._id, ...(first.costCents !== null && { lastCostCents: first.costCents }), updatedBy: userId },
              $push: { variants: { $each: add } },
              $inc: { version: 1 },
            },
            { session },
          );
          if (item.priceFrom !== item.priceTo) priceItems.push({ productId: p._id, sku: p.sku, name: p.name, fromCents: item.priceFrom, toCents: item.priceTo });
          p = (await this.products.findById(p._id).session(session).lean<ProductDoc>())!;
          await this.products.updateOne({ _id: p._id }, { $set: { searchText: searchTextOf(p) } }, { session });
        }
        // Códigos de barras de este producto.
        for (const r of g.filter((x) => x.barcode)) {
          const v = p.variants.find((x) => x.name.toLowerCase() === r.variant.toLowerCase())!;
          await this.barcodes.updateOne({ _id: r.barcode }, { $set: { productId: p._id, variantId: v._id } }, { upsert: true, session });
          await this.products.updateOne({ _id: p._id, 'variants._id': v._id }, { $set: { 'variants.$.barcode': r.barcode } }, { session });
        }
        // Stock: siempre como ajuste con movimiento (nunca se pisa el valor directo).
        for (const sc of item.stockChanges) {
          const v = p.variants.find((x) => x.name.toLowerCase() === sc.variant.toLowerCase())!;
          const current = (await this.products.findById(p._id, { variants: 1 }).session(session).lean<ProductDoc>())!.variants.find((x) => x._id.equals(v._id))!.stock;
          const qty = sc.to - current;
          if (qty) await applyStock(this.conn, session, { productId: p._id, variantId: v._id, qty, reason: 'adjustment', refType: 'import', note: `Importación de catálogo · ${distributor.name}`, userId: actor.userId });
        }
      }
      if (priceItems.length) {
        await this.priceChanges.create([{ userId, scope: 'pricelist_import', filter: { distributorId: String(distributor._id) }, description: `Lista de precios importada · ${distributor.name}`, items: priceItems }], { session });
      }
      await this.catalog.ensureValues(
        { categories: rows.map((r) => r.category).filter(Boolean), brands: rows.map((r) => r.brand).filter(Boolean), units: ['unidad'] },
        session,
      );
      await this.distributors.updateOne({ _id: distributor._id }, { $set: { priceListUpdatedAt: new Date() } }, { session });
      await this.audit.record(actor, { action: 'catalog.import', entity: 'distributor', entityId: String(distributor._id), after: { ...summary, mode: opts.mode } }, session);
    });
    return { summary, plan, errors: [] };
  }
}
