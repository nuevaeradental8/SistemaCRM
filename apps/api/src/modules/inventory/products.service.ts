import { Injectable } from '@nestjs/common';
import { InjectConnection, InjectModel } from '@nestjs/mongoose';
import {
  applyPriceRule,
  normalizeSearch,
  type PriceRule,
  type ProductFilter,
  type productCreateSchema,
  type productUpdateSchema,
  type stockAdjustSchema,
} from '@ned/shared';
import { isValidObjectId, Types, type ClientSession, type Connection, type Model } from 'mongoose';
import type { z } from 'zod';
import { op } from '../../common/db';
import { AppError, notFound } from '../../common/errors';
import { withTransaction } from '../../common/transaction';
import { AuditService, type Actor } from '../audit/audit.service';
import { BackupsService } from '../system/backups';
import { FilesService } from '../files/files.service';
import { CatalogService } from './catalog';
import type { DistributorDoc, ProductDoc, VariantDoc } from './models';
import { applyStock } from './stock';

type CreateInput = z.infer<typeof productCreateSchema>;
type UpdateInput = z.infer<typeof productUpdateSchema>;
type AdjustInput = z.infer<typeof stockAdjustSchema>;

const escapeRegex = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const oid = (id: string | null | undefined) => (id ? new Types.ObjectId(id) : null);
export const searchTextOf = (p: { sku: string; name: string; brand?: string; variants?: { name: string }[] }) =>
  normalizeSearch([p.sku, p.name, p.brand ?? '', ...(p.variants ?? []).map((v) => v.name)].join(' '));

/** Estado de stock del producto: sin stock si alguna variante está en 0, bajo mínimo si alguna está debajo. */
export function stockStateOf(p: Pick<ProductDoc, 'variants'>) {
  if (p.variants.some((v) => v.stock === 0)) return 'sin_stock';
  if (p.variants.some((v) => v.stock < v.minStock)) return 'bajo_minimo';
  return 'ok';
}

const anyBelowMin = { $anyElementTrue: { $map: { input: '$variants', as: 'v', in: { $lt: ['$$v.stock', '$$v.minStock'] } } } };

@Injectable()
export class ProductsService {
  constructor(
    @InjectModel('Product') private readonly products: Model<ProductDoc>,
    @InjectModel('Distributor') private readonly distributors: Model<DistributorDoc>,
    @InjectModel('Barcode') private readonly barcodes: Model<{ _id: string; productId: Types.ObjectId; variantId: Types.ObjectId }>,
    @InjectModel('StockMovement') private readonly movements: Model<Record<string, unknown>>,
    @InjectModel('PriceChange') private readonly priceChanges: Model<Record<string, unknown>>,
    @InjectConnection() private readonly conn: Connection,
    private readonly audit: AuditService,
    private readonly catalog: CatalogService,
    private readonly files: FilesService,
    private readonly backups: BackupsService,
  ) {}

  // ---------- Consultas ----------

  /** Filtro de 7.7 (distribuidor, categoría, marca, estado de stock, búsqueda). Lo comparten la lista y el cambio masivo. */
  query(f: ProductFilter): Record<string, unknown> {
    const q: Record<string, unknown> = {};
    if (!f.includeInactive) q.active = true;
    if (f.distributorId) q.distributorId = new Types.ObjectId(f.distributorId);
    if (f.category) q.category = f.category;
    if (f.brand) q.brand = f.brand;
    if (f.q) {
      const term = normalizeSearch(f.q);
      q.$or = [{ searchText: op({ $regex: escapeRegex(term) }) }, { 'variants.barcode': f.q.trim() }];
    }
    if (f.stockState === 'sin_stock') q.variants = op({ $elemMatch: { stock: 0 } });
    if (f.stockState === 'bajo_minimo') q.$expr = op({ $and: [anyBelowMin, { $not: { $anyElementTrue: { $map: { input: '$variants', as: 'v', in: { $eq: ['$$v.stock', 0] } } } } }] });
    if (f.stockState === 'alerta') q.$expr = op(anyBelowMin);
    if (f.stockState === 'ok') q.$expr = op({ $not: [anyBelowMin] });
    return q;
  }

  async list(f: ProductFilter, page = 1, limit = 50) {
    const q = this.query(f);
    const [items, total, dists, summary] = await Promise.all([
      this.products
        .find(q)
        .sort({ name: 1 })
        .skip((page - 1) * limit)
        .limit(limit)
        .lean(),
      this.products.countDocuments(q),
      this.distributors.find({}, { name: 1 }).lean(),
      this.summary(),
    ]);
    const names = new Map(dists.map((d) => [String(d._id), d.name]));
    return { items: items.map((p) => this.view(p, names)), total, page, limit, summary };
  }

  async summary() {
    const [s] = await this.products.aggregate<{ products: number; variants: number; alerts: number }>([
      { $match: { active: true } },
      { $group: { _id: null, products: { $sum: 1 }, variants: { $sum: { $size: '$variants' } }, alerts: { $sum: { $cond: [anyBelowMin, 1, 0] } } } },
    ]);
    const distributors = await this.distributors.countDocuments({ active: true });
    return { products: s?.products ?? 0, variants: s?.variants ?? 0, alerts: s?.alerts ?? 0, distributors };
  }

  async get(id: string) {
    const p = isValidObjectId(id) ? await this.products.findById(id).lean() : null;
    if (!p) throw notFound('No existe ese producto');
    const d = p.distributorId ? await this.distributors.findById(p.distributorId, { name: 1 }).lean() : null;
    return this.view(p, new Map(d ? [[String(d._id), d.name]] : []));
  }

  view(p: ProductDoc, distributorNames: Map<string, string>) {
    return {
      id: String(p._id),
      sku: p.sku,
      name: p.name,
      brand: p.brand,
      category: p.category,
      distributorId: p.distributorId ? String(p.distributorId) : null,
      distributorName: p.distributorId ? (distributorNames.get(String(p.distributorId)) ?? null) : null,
      unit: p.unit,
      priceCents: p.priceCents,
      vatRate: p.vatRate,
      lastCostCents: p.lastCostCents,
      active: p.active,
      version: p.version,
      stockState: stockStateOf(p),
      photoUrl: p.photoFileId ? this.files.signedUrl(p.photoFileId) : null,
      thumbUrl: p.thumbFileId ? this.files.signedUrl(p.thumbFileId) : null,
      variants: p.variants.map((v) => ({ id: String(v._id), name: v.name, barcode: v.barcode ?? '', stock: v.stock, minStock: v.minStock })),
    };
  }

  /** Consulta de precio (7.6): liviana, una fila por variante. Busca por nombre, SKU, marca o código de barras. */
  async priceLookup(q: string) {
    const term = q.trim();
    if (!term) return [];
    const byCode = /^\d{6,14}$/.test(term) ? await this.barcodes.findById(term).lean() : null;
    const list = byCode
      ? await this.products.find({ _id: byCode.productId }).lean()
      : await this.products.find({ active: true, searchText: op({ $regex: escapeRegex(normalizeSearch(term)) }) }).sort({ name: 1 }).limit(15).lean();
    return list.flatMap((p) =>
      p.variants
        .filter((v) => !byCode || v._id.equals(byCode.variantId))
        .map((v) => ({
          productId: String(p._id),
          variantId: String(v._id),
          sku: p.sku,
          name: p.name,
          brand: p.brand,
          unit: p.unit,
          variant: v.name,
          barcode: v.barcode ?? '',
          stock: v.stock,
          minStock: v.minStock,
          priceCents: p.priceCents,
          vatRate: p.vatRate,
          priceWithVatCents: p.priceCents + Math.round((p.priceCents * p.vatRate) / 10_000),
          thumbUrl: p.thumbFileId ? this.files.signedUrl(p.thumbFileId) : null,
        })),
    );
  }

  async byBarcode(code: string) {
    const hit = await this.barcodes.findById(code.trim()).lean();
    if (!hit) throw notFound('No hay ningún producto con ese código');
    const p = await this.get(String(hit.productId));
    return { product: p, variantId: String(hit.variantId) };
  }

  /** Nombres de usuario para los historiales (ventas y depósito no pueden leer /users). */
  private async withUserNames<T extends { userId?: unknown }>(rows: T[]): Promise<(T & { userName: string | null })[]> {
    const ids = [...new Set(rows.map((r) => r.userId).filter(Boolean).map(String))];
    const users = ids.length ? await this.conn.model('User').find({ _id: op({ $in: ids }) }, { name: 1 }).lean<{ _id: Types.ObjectId; name: string }[]>() : [];
    const names = new Map(users.map((u) => [String(u._id), u.name]));
    return rows.map((r) => ({ ...r, userName: r.userId ? (names.get(String(r.userId)) ?? null) : null }));
  }

  async movementsList(f: { productId?: string; variantId?: string; limit?: number }) {
    const q: Record<string, unknown> = {};
    if (f.productId) q.productId = new Types.ObjectId(f.productId);
    if (f.variantId) q.variantId = new Types.ObjectId(f.variantId);
    const rows = await this.movements.find(q).sort({ at: -1 }).limit(Math.min(f.limit ?? 50, 200)).lean<{ userId?: unknown; productId: Types.ObjectId }[]>();
    const names = new Map((await this.products.find({ _id: op({ $in: [...new Set(rows.map((r) => String(r.productId)))] }) }, { name: 1 }).lean()).map((p) => [String(p._id), p.name]));
    return (await this.withUserNames(rows)).map((r) => ({ ...r, productName: names.get(String(r.productId)) ?? '' }));
  }

  async priceChangesList(f: { productId?: string; limit?: number }) {
    const pid = f.productId ? new Types.ObjectId(f.productId) : null;
    const rows = await this.priceChanges
      .find(pid ? { 'items.productId': pid } : {})
      .sort({ at: -1 })
      .limit(Math.min(f.limit ?? 30, 100))
      .lean<{ userId?: unknown; items: { productId?: Types.ObjectId }[] }[]>();
    const trimmed = rows.map((r) => {
      const items = pid ? r.items.filter((i) => i.productId && pid.equals(i.productId)) : r.items;
      return { ...r, count: r.items.length, items: items.slice(0, 5) };
    });
    return this.withUserNames(trimmed);
  }

  // ---------- Escrituras ----------

  private async reserveBarcodes(productId: Types.ObjectId, variants: VariantDoc[], session: ClientSession) {
    await this.barcodes.deleteMany({ productId }, { session });
    const rows = variants.filter((v) => v.barcode).map((v) => ({ _id: v.barcode!, productId, variantId: v._id }));
    if (!rows.length) return;
    try {
      await this.barcodes.insertMany(rows, { session });
    } catch (e) {
      if ((e as { code?: number }).code === 11000) {
        const code = /dup key: \{ _id: "(\d+)"/.exec(String((e as Error).message))?.[1];
        throw new AppError('VALIDATION_ERROR', 409, `El código de barras ${code ?? ''} ya lo usa otro producto`.replace('  ', ' '));
      }
      throw e;
    }
  }

  private async assertDistributor(id: string | null | undefined, session: ClientSession) {
    if (id && !(await this.distributors.exists({ _id: id }).session(session))) throw notFound('No existe ese distribuidor');
  }

  async create(input: CreateInput, actor: Actor) {
    try {
      const id = await withTransaction(this.conn, async (session) => {
        await this.assertDistributor(input.distributorId, session);
        const variants = input.variants.map((v) => ({ _id: new Types.ObjectId(), name: v.name, barcode: v.barcode || undefined, stock: 0, minStock: v.minStock }));
        const [doc] = await this.products.create(
          [
            {
              sku: input.sku,
              name: input.name,
              brand: input.brand ?? '',
              category: input.category,
              distributorId: oid(input.distributorId),
              unit: input.unit ?? '',
              priceCents: input.priceCents,
              vatRate: input.vatRate,
              lastCostCents: input.lastCostCents ?? null,
              active: input.active ?? true,
              variants,
              searchText: searchTextOf({ ...input, variants }),
              createdBy: oid(actor.userId),
              updatedBy: oid(actor.userId),
            },
          ],
          { session },
        );
        await this.reserveBarcodes(doc!._id, variants, session);
        // Stock inicial: siempre con movimiento (5.5).
        for (const [i, v] of input.variants.entries()) {
          if (v.stock) {
            await applyStock(this.conn, session, { productId: doc!._id, variantId: variants[i]!._id, qty: v.stock, reason: 'adjustment', refType: 'manual', note: 'Stock inicial', userId: actor.userId });
          }
        }
        await this.catalog.ensureValues({ categories: [input.category], brands: [input.brand ?? ''], units: [input.unit ?? ''] }, session);
        await this.audit.record(actor, { action: 'product.create', entity: 'product', entityId: String(doc!._id), after: { sku: input.sku, name: input.name, priceCents: input.priceCents } }, session);
        return String(doc!._id);
      });
      return this.get(id);
    } catch (e) {
      if ((e as { code?: number }).code === 11000 && /sku/.test(String((e as Error).message))) {
        throw new AppError('VALIDATION_ERROR', 409, `Ya existe un producto con el SKU ${input.sku}`);
      }
      throw e;
    }
  }

  /** Edita datos y variantes. El precio va aparte (setPrice) y el stock solo cambia con movimientos. */
  async update(id: string, input: UpdateInput, actor: Actor) {
    if (!isValidObjectId(id)) throw notFound('No existe ese producto');
    await withTransaction(this.conn, async (session) => {
      const p = await this.products.findById(id).session(session).lean<ProductDoc>();
      if (!p) throw notFound('No existe ese producto');
      if (p.version !== input.version) throw this.conflict(p);
      await this.assertDistributor(input.distributorId, session);

      const existing = new Map(p.variants.map((v) => [String(v._id), v]));
      const kept = new Set(input.variants.filter((v) => v._id).map((v) => v._id!));
      for (const v of p.variants) {
        if (kept.has(String(v._id))) continue;
        const used = await this.movements.exists({ variantId: v._id }).session(session);
        if (used || v.stock !== 0) {
          throw new AppError('VALIDATION_ERROR', 409, `La variante "${v.name}" tiene stock o movimientos: no se puede quitar. Podés cambiarle el nombre.`);
        }
      }
      const initial: { variantId: Types.ObjectId; qty: number }[] = [];
      const variants: VariantDoc[] = input.variants.map((v) => {
        if (v._id) {
          const old = existing.get(v._id);
          if (!old) throw notFound('Una de las variantes no existe');
          return { _id: old._id, name: v.name, barcode: v.barcode || undefined, stock: old.stock, minStock: v.minStock };
        }
        const nv = { _id: new Types.ObjectId(), name: v.name, barcode: v.barcode || undefined, stock: 0, minStock: v.minStock };
        if (v.stock) initial.push({ variantId: nv._id, qty: v.stock });
        return nv;
      });
      const fields = {
        name: input.name,
        brand: input.brand ?? '',
        category: input.category,
        distributorId: oid(input.distributorId),
        unit: input.unit ?? '',
        vatRate: input.vatRate,
        lastCostCents: input.lastCostCents ?? null,
        active: input.active ?? p.active,
      };
      // El stock de las variantes existentes se re-lee en la transacción: no se pisa un movimiento concurrente.
      const r = await this.products.updateOne(
        { _id: p._id, version: input.version },
        { $set: { ...fields, variants, searchText: searchTextOf({ sku: p.sku, ...fields, variants }), updatedBy: oid(actor.userId) }, $inc: { version: 1 } },
        { session },
      );
      if (!r.modifiedCount) throw this.conflict(p);
      await this.reserveBarcodes(p._id, variants, session);
      for (const i of initial) {
        await applyStock(this.conn, session, { productId: p._id, variantId: i.variantId, qty: i.qty, reason: 'adjustment', refType: 'manual', note: 'Stock inicial de variante nueva', userId: actor.userId });
      }
      await this.catalog.ensureValues({ categories: [fields.category], brands: [fields.brand], units: [fields.unit] }, session);
      const before = { name: p.name, brand: p.brand, category: p.category, unit: p.unit, distributorId: p.distributorId ? String(p.distributorId) : null, variants: p.variants.map((v) => v.name) };
      await this.audit.record(actor, { action: 'product.update', entity: 'product', entityId: id, before, after: { ...fields, distributorId: input.distributorId ?? null, variants: variants.map((v) => v.name) } }, session);
    });
    return this.get(id);
  }

  private conflict(p: ProductDoc) {
    return new AppError('VERSION_CONFLICT', 409, 'Otra persona modificó este producto. Revisá los datos actuales y volvé a intentar.', {
      current: { version: p.version, priceCents: p.priceCents },
    });
  }

  async setPrice(id: string, priceCents: number, version: number, actor: Actor) {
    if (!isValidObjectId(id)) throw notFound('No existe ese producto');
    await withTransaction(this.conn, async (session) => {
      const p = await this.products.findById(id).session(session).lean<ProductDoc>();
      if (!p) throw notFound('No existe ese producto');
      if (p.version !== version) throw this.conflict(p);
      if (p.priceCents === priceCents) return;
      const r = await this.products.updateOne({ _id: p._id, version }, { $set: { priceCents, updatedBy: oid(actor.userId) }, $inc: { version: 1 } }, { session });
      if (!r.modifiedCount) throw this.conflict(p);
      const item = { productId: p._id, sku: p.sku, name: p.name, fromCents: p.priceCents, toCents: priceCents };
      await this.priceChanges.create([{ userId: oid(actor.userId), scope: 'manual', description: `Precio manual · ${p.name}`, items: [item] }], { session });
      await this.audit.record(actor, { action: 'price.change', entity: 'product', entityId: id, before: p.priceCents, after: priceCents }, session);
    });
    return this.get(id);
  }

  /** Mínimo para todas las variantes del producto de una vez (5.4). */
  async setMinStock(id: string, minStock: number, actor: Actor, variantId?: string) {
    if (!isValidObjectId(id)) throw notFound('No existe ese producto');
    await withTransaction(this.conn, async (session) => {
      const p = await this.products.findById(id, { variants: 1 }).session(session).lean<ProductDoc>();
      if (!p) throw notFound('No existe ese producto');
      if (variantId) {
        if (!p.variants.some((v) => String(v._id) === variantId)) throw notFound('No existe esa variante');
        await this.products.updateOne({ _id: p._id, 'variants._id': new Types.ObjectId(variantId) }, { $set: { 'variants.$.minStock': minStock } }, { session });
      } else await this.products.updateOne({ _id: p._id }, { $set: { 'variants.$[].minStock': minStock } }, { session });
      await this.audit.record(actor, { action: 'product.min_stock', entity: 'product', entityId: id, before: p.variants.map((v) => v.minStock), after: { minStock, variantId: variantId ?? null } }, session);
    });
    return this.get(id);
  }

  /** Ajuste manual: `set` deja el stock en el conteo físico; `delta` suma o resta. */
  async adjustStock(id: string, input: AdjustInput, actor: Actor) {
    if (!isValidObjectId(id)) throw notFound('No existe ese producto');
    const result = await withTransaction(this.conn, async (session) => {
      const p = await this.products.findById(id, { variants: 1, sku: 1 }).session(session).lean<ProductDoc>();
      const v = p?.variants.find((x) => String(x._id) === input.variantId);
      if (!p || !v) throw notFound('No existe ese producto o variante');
      const qty = input.mode === 'set' ? input.value - v.stock : input.value;
      if (qty === 0) return { balanceAfter: v.stock, changed: false };
      const r = await applyStock(this.conn, session, { productId: p._id, variantId: v._id, qty, reason: 'adjustment', refType: 'manual', note: input.reason, userId: actor.userId });
      await this.audit.record(actor, { action: 'stock.adjust', entity: 'product', entityId: id, before: v.stock, after: r.balanceAfter, details: { variant: v.name, reason: input.reason } }, session);
      return { balanceAfter: r.balanceAfter, changed: true };
    });
    return result;
  }

  /** Cambio masivo (6.12). La vista previa no escribe; aplicar recalcula sobre los precios actuales. */
  async bulkPrice(input: { mode: 'preview' | 'apply'; filter: ProductFilter; rule: PriceRule; exclude: string[] }, actor: Actor) {
    const exclude = new Set(input.exclude);
    const compute = async (session?: ClientSession) => {
      const list = await this.products.find(this.query(input.filter), { sku: 1, name: 1, priceCents: 1, distributorId: 1, version: 1 }).sort({ name: 1 }).session(session ?? null).lean<ProductDoc[]>();
      return list.map((p) => ({ p, toCents: applyPriceRule(p.priceCents, input.rule), excluded: exclude.has(String(p._id)) }));
    };
    if (input.mode === 'preview') {
      const dists = new Map((await this.distributors.find({}, { name: 1 }).lean()).map((d) => [String(d._id), d.name]));
      const rows = await compute();
      return {
        items: rows.map(({ p, toCents, excluded }) => ({
          productId: String(p._id),
          sku: p.sku,
          name: p.name,
          distributorName: p.distributorId ? (dists.get(String(p.distributorId)) ?? null) : null,
          fromCents: p.priceCents,
          toCents,
          excluded,
        })),
        count: rows.filter((r) => !r.excluded && r.toCents !== r.p.priceCents).length,
      };
    }
    await this.backups.beforeRiskyOp('Antes del cambio masivo de precios', actor);
    return withTransaction(this.conn, async (session) => {
      const rows = (await compute(session)).filter((r) => !r.excluded && r.toCents !== r.p.priceCents);
      if (!rows.length) return { count: 0 };
      await this.products.bulkWrite(
        rows.map(({ p, toCents }) => ({ updateOne: { filter: { _id: p._id }, update: { $set: { priceCents: toCents, updatedBy: oid(actor.userId) }, $inc: { version: 1 } } } })),
        { session },
      );
      const items = rows.map(({ p, toCents }) => ({ productId: p._id, sku: p.sku, name: p.name, fromCents: p.priceCents, toCents }));
      const [change] = await this.priceChanges.create(
        [{ userId: oid(actor.userId), scope: 'bulk', filter: input.filter, rule: input.rule, description: describeRule(input.rule), items }],
        { session },
      );
      await this.audit.record(actor, { action: 'price.bulk', entity: 'priceChange', entityId: String(change!._id), after: { filter: input.filter, rule: input.rule, count: items.length } }, session);
      return { count: items.length, priceChangeId: String(change!._id) };
    });
  }

  async setPhoto(id: string, photo: Buffer, thumb: Buffer | undefined, actor: Actor) {
    if (!isValidObjectId(id) || !(await this.products.exists({ _id: id }))) throw notFound('No existe ese producto');
    const opts = { purpose: 'product', allowed: ['webp', 'jpeg', 'png'] as ('webp' | 'jpeg' | 'png')[], maxBytes: 3 * 1024 * 1024, userId: actor.userId ?? undefined };
    const photoFileId = await this.files.save(photo, opts);
    const thumbFileId = thumb ? await this.files.save(thumb, opts) : photoFileId;
    await this.products.updateOne({ _id: id }, { $set: { photoFileId, thumbFileId, updatedBy: oid(actor.userId) } });
    await this.audit.record(actor, { action: 'product.photo', entity: 'product', entityId: id, after: photoFileId });
    return this.get(id);
  }
}

export function describeRule(r: PriceRule) {
  const what = r.type === 'pct' ? `Aumento ${r.value}%` : r.type === 'pctDown' ? `Baja ${r.value}%` : `Suma $${(r.value / 100).toLocaleString('es-AR')}`;
  return r.rounding > 1 ? `${what} (redondeo a $${r.rounding})` : what;
}
