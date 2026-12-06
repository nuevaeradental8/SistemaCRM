import { Body, Controller, Get, Headers, Injectable, Param, Post, Query, Req, Res, UploadedFile, UseInterceptors } from '@nestjs/common';
import { InjectConnection, InjectModel } from '@nestjs/mongoose';
import { FileInterceptor } from '@nestjs/platform-express';
import {
  goodsReceiptCreateSchema,
  normalizeSearch,
  purchaseOrderCancelSchema,
  purchaseOrderCreateSchema,
  purchaseOrderFilterSchema,
  purchaseOrderReceiveSchema,
  replenishmentFilterSchema,
  suggestedQty,
  type Extraction,
  type GoodsReceiptInput,
} from '@ned/shared';
import type { Request, Response } from 'express';
import { isValidObjectId, Types, type ClientSession, type Connection, type Model } from 'mongoose';
import type { z } from 'zod';
import { Auth, RequirePermission, type AuthContext } from '../../common/auth-context';
import { nextNumber } from '../../common/counters';
import { op } from '../../common/db';
import { AppError, notFound } from '../../common/errors';
import { withTransaction } from '../../common/transaction';
import { Zod } from '../../common/validation';
import { AuditService } from '../audit/audit.service';
import { idempotent } from '../customers/ledger';
import { FilesService } from '../files/files.service';
import type { DistributorDoc, ProductDoc } from '../inventory/models';
import { applyStock } from '../inventory/stock';
import { whoOf, type Who } from '../orders/lines';
import { dateAR, renderDoc } from '../billing/pdf';
import { issuerSnapshot, sendPdf } from '../billing/remitos';
import { SettingsService } from '../settings/settings.service';
import { FollowupsService } from '../whatsapp/followups';
import { AiService } from '../ai/ai.service';
import type { GoodsReceiptDoc, GoodsReceiptLineDoc, PurchaseOrderDoc } from './models';

const conflict = () => new AppError('VERSION_CONFLICT', 409, 'Otra persona modificó este pedido. Recargá y volvé a intentar.');
const badState = (msg: string) => new AppError('INVALID_STATE_TRANSITION', 409, msg);
const OPEN = ['pedido', 'recibido_parcial'] as const;
const RECEIPT_MAX_BYTES = 10 * 1024 * 1024;

/** Unidades pedidas a distribuidores que todavía no llegaron, por variante. */
async function inTransitByVariant(conn: Connection, distributorId?: Types.ObjectId) {
  const pos = await (conn.model('PurchaseOrder') as Model<PurchaseOrderDoc>)
    .find({ status: op({ $in: OPEN }), ...(distributorId && { distributorId }) }, { items: 1 })
    .lean<PurchaseOrderDoc[]>();
  const m = new Map<string, number>();
  for (const po of pos) for (const i of po.items) m.set(String(i.variantId), (m.get(String(i.variantId)) ?? 0) + Math.max(0, i.qtyOrdered - i.qtyReceived));
  return m;
}

const words = (s: string) => normalizeSearch(s).split(/[^a-z0-9.%#/-]+/).filter(Boolean);

/** Variante cuyo nombre aparece como palabra (o frase) en la descripción; con una sola variante, esa. */
function variantFromText(p: ProductDoc, description: string) {
  if (p.variants.length === 1) return p.variants[0]!;
  const text = ` ${words(description).join(' ')} `;
  const hits = p.variants.filter((v) => text.includes(` ${words(v.name).join(' ')} `));
  return hits.length === 1 ? hits[0]! : null;
}

@Injectable()
export class PurchasingService {
  constructor(
    @InjectModel('PurchaseOrder') private readonly pos: Model<PurchaseOrderDoc>,
    @InjectModel('GoodsReceipt') private readonly receipts: Model<GoodsReceiptDoc>,
    @InjectModel('Product') private readonly products: Model<ProductDoc>,
    @InjectModel('Distributor') private readonly distributors: Model<DistributorDoc>,
    @InjectConnection() private readonly conn: Connection,
    private readonly settings: SettingsService,
    private readonly audit: AuditService,
    private readonly files: FilesService,
    private readonly llm: AiService,
    private readonly followups: FollowupsService,
  ) {}

  /** Después del commit: avisa a los clientes que esperaban lo que ingresó (10.3). */
  private async afterReceipt(id: string) {
    const r = await this.receipts.findById(id, { lines: 1 }).lean<GoodsReceiptDoc>();
    if (r) await this.followups.restockArrived(r.lines.map((l) => l.variantId).filter(Boolean) as Types.ObjectId[]);
  }

  // ---------- 7.7 Reposición ----------

  async replenishment(f: z.infer<typeof replenishmentFilterSchema>) {
    const factor = f.factor ?? Math.min(3, Math.max(1, Math.round((await this.settings.get()).inventory.replenishmentFactor)));
    const distributorId = f.distributorId ? new Types.ObjectId(f.distributorId) : undefined;
    const [products, dists, transit] = await Promise.all([
      this.products.find({ active: true, ...(distributorId && { distributorId }) }, { sku: 1, name: 1, unit: 1, distributorId: 1, variants: 1, lastCostCents: 1 }).sort({ name: 1 }).lean<ProductDoc[]>(),
      this.distributors.find({}, { name: 1, phone: 1, contactName: 1, email: 1, paymentTerms: 1, leadTimeDays: 1 }).lean<DistributorDoc[]>(),
      inTransitByVariant(this.conn),
    ]);
    const rows = products.flatMap((p) =>
      p.variants.map((v) => {
        const inTransit = transit.get(String(v._id)) ?? 0;
        return {
          productId: String(p._id),
          variantId: String(v._id),
          sku: p.sku,
          name: p.name,
          variantName: v.name,
          unit: p.unit,
          distributorId: p.distributorId ? String(p.distributorId) : null,
          stock: v.stock,
          minStock: v.minStock,
          inTransit,
          suggested: suggestedQty(v.minStock, factor, v.stock, inTransit),
          below: v.stock < v.minStock,
          outOfStock: v.stock === 0,
        };
      }),
    );
    const shown = f.view === 'todo' ? rows : rows.filter((r) => r.below);
    const groups = new Map<string, typeof shown>();
    for (const r of shown) groups.set(r.distributorId ?? '', [...(groups.get(r.distributorId ?? '') ?? []), r]);
    const below = rows.filter((r) => r.below);
    return {
      factor,
      summary: { below: below.length, outOfStock: below.filter((r) => r.outOfStock).length, distributors: new Set(below.map((r) => r.distributorId)).size, units: below.reduce((a, r) => a + r.suggested, 0) },
      groups: [...groups.entries()].map(([id, items]) => {
        const d = dists.find((x) => String(x._id) === id);
        return {
          distributor: d ? { id, name: d.name, phone: d.phone, contactName: d.contactName, email: d.email, paymentTerms: d.paymentTerms, leadTimeDays: d.leadTimeDays } : { id: null, name: 'Sin distribuidor', phone: '', contactName: '', email: '', paymentTerms: null, leadTimeDays: null },
          items,
        };
      }),
    };
  }

  // ---------- 5.16 Pedidos a distribuidores ----------

  private async findPo(id: string, session?: ClientSession) {
    const po = isValidObjectId(id) ? await this.pos.findById(id).session(session ?? null).lean<PurchaseOrderDoc>() : null;
    if (!po) throw notFound('No existe ese pedido a distribuidor');
    return po;
  }

  private async poViews(rows: PurchaseOrderDoc[]) {
    const dists = await this.distributors.find({ _id: op({ $in: rows.map((r) => r.distributorId) }) }, { name: 1, phone: 1 }).lean<DistributorDoc[]>();
    const recs = await this.receipts.find({ _id: op({ $in: rows.flatMap((r) => r.receiptIds) }) }, { number: 1 }).lean<GoodsReceiptDoc[]>();
    return rows.map((po) => {
      const d = dists.find((x) => x._id.equals(po.distributorId));
      return {
        id: String(po._id),
        number: po.number,
        distributorId: String(po.distributorId),
        distributorName: d?.name ?? '—',
        distributorPhone: d?.phone ?? '',
        status: po.status,
        items: po.items.map((i) => ({ ...i, productId: String(i.productId), variantId: String(i.variantId) })),
        units: po.items.reduce((a, i) => a + i.qtyOrdered, 0),
        pending: po.items.reduce((a, i) => a + Math.max(0, i.qtyOrdered - i.qtyReceived), 0),
        sentVia: po.sentVia,
        notes: po.notes,
        receipts: recs.filter((r) => po.receiptIds.some((x) => x.equals(r._id))).map((r) => ({ id: String(r._id), number: r.number })),
        cancelled: po.cancelled,
        createdAt: po.createdAt,
        version: po.version,
      };
    });
  }

  async listPos(f: z.infer<typeof purchaseOrderFilterSchema>) {
    const q: Record<string, unknown> = {};
    if (f.distributorId) q.distributorId = new Types.ObjectId(f.distributorId);
    if (f.status === 'abiertos') q.status = op({ $in: OPEN });
    else if (f.status) q.status = f.status;
    return this.poViews(await this.pos.find(q).sort({ createdAt: -1 }).limit(200).lean<PurchaseOrderDoc[]>());
  }

  async getPo(id: string) {
    const [v] = await this.poViews([await this.findPo(id)]);
    return v!;
  }

  async createPo(input: z.infer<typeof purchaseOrderCreateSchema>, who: Who) {
    const id = await withTransaction(this.conn, async (session) => {
      const d = await this.distributors.findById(input.distributorId).session(session).lean<DistributorDoc>();
      if (!d) throw notFound('No existe ese distribuidor');
      const ps = await this.products.find({ _id: op({ $in: input.items.map((i) => new Types.ObjectId(i.productId)) }) }).session(session).lean<ProductDoc[]>();
      const items = input.items.map((i) => {
        const p = ps.find((x) => String(x._id) === i.productId);
        const v = p?.variants.find((x) => String(x._id) === i.variantId);
        if (!p || !v) throw new AppError('VALIDATION_ERROR', 400, 'Uno de los productos ya no existe.');
        return { productId: p._id, variantId: v._id, sku: p.sku, name: p.name, variantName: v.name, qtyOrdered: i.qty, qtyReceived: 0 };
      });
      const number = `OC-${String(await nextNumber(this.conn, 'po', session)).padStart(4, '0')}`;
      const [po] = await this.pos.create([{ number, distributorId: d._id, status: 'pedido', items, sentVia: input.sentVia, notes: input.notes ?? '', userId: new Types.ObjectId(who.userId) }], { session });
      await this.audit.record(who, { action: 'purchase_order.create', entity: 'purchaseOrder', entityId: String(po!._id), after: { number, distributor: d.name, units: items.reduce((a, i) => a + i.qtyOrdered, 0), sentVia: input.sentVia } }, session);
      return String(po!._id);
    });
    return this.getPo(id);
  }

  async cancelPo(id: string, input: z.infer<typeof purchaseOrderCancelSchema>, who: Who) {
    await withTransaction(this.conn, async (session) => {
      const po = await this.findPo(id, session);
      if (po.status !== 'pedido' || po.items.some((i) => i.qtyReceived > 0)) throw badState('Solo se cancelan pedidos sin nada recibido.');
      const u = await this.pos.updateOne({ _id: po._id, version: input.version, status: 'pedido' }, { $set: { status: 'cancelado', cancelled: { at: new Date(), userId: new Types.ObjectId(who.userId), reason: input.reason } }, $inc: { version: 1 } }, { session });
      if (u.modifiedCount !== 1) throw conflict();
      await this.audit.record(who, { action: 'purchase_order.cancel', entity: 'purchaseOrder', entityId: id, details: { number: po.number, reason: input.reason } }, session);
    });
    return this.getPo(id);
  }

  /** "Recibir completo" o "recibir parte" desde el pedido: un ingreso vinculado, sin comprobante leído. */
  async receivePo(id: string, input: z.infer<typeof purchaseOrderReceiveSchema>, key: string | undefined, who: Who) {
    const r = await idempotent(this.conn, who.userId, key, async (session) => {
      const po = await this.findPo(id, session);
      if (!OPEN.includes(po.status as (typeof OPEN)[number])) throw badState('El pedido ya no está pendiente.');
      if (po.version !== input.version) throw conflict();
      const lines = po.items.flatMap((i) => {
        const qty = input.items ? (input.items.find((x) => x.variantId === String(i.variantId))?.qty ?? 0) : Math.max(0, i.qtyOrdered - i.qtyReceived);
        return qty > 0 ? [{ supplierCode: '', description: `${i.name} ${i.variantName}`, productId: String(i.productId), variantId: String(i.variantId), qty, unitCostCents: null }] : [];
      });
      if (!lines.length) throw new AppError('VALIDATION_ERROR', 400, 'Indicá al menos una cantidad recibida.');
      return this.createInTx(session, { distributorId: String(po.distributorId), docType: input.docType ?? 'Remito', docNumber: input.docNumber ?? '', docDate: '', purchaseOrderId: id, fileId: null, extractedBy: 'manual', lines, force: true }, who, 'po_received');
    });
    await this.afterReceipt(r.id);
    return this.getReceipt(r.id);
  }

  async poPdf(id: string) {
    const po = await this.findPo(id);
    const d = await this.distributors.findById(po.distributorId).lean<DistributorDoc>();
    const s = await this.settings.get();
    const issuer = issuerSnapshot(s, 'presupuesto');
    const f = issuer.logoFileId ? await this.files.readById(issuer.logoFileId) : null;
    const data = await renderDoc(
      {
        title: 'PEDIDO A DISTRIBUIDOR',
        letter: null,
        code: null,
        legend: null,
        number: po.number,
        date: dateAR(po.createdAt),
        issuer: issuer.business,
        party: { label: 'Distribuidor', name: d?.name ?? '—', lines: [d?.cuit && `CUIT ${d.cuit}`, d?.contactName && `Contacto: ${d.contactName}`, d?.phone && `Tel.: ${d.phone}`].filter(Boolean) as string[] },
        meta: [['Estado', po.status === 'pedido' ? 'Pendiente' : po.status], ...(d?.paymentTerms ? ([['Condición', d.paymentTerms]] as [string, string][]) : [])],
        items: po.items.map((i) => ({ code: i.sku, desc: `${i.name} — ${i.variantName}`, qty: i.qtyOrdered, unitCents: 0, amountCents: 0 })),
        totals: [],
        cc: null,
        notes: [po.notes].filter(Boolean),
        signatures: false,
        copies: [null],
        footer: '',
        hidePrices: true,
      },
      f && (f.kind === 'png' || f.kind === 'jpeg') ? f.data : null,
    );
    return { filename: `Pedido-${po.number}.pdf`, data };
  }

  // ---------- 7.7 Ingreso de mercadería ----------

  /**
   * Lee la foto o el PDF del comprobante con el LLM y arma una propuesta revisable. No mueve stock: solo guarda el
   * archivo y el registro de consumo. La asociación con el catálogo la hace el servidor (código del proveedor ya
   * conocido → SKU → código de barras → texto); lo dudoso queda sin asignar para que lo revise una persona.
   */
  async extract(file: Express.Multer.File | undefined, who: Who) {
    if (!file) throw new AppError('VALIDATION_ERROR', 400, 'Elegí una foto o un PDF del comprobante.');
    const fileId = await this.files.save(file.buffer, { purpose: 'goods_receipt', allowed: ['jpeg', 'png', 'webp', 'pdf'], maxBytes: RECEIPT_MAX_BYTES, userId: who.userId });
    const stored = (await this.files.readById(fileId))!;
    const r = await this.llm.readDocument({ kind: stored.kind as 'jpeg', data: stored.data }, who.userId);
    return { fileId, fileUrl: this.files.signedUrl(fileId), model: r.model, ...(await this.propose(r.extraction)) };
  }

  /** Propuesta a partir de la lectura (también la usa "cargar a mano" con renglones vacíos). */
  async propose(x: Extraction) {
    const dists = await this.distributors.find({ active: true }, { name: 1, cuit: 1 }).lean<DistributorDoc[]>();
    const cuit = (x.cuit ?? '').replace(/\D/g, '');
    const byName = (n: string) => dists.find((d) => normalizeSearch(d.name).includes(normalizeSearch(n)) || normalizeSearch(n).includes(normalizeSearch(d.name)));
    const dist = (cuit.length === 11 ? dists.find((d) => d.cuit.replace(/\D/g, '') === cuit) : undefined) ?? (x.supplierName ? byName(x.supplierName) : undefined) ?? null;
    const codes = dist ? await this.conn.model('SupplierCode').find({ distributorId: dist._id }).lean<{ code: string; productId: Types.ObjectId; variantId: Types.ObjectId }[]>() : [];
    const all = await this.products.find({ active: true }, { sku: 1, name: 1, brand: 1, variants: 1, searchText: 1 }).lean<ProductDoc[]>();

    const lines = await Promise.all(
      x.items.map(async (it) => {
        const code = (it.code ?? '').trim();
        let product: ProductDoc | null = null;
        let variantId: string | null = null;
        let match: 'codigo' | 'sku' | 'barcode' | 'texto' | null = null;
        const known = code ? codes.find((c) => c.code.toLowerCase() === code.toLowerCase()) : undefined;
        if (known) {
          product = all.find((p) => p._id.equals(known.productId)) ?? null;
          variantId = product ? String(known.variantId) : null;
          match = product ? 'codigo' : null;
        }
        if (!product && code) {
          product = all.find((p) => p.sku.toLowerCase() === code.toLowerCase()) ?? null;
          if (product) match = 'sku';
          else {
            const bc = await this.conn.model('Barcode').findById(code).lean<{ productId: Types.ObjectId; variantId: Types.ObjectId }>();
            if (bc) {
              product = all.find((p) => p._id.equals(bc.productId)) ?? null;
              variantId = String(bc.variantId);
              match = product ? 'barcode' : null;
            }
          }
        }
        if (!product) {
          // Texto: el producto con más palabras de la descripción; tiene que ganar claro (al menos 2 y sin empate).
          const ws = words(it.description).filter((w) => w.length >= 3);
          const scored = all.map((p) => ({ p, score: ws.filter((w) => p.searchText.includes(w)).length })).sort((a, b) => b.score - a.score);
          if (scored[0] && scored[0].score >= 2 && scored[0].score > (scored[1]?.score ?? 0)) {
            product = scored[0].p;
            match = 'texto';
          }
        }
        if (product && !variantId) variantId = variantFromText(product, it.description) ? String(variantFromText(product, it.description)!._id) : null;
        const variant = product?.variants.find((v) => String(v._id) === variantId);
        return {
          supplierCode: code,
          description: it.description,
          qty: Math.max(1, Math.round(it.qty)),
          unitCostCents: it.unitCost === null ? null : Math.max(0, Math.round(it.unitCost * 100)),
          productId: product ? String(product._id) : null,
          variantId: variant ? String(variant._id) : null,
          productName: product?.name ?? null,
          sku: product?.sku ?? null,
          variantName: variant?.name ?? null,
          variants: product ? product.variants.map((v) => ({ id: String(v._id), name: v.name })) : [],
          match: variant ? match : null,
        };
      }),
    );
    const docDate = /^(\d{2})\/(\d{2})\/(\d{4})$/.exec(x.docDate ?? '');
    const openPos = dist ? await this.pos.find({ distributorId: dist._id, status: op({ $in: OPEN }) }).sort({ createdAt: -1 }).lean<PurchaseOrderDoc[]>() : [];
    const duplicate = dist && x.docNumber ? await this.receipts.findOne({ distributorId: dist._id, docType: x.docType ?? 'Remito', docNumber: x.docNumber }, { number: 1 }).lean<GoodsReceiptDoc>() : null;
    return {
      supplierName: x.supplierName,
      cuit: x.cuit,
      distributorId: dist ? String(dist._id) : null,
      docType: x.docType ?? 'Remito',
      docNumber: x.docNumber ?? '',
      docDate: docDate ? `${docDate[3]}-${docDate[2]}-${docDate[1]}` : '',
      lines,
      openPurchaseOrders: openPos.map((p) => ({ id: String(p._id), number: p.number, pending: p.items.reduce((a, i) => a + Math.max(0, i.qtyOrdered - i.qtyReceived), 0) })),
      suggestedPurchaseOrderId: openPos[0] ? String(openPos[0]._id) : null,
      duplicateOf: duplicate?.number ?? null,
    };
  }

  /** 6.11 Confirmar el ingreso. Con `Idempotency-Key`: dos clics hacen un solo ingreso. */
  async createReceipt(input: GoodsReceiptInput, key: string | undefined, who: Who) {
    const r = await idempotent(this.conn, who.userId, key, (session) => this.createInTx(session, input, who, 'purchase_receipt'));
    await this.afterReceipt(r.id);
    return this.getReceipt(r.id);
  }

  /**
   * [CRÍTICO] Ingreso en una transacción: suma el stock (movimiento + último costo), actualiza el pedido vinculado
   * (cantidades recibidas y estado) y recuerda los códigos del proveedor. Todo o nada.
   */
  async createInTx(session: ClientSession, input: GoodsReceiptInput, who: Who, reason: 'purchase_receipt' | 'po_received') {
    const d = await this.distributors.findById(input.distributorId).session(session).lean<DistributorDoc>();
    if (!d) throw notFound('No existe ese distribuidor');
    if (input.docNumber && !input.force) {
      const dup = await this.receipts.findOne({ distributorId: d._id, docType: input.docType, docNumber: input.docNumber }, { number: 1 }).session(session).lean<GoodsReceiptDoc>();
      if (dup) throw new AppError('DUPLICATE', 409, `Ese comprobante ya se ingresó (${dup.number}). Si de verdad es otro, confirmalo igual.`, { receipt: dup.number });
    }
    const po = input.purchaseOrderId ? await this.findPo(input.purchaseOrderId, session) : null;
    if (po && (!po.distributorId.equals(d._id) || !OPEN.includes(po.status as (typeof OPEN)[number]))) throw badState('El pedido vinculado no es de este distribuidor o ya no está pendiente.');

    const ps = await this.products.find({ _id: op({ $in: input.lines.map((l) => new Types.ObjectId(l.productId)) }) }).session(session).lean<ProductDoc[]>();
    const _id = new Types.ObjectId();
    const number = `IN-${String(await nextNumber(this.conn, 'goods', session)).padStart(4, '0')}`;
    const lines: (Omit<GoodsReceiptLineDoc, "productId" | "variantId"> & { productId: Types.ObjectId; variantId: Types.ObjectId })[] = [];
    for (const l of input.lines) {
      const p = ps.find((x) => String(x._id) === l.productId);
      const v = p?.variants.find((x) => String(x._id) === l.variantId);
      if (!p || !v) throw new AppError('VALIDATION_ERROR', 400, `El renglón "${l.description || l.supplierCode}" tiene un producto que no existe.`);
      await applyStock(this.conn, session, { productId: p._id, variantId: v._id, qty: l.qty, reason, refType: 'goodsReceipt', refId: String(_id), note: `${number}${input.docNumber ? ` · ${input.docType} ${input.docNumber}` : ''}`, userId: who.userId });
      if (l.unitCostCents !== null && l.unitCostCents > 0) await this.products.updateOne({ _id: p._id }, { $set: { lastCostCents: l.unitCostCents } }, { session });
      if (l.supplierCode) {
        await this.conn.model('SupplierCode').updateOne({ distributorId: d._id, code: l.supplierCode }, { $set: { productId: p._id, variantId: v._id } }, { upsert: true, session });
      }
      lines.push({ ...l, productId: p._id, variantId: v._id, sku: p.sku, name: p.name, variantName: v.name });
    }
    if (po) {
      const items = po.items.map((i) => ({ ...i, qtyReceived: i.qtyReceived + lines.filter((l) => l.variantId.equals(i.variantId)).reduce((a, l) => a + l.qty, 0) }));
      const status = items.every((i) => i.qtyReceived >= i.qtyOrdered) ? 'recibido' : 'recibido_parcial';
      const u = await this.pos.updateOne({ _id: po._id, version: po.version }, { $set: { items, status }, $push: { receiptIds: _id }, $inc: { version: 1 } }, { session });
      if (u.modifiedCount !== 1) throw conflict();
    }
    await this.receipts.create(
      [{ _id, number, distributorId: d._id, docType: input.docType, docNumber: input.docNumber, docDate: input.docDate, purchaseOrderId: po?._id ?? null, fileId: input.fileId, extractedBy: input.extractedBy, lines, userId: new Types.ObjectId(who.userId), at: new Date() }],
      { session },
    );
    await this.audit.record(
      who,
      { action: 'goods_receipt.create', entity: 'goodsReceipt', entityId: String(_id), after: { number, distributor: d.name, doc: `${input.docType} ${input.docNumber}`.trim(), units: lines.reduce((a, l) => a + l.qty, 0), purchaseOrder: po?.number ?? null, extractedBy: input.extractedBy } },
      session,
    );
    return { id: String(_id) };
  }

  async listReceipts() {
    const rows = await this.receipts.find({}, { lines: 1, number: 1, distributorId: 1, docType: 1, docNumber: 1, at: 1, purchaseOrderId: 1, extractedBy: 1, userId: 1, fileId: 1 }).sort({ at: -1 }).limit(100).lean<GoodsReceiptDoc[]>();
    return this.receiptViews(rows);
  }

  async getReceipt(id: string) {
    const r = isValidObjectId(id) ? await this.receipts.findById(id).lean<GoodsReceiptDoc>() : null;
    if (!r) throw notFound('No existe ese ingreso');
    return (await this.receiptViews([r]))[0]!;
  }

  private async receiptViews(rows: GoodsReceiptDoc[]) {
    const [dists, pos, users] = await Promise.all([
      this.distributors.find({ _id: op({ $in: rows.map((r) => r.distributorId) }) }, { name: 1 }).lean<DistributorDoc[]>(),
      this.pos.find({ _id: op({ $in: rows.map((r) => r.purchaseOrderId).filter(Boolean) }) }, { number: 1, status: 1 }).lean<PurchaseOrderDoc[]>(),
      this.conn.model('User').find({ _id: op({ $in: rows.map((r) => r.userId).filter(Boolean) }) }, { name: 1 }).lean<{ _id: Types.ObjectId; name: string }[]>(),
    ]);
    return rows.map((r) => {
      const po = r.purchaseOrderId ? pos.find((p) => p._id.equals(r.purchaseOrderId!)) : undefined;
      return {
        id: String(r._id),
        number: r.number,
        distributorId: String(r.distributorId),
        distributorName: dists.find((d) => d._id.equals(r.distributorId))?.name ?? '—',
        docType: r.docType,
        docNumber: r.docNumber,
        docDate: r.docDate,
        purchaseOrder: po ? { id: String(po._id), number: po.number, status: po.status } : null,
        extractedBy: r.extractedBy,
        fileUrl: r.fileId ? this.files.signedUrl(r.fileId) : null,
        lines: r.lines.map((l) => ({ ...l, productId: String(l.productId), variantId: String(l.variantId) })),
        units: r.lines.reduce((a, l) => a + l.qty, 0),
        userName: users.find((u) => r.userId && u._id.equals(r.userId))?.name ?? null,
        at: r.at,
      };
    });
  }
}

@Controller()
export class PurchasingController {
  constructor(private readonly service: PurchasingService) {}

  // La lista de reposición es lectura de inventario (decisión 53): la ven todos los roles con acceso a Inventario.
  @Get('replenishment')
  replenishment(@Query(new Zod(replenishmentFilterSchema)) q: z.infer<typeof replenishmentFilterSchema>) {
    return this.service.replenishment(q);
  }

  @Get('distributors/:id/replenishment')
  distributorReplenishment(@Param('id') id: string, @Query(new Zod(replenishmentFilterSchema)) q: z.infer<typeof replenishmentFilterSchema>) {
    if (!isValidObjectId(id)) throw notFound('No existe ese distribuidor');
    return this.service.replenishment({ ...q, distributorId: id });
  }

  @Get('purchase-orders')
  @RequirePermission('purchasing.manage')
  listPos(@Query(new Zod(purchaseOrderFilterSchema)) q: z.infer<typeof purchaseOrderFilterSchema>) {
    return this.service.listPos(q);
  }

  @Get('purchase-orders/:id')
  @RequirePermission('purchasing.manage')
  getPo(@Param('id') id: string) {
    return this.service.getPo(id);
  }

  @Get('purchase-orders/:id/pdf')
  @RequirePermission('purchasing.manage')
  async poPdf(@Param('id') id: string, @Res() res: Response) {
    sendPdf(res, await this.service.poPdf(id));
  }

  @Post('purchase-orders')
  @RequirePermission('purchasing.manage')
  createPo(@Body(new Zod(purchaseOrderCreateSchema)) body: z.infer<typeof purchaseOrderCreateSchema>, @Auth() a: AuthContext, @Req() req: Request) {
    return this.service.createPo(body, whoOf(a, req));
  }

  @Post('purchase-orders/:id/cancel')
  @RequirePermission('purchasing.manage')
  cancelPo(@Param('id') id: string, @Body(new Zod(purchaseOrderCancelSchema)) body: z.infer<typeof purchaseOrderCancelSchema>, @Auth() a: AuthContext, @Req() req: Request) {
    return this.service.cancelPo(id, body, whoOf(a, req));
  }

  @Post('purchase-orders/:id/receive')
  @RequirePermission('purchasing.manage', 'goodsReceipts.create')
  receivePo(@Param('id') id: string, @Body(new Zod(purchaseOrderReceiveSchema)) body: z.infer<typeof purchaseOrderReceiveSchema>, @Headers('idempotency-key') key: string | undefined, @Auth() a: AuthContext, @Req() req: Request) {
    return this.service.receivePo(id, body, key, whoOf(a, req));
  }

  @Post('goods-receipts/extract')
  @RequirePermission('goodsReceipts.create')
  @UseInterceptors(FileInterceptor('file', { limits: { fileSize: RECEIPT_MAX_BYTES, files: 1 } }))
  extract(@UploadedFile() file: Express.Multer.File | undefined, @Auth() a: AuthContext, @Req() req: Request) {
    return this.service.extract(file, whoOf(a, req));
  }

  @Get('goods-receipts')
  @RequirePermission('goodsReceipts.create')
  listReceipts() {
    return this.service.listReceipts();
  }

  @Get('goods-receipts/:id')
  @RequirePermission('goodsReceipts.create')
  getReceipt(@Param('id') id: string) {
    return this.service.getReceipt(id);
  }

  @Post('goods-receipts')
  @RequirePermission('goodsReceipts.create')
  createReceipt(@Body(new Zod(goodsReceiptCreateSchema)) body: GoodsReceiptInput, @Headers('idempotency-key') key: string | undefined, @Auth() a: AuthContext, @Req() req: Request) {
    return this.service.createReceipt(body, key, whoOf(a, req));
  }
}
