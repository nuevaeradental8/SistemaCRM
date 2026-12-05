import type { ClientSession, Connection } from 'mongoose';

/**
 * [CRÍTICO] 3.5. Ejecuta `fn` en una transacción con snapshot + majority.
 * `connection.transaction` usa `session.withTransaction`, que reintenta ante TransientTransactionError
 * y UnknownTransactionCommitResult, y además restaura el estado de los documentos de Mongoose si reintenta.
 * `fn` puede correr más de una vez: no tiene que tener efectos fuera de la base (encolar avisos va después del commit).
 */
export function withTransaction<T>(conn: Connection, fn: (session: ClientSession) => Promise<T>): Promise<T> {
  return conn.transaction(fn, {
    readConcern: { level: 'snapshot' },
    writeConcern: { w: 'majority' },
    readPreference: 'primary',
  });
}
