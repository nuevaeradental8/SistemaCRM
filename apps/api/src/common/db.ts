import mongoose from 'mongoose';

/**
 * `sanitizeFilter` está activado globalmente (16.6): cualquier `$operador` en un filtro se neutraliza.
 * Los operadores que arma el propio servidor (nunca con datos crudos del cliente) se marcan con `op()`.
 */
export const op = <const T extends object>(filter: T): T => mongoose.trusted(filter) as T;
