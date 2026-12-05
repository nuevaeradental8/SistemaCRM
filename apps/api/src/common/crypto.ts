import { createCipheriv, createDecipheriv, createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { config } from './config';

/** Token aleatorio de 256 bits, apto para URL. */
export const randomToken = (bytes = 32) => randomBytes(bytes).toString('base64url');

/** SHA-256 en hex, para guardar tokens de un solo uso sin tenerlos en claro. */
export const sha256 = (s: string) => createHash('sha256').update(s).digest('hex');

export function safeEqual(a: string, b: string): boolean {
  const ab = Buffer.from(a);
  const bb = Buffer.from(b);
  return ab.length === bb.length && timingSafeEqual(ab, bb);
}

export const hmac = (key: Buffer | string, data: string) => createHmac('sha256', key).update(data).digest('base64url');

/** Valor cifrado a nivel de campo (16.5): AES-256-GCM con keyId para rotar claves. */
export interface EncryptedField {
  keyId: string;
  iv: string;
  tag: string;
  data: string;
}

export function encryptField(plain: string): EncryptedField {
  const { FIELD_ENCRYPTION_KEYS: keys, FIELD_ENCRYPTION_ACTIVE_KEY: keyId } = config();
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', keys[keyId]!, iv);
  const data = Buffer.concat([cipher.update(plain, 'utf8'), cipher.final()]);
  return { keyId, iv: iv.toString('base64'), tag: cipher.getAuthTag().toString('base64'), data: data.toString('base64') };
}

export function decryptField(enc: EncryptedField): string {
  const key = config().FIELD_ENCRYPTION_KEYS[enc.keyId];
  if (!key) throw new Error(`No existe la clave de cifrado ${enc.keyId}`);
  const decipher = createDecipheriv('aes-256-gcm', key, Buffer.from(enc.iv, 'base64'));
  decipher.setAuthTag(Buffer.from(enc.tag, 'base64'));
  return Buffer.concat([decipher.update(Buffer.from(enc.data, 'base64')), decipher.final()]).toString('utf8');
}
