import { lineNet, priceOverrideCheck, totalsOf, type LineInput, type Permission } from '@ned/shared';
import { Types, type ClientSession, type Connection, type Model } from 'mongoose';
import { op } from '../../common/db';
import { AppError, forbidden } from '../../common/errors';
import type { ProductDoc } from '../inventory/models';
import type { SettingsData } from '../settings/settings.model';
import type { Request } from 'express';
import { clientIp, type AuthContext } from '../../common/auth-context';
import type { LineItemDoc, TotalsDoc } from './models';

export interface Who {
  userId: string;
  ip?: string;
  name: string;
  role: string;
  permissions: readonly Permission[];
}

export const whoOf = (a: AuthContext, req: Request): Who => ({ userId: a.userId, ip: clientIp(req), name: a.name, role: a.role, permissions: a.permissions });

/**
 * Arma los renglones de un pedido o presupuesto (7.1) con el precio fijado:
 * - un renglón que ya estaba conserva su precio, su precio de lista de referencia y su IVA aunque la lista cambie;
 * - un renglón nuevo, o uno al que se le cambió el precio, toma como referencia la lista vigente.
 * Controla el permiso de cambiar precios y descuentos solo sobre lo que cambió (lines.priceOverride y
 * lines.priceOverrideUnlimited por encima del umbral o bajo costo).
 */
export async function buildLines(
  conn: Connection,
  session: ClientSession | null,
  input: LineInput[],
  opts: { previous?: LineItemDoc[]; discountPct: number; previousDiscountPct?: number; settings: SettingsData; who: Who },
): Promise<{ items: LineItemDoc[]; totals: TotalsDoc }> {
  const Product = conn.model('Product') as Model<ProductDoc>;
  const ids = [...new Set(input.map((l) => l.productId))];
  const products = await Product.find({ _id: op({ $in: ids.map((i) => new Types.ObjectId(i)) }) }, { sku: 1, name: 1, priceCents: 1, vatRate: 1, lastCostCents: 1, active: 1, variants: 1 })
    .session(session)
    .lean<ProductDoc[]>();
  const byId = new Map(products.map((p) => [String(p._id), p]));
  const prev = new Map((opts.previous ?? []).map((l) => [String(l.variantId), l]));
  const generalChanged = (opts.previousDiscountPct ?? 0) !== opts.discountPct || !opts.previous;
  const { maxDiscountPct } = opts.settings.limits;
  const { allowBelowCost } = opts.settings.sales;
  let needs = 'none' as 'none' | 'override' | 'unlimited';
  const offending: string[] = [];

  const items = input.map((l): LineItemDoc => {
    const p = byId.get(l.productId);
    const v = p?.variants.find((x) => String(x._id) === l.variantId);
    const before = prev.get(l.variantId);
    if (!p || !v) throw new AppError('VALIDATION_ERROR', 400, 'Uno de los productos ya no existe. Quitalo del renglón.');
    if (!before && !p.active) throw new AppError('VALIDATION_ERROR', 400, `${p.name} está desactivado: no se puede agregar.`);
    const discountPct = l.discountPct ?? 0;
    const unitPriceCents = l.unitPriceCents ?? before?.unitPriceCents ?? p.priceCents;
    const priceChanged = !before || unitPriceCents !== before.unitPriceCents;
    const listPriceCentsAtEntry = before && !priceChanged ? before.listPriceCentsAtEntry : p.priceCents;
    const item: LineItemDoc = {
      productId: p._id,
      variantId: v._id,
      sku: before?.sku ?? p.sku,
      name: before?.name ?? p.name,
      variantName: before?.variantName ?? v.name,
      qty: l.qty,
      unitPriceCents,
      listPriceCentsAtEntry,
      discountPct,
      vatRate: before?.vatRate ?? p.vatRate,
      lineNetCents: lineNet(unitPriceCents, l.qty, discountPct),
    };
    if (!before || priceChanged || discountPct !== before.discountPct || generalChanged) {
      const r = priceOverrideCheck({ ...item, costCents: p.lastCostCents }, opts.discountPct, maxDiscountPct, allowBelowCost);
      if (r.needsUnlimited) {
        needs = 'unlimited';
        offending.push(`${item.name} ${item.variantName} (${r.belowCost ? 'bajo costo' : `${r.effectivePct}%`})`);
      } else if (r.needsOverride && needs === 'none') needs = 'override';
    }
    return item;
  });

  const perms = opts.who.permissions;
  if (needs === 'unlimited' && !perms.includes('lines.priceOverrideUnlimited')) {
    throw forbidden(`Supera el descuento máximo de ${maxDiscountPct}% o queda bajo costo: ${offending.join(', ')}. Lo tiene que autorizar un administrador.`);
  }
  if (needs !== 'none' && !perms.includes('lines.priceOverride')) throw forbidden('No tenés permiso para cambiar precios ni aplicar descuentos.');
  return { items, totals: totalsOf(items, opts.discountPct) };
}

/** Vista de un renglón para el frontend. */
export const lineView = (l: LineItemDoc) => ({ ...l, productId: String(l.productId), variantId: String(l.variantId) });

const TZ = 'America/Argentina/Buenos_Aires';
/** Hoy en hora Argentina, 'YYYY-MM-DD'. */
export const todayAR = (d = new Date()) => new Intl.DateTimeFormat('en-CA', { timeZone: TZ }).format(d);
/** Hora Argentina 'HH:MM'. */
export const timeAR = (d = new Date()) => new Intl.DateTimeFormat('en-GB', { timeZone: TZ, hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).format(d);
/** Suma días a una fecha 'YYYY-MM-DD'. */
export const addDays = (date: string, days: number) => new Date(Date.parse(`${date}T12:00:00Z`) + days * 86_400_000).toISOString().slice(0, 10);
/** Fin del día 'YYYY-MM-DD' en hora Argentina (UTC−3, sin horario de verano). */
export const endOfDayAR = (date: string) => new Date(`${date}T23:59:59.999-03:00`);
