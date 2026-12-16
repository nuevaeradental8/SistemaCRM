import { Schema, type ClientSession, type Connection, type Model } from 'mongoose';
import { AppError } from './errors';

// 3.6 [CRÍTICO] Numeración correlativa: { _id: 'remito:0003', seq }.
export const counterSchema = new Schema({ _id: String, seq: { type: Number, required: true } }, { versionKey: false });

type CounterModel = Model<{ _id: string; seq: number }>;
const model = (conn: Connection): CounterModel =>
  (conn.models.Counter as CounterModel | undefined) ?? (conn.model('Counter', counterSchema, 'counters') as unknown as CounterModel);

/** Siguiente número. Tiene que llamarse dentro de la transacción del comprobante. */
export async function nextNumber(conn: Connection, key: string, session: ClientSession): Promise<number> {
  const doc = await model(conn)
    .findOneAndUpdate({ _id: key }, { $inc: { seq: 1 } }, { upsert: true, returnDocument: 'after', session })
    .lean<{ seq: number }>();
  return doc!.seq;
}

/** Próximo número que se va a usar (sin reservarlo). */
export async function peekNext(conn: Connection, key: string): Promise<number> {
  const doc = await model(conn).findById(key).lean<{ seq: number }>();
  return (doc?.seq ?? 0) + 1;
}

/** Hace que el próximo número sea `next`. Solo avanza, nunca retrocede (7.11). Devuelve el próximo anterior. */
export async function advanceCounter(conn: Connection, key: string, next: number, session: ClientSession): Promise<number> {
  const target = next - 1;
  const before = await model(conn).findById(key).session(session).lean<{ seq: number }>();
  const current = before?.seq ?? 0;
  if (target <= current) {
    throw new AppError('COUNTER_BACKWARDS', 400, `La numeración solo puede avanzar. El próximo número ya es ${current + 1}.`);
  }
  // Dentro de la transacción: si otro proceso tocó el contador, hay conflicto de escritura y se reintenta.
  await model(conn).updateOne({ _id: key }, { $set: { seq: target } }, { upsert: true, session });
  return current + 1;
}

/** Clave del contador de remitos por punto de venta: remito:0003. */
export const remitoCounterKey = (pointOfSale: number) => `remito:${String(pointOfSale).padStart(4, '0')}`;
