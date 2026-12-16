import { Types, type ClientSession, type Connection, type Model } from 'mongoose';
import { op } from '../../common/db';
import { AppError } from '../../common/errors';
import type { ProductDoc, StockReason } from './models';

export interface StockChange {
  productId: string | Types.ObjectId;
  variantId: string | Types.ObjectId;
  /** + entrada / − salida. Entero distinto de cero. */
  qty: number;
  reason: StockReason;
  refType?: string | null;
  refId?: string | null;
  note?: string;
  userId?: string | null;
}

export interface StockResult {
  balanceAfter: number;
  sku: string;
  variantName: string;
}

/**
 * [CRÍTICO] 5.5 y 6.1.3: la ÚNICA forma de cambiar stock. Descuento atómico condicionado (nunca queda negativo)
 * y un movimiento en el libro, dentro de la transacción que recibe. La usan ajustes, importaciones y,
 * en las etapas siguientes, pedidos, mostrador, ingresos y devoluciones.
 */
export async function applyStock(conn: Connection, session: ClientSession, c: StockChange): Promise<StockResult> {
  if (!Number.isInteger(c.qty) || c.qty === 0) throw new Error('applyStock: cantidad inválida');
  const Product = conn.model('Product') as Model<ProductDoc>;
  const productId = new Types.ObjectId(String(c.productId));
  const variantId = new Types.ObjectId(String(c.variantId));

  const updated = await Product.findOneAndUpdate(
    { _id: productId, variants: op({ $elemMatch: { _id: variantId, ...(c.qty < 0 && { stock: { $gte: -c.qty } }) } }) },
    { $inc: { 'variants.$.stock': c.qty } },
    { returnDocument: 'after', session, projection: { sku: 1, variants: 1 } },
  ).lean<Pick<ProductDoc, 'sku' | 'variants'>>();

  if (!updated) {
    const current = await Product.findById(productId, { sku: 1, name: 1, variants: 1 }).session(session).lean<ProductDoc>();
    const v = current?.variants.find((x) => x._id.equals(variantId));
    if (!current || !v) throw new AppError('NOT_FOUND', 404, 'No existe ese producto o variante');
    throw new AppError('INSUFFICIENT_STOCK', 409, `No hay stock suficiente de ${current.name} ${v.name}`, [
      { sku: current.sku, variant: v.name, available: v.stock, requested: -c.qty },
    ]);
  }
  const v = updated.variants.find((x) => x._id.equals(variantId))!;
  await conn.model('StockMovement').create(
    [
      {
        productId,
        variantId,
        sku: updated.sku,
        variantName: v.name,
        qty: c.qty,
        balanceAfter: v.stock,
        reason: c.reason,
        refType: c.refType ?? null,
        refId: c.refId ?? null,
        note: c.note ?? '',
        userId: c.userId ? new Types.ObjectId(c.userId) : null,
        at: new Date(),
      },
    ],
    { session },
  );
  return { balanceAfter: v.stock, sku: updated.sku, variantName: v.name };
}

/** 6.1.3: antes de descontar, el detalle completo de faltantes (INSUFFICIENT_STOCK). No descuenta nada. */
export async function assertStock(
  conn: Connection,
  session: ClientSession,
  items: { productId: Types.ObjectId; variantId: Types.ObjectId; qty: number; sku: string; name: string; variantName: string }[],
) {
  const products = await (conn.model('Product') as Model<ProductDoc>)
    .find({ _id: op({ $in: items.map((l) => l.productId) }) }, { name: 1, sku: 1, variants: 1 })
    .session(session)
    .lean<ProductDoc[]>();
  const missing = items.flatMap((l) => {
    const p = products.find((x) => x._id.equals(l.productId));
    const v = p?.variants.find((x) => x._id.equals(l.variantId));
    const available = v?.stock ?? 0;
    return available < l.qty ? [{ sku: l.sku, name: l.name, variant: l.variantName, requested: l.qty, available }] : [];
  });
  if (missing.length) {
    throw new AppError('INSUFFICIENT_STOCK', 409, `No hay stock suficiente: ${missing.map((m) => `${m.name} ${m.variant} (pide ${m.requested}, hay ${m.available})`).join('; ')}.`, missing);
  }
}
