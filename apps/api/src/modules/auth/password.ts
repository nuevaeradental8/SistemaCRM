import { dictionary } from '@zxcvbn-ts/language-common';
import * as argon2 from 'argon2';
import { AppError } from '../../common/errors';

// 16.1: argon2id con memoria ≥ 19 MiB e iteraciones ≥ 2.
export const ARGON2_OPTIONS = { type: argon2.argon2id, memoryCost: 19 * 1024, timeCost: 2, parallelism: 1 } as const;

export const hashSecret = (s: string) => argon2.hash(s, ARGON2_OPTIONS);
export const verifySecret = (hash: string, s: string) => argon2.verify(hash, s).catch(() => false);

/** Hash de referencia para igualar tiempos cuando el usuario no existe (no revela qué emails están cargados). */
let dummyHash: Promise<string> | undefined;
export const dummyVerify = async (s: string) => {
  dummyHash ??= hashSecret('ned-dummy-password-for-timing');
  await verifySecret(await dummyHash, s);
  return false;
};

// Lista local de las 10.000 contraseñas más comunes (sin llamadas externas), más algunas del negocio.
const COMMON = new Set([
  ...dictionary.passwords.slice(0, 10_000),
  'nuevaeradental',
  'nuevaera123',
  'odontologia',
  'mardelplata',
]);

export function assertStrongPassword(password: string, context: string[] = []) {
  const p = password.toLowerCase();
  const weak =
    password.length < 10 ||
    COMMON.has(p) ||
    /^(.)\1+$/.test(password) ||
    context.some((c) => c.length >= 4 && p.includes(c.toLowerCase()));
  if (weak) {
    throw new AppError(
      'WEAK_PASSWORD',
      400,
      'Esa contraseña es muy común o fácil de adivinar. Elegí otra de al menos 10 caracteres (puede ser una frase).',
    );
  }
}
