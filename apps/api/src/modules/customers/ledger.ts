import type { LedgerType } from '@ned/shared';
import { Types, type ClientSession, type Connection, type Model } from 'mongoose';
import { op } from '../../common/db';
import { AppError, notFound } from '../../common/errors';
import { withTransaction } from '../../common/transaction';
import type { CustomerDoc, LedgerEntryDoc } from './models';

export interface LedgerPost {
  customerId: string | Types.ObjectId;
  type: LedgerType;
  /** Aumenta la deuda. */
  debitCents?: number;
  /** Reduce la deuda. */
  creditCents?: number;
  refType?: string | null;
  refId?: Types.ObjectId | null;
  refNumber?: string;
  description: string;
  docDate?: Date | null;
  reversalOf?: Types.ObjectId | null;
  userId?: string | null;
  /** `check`: un débito que deja el saldo por encima del tope se rechaza con CREDIT_LIMIT_EXCEEDED. */
  limit?: 'check' | 'skip';
}

export interface CreditExceeded {
  balance: number;
  total: number;
  limit: number;
  excess: number;
}

/**
 * [CRÍTICO] 5.14: la ÚNICA forma de escribir en la cuenta corriente. Actualiza el saldo cacheado del cliente
 * con un `$inc` atómico (condicionado al tope si `limit: 'check'`) y agrega el asiento con el saldo resultante,
 * dentro de la transacción que recibe. Dos débitos simultáneos que juntos superan el tope chocan en el mismo
 * documento: la transacción que reintenta vuelve a evaluar la condición con el saldo nuevo.
 * La usan cobros y ajustes; en las etapas siguientes, remitos, mostrador, facturas y devoluciones.
 */
export async function postLedger(conn: Connection, session: ClientSession, p: LedgerPost) {
  const debit = p.debitCents ?? 0;
  const credit = p.creditCents ?? 0;
  if (!Number.isInteger(debit) || !Number.isInteger(credit) || debit < 0 || credit < 0 || debit + credit === 0 || (debit && credit)) {
    throw new Error('postLedger: importes inválidos');
  }
  const Customer = conn.model('Customer') as Model<CustomerDoc>;
  const customerId = new Types.ObjectId(String(p.customerId));
  const delta = debit - credit;
  const check = p.limit === 'check' && delta > 0;

  const updated = await Customer.findOneAndUpdate(
    {
      _id: customerId,
      system: false,
      ...(check && { $expr: op({ $lte: [{ $add: ['$balanceCents', delta] }, '$creditLimitCents'] }) }),
    },
    { $inc: { balanceCents: delta } },
    { returnDocument: 'after', session, projection: { balanceCents: 1, creditLimitCents: 1 } },
  ).lean<Pick<CustomerDoc, 'balanceCents' | 'creditLimitCents'>>();

  if (!updated) {
    const c = await Customer.findById(customerId, { balanceCents: 1, creditLimitCents: 1, system: 1 }).session(session).lean<CustomerDoc>();
    if (!c) throw notFound('No existe ese cliente');
    if (c.system) throw new AppError('VALIDATION_ERROR', 400, 'Consumidor final no tiene cuenta corriente');
    throw creditExceeded({ balance: c.balanceCents, total: delta, limit: c.creditLimitCents });
  }
  const [entry] = await (conn.model('LedgerEntry') as Model<LedgerEntryDoc>).create(
    [
      {
        customerId,
        at: new Date(),
        docDate: p.docDate ?? null,
        type: p.type,
        debitCents: debit,
        creditCents: credit,
        balanceAfterCents: updated.balanceCents,
        refType: p.refType ?? null,
        refId: p.refId ?? null,
        refNumber: p.refNumber ?? '',
        description: p.description,
        reversalOf: p.reversalOf ?? null,
        userId: p.userId ? new Types.ObjectId(p.userId) : null,
      },
    ],
    { session },
  );
  return { entry: entry!, balanceAfterCents: updated.balanceCents, creditLimitCents: updated.creditLimitCents };
}

export function creditExceeded(x: { balance: number; total: number; limit: number }) {
  const d: CreditExceeded = { ...x, excess: x.balance + x.total - x.limit };
  return new AppError('CREDIT_LIMIT_EXCEEDED', 409, x.limit === 0 ? 'El cliente no tiene cuenta corriente habilitada (tope $0).' : 'Supera el tope de cuenta corriente del cliente.', d);
}

/**
 * Idempotency-Key: si la misma clave ya se usó (mismo usuario, últimas 24 h) devuelve la respuesta guardada
 * sin volver a ejecutar. La respuesta se guarda en la misma transacción que la operación.
 */
export async function idempotent<T>(conn: Connection, userId: string, key: string | undefined, fn: (session: ClientSession) => Promise<T>): Promise<T> {
  if (key !== undefined && !/^[\w-]{8,100}$/.test(key)) throw new AppError('VALIDATION_ERROR', 400, 'Idempotency-Key inválida');
  const Keys = conn.model('IdempotencyKey') as unknown as Model<{ _id: string; response: unknown }>;
  const id = key ? `${userId}:${key}` : null;
  const stored = async (): Promise<T | null> => (id ? (((await Keys.findById(id).lean()) as { response: T } | null)?.response ?? null) : null);
  const previous = await stored();
  if (previous !== null) return previous;
  try {
    return await withTransaction(conn, async (session) => {
      const result = await fn(session);
      if (id) await Keys.create([{ _id: id, response: result }], { session });
      return result;
    });
  } catch (e) {
    // Dos pedidos simultáneos con la misma clave: el segundo choca (índice único, conflicto de escritura o una
    // validación que ya ve lo que hizo el primero). Si la clave ya tiene respuesta guardada, se devuelve esa.
    if (id) {
      const r = await stored();
      if (r !== null) return r;
    }
    throw e;
  }
}
