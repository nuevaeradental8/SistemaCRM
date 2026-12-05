import { Schema } from 'mongoose';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createTestApp, type TestApp } from './helpers';

let t: TestApp;
beforeAll(async () => {
  t = await createTestApp();
});
afterAll(() => t.close());

describe('withTransaction [CRÍTICO]', () => {
  it('confirma todo o nada', async () => {
    const { withTransaction } = await import('../src/common/transaction');
    const Thing = t.conn.model('Thing', new Schema({ n: Number }));
    await Thing.createCollection();

    await withTransaction(t.conn, async (session) => {
      await Thing.create([{ n: 1 }, { n: 2 }], { session, ordered: true });
    });
    expect(await Thing.countDocuments()).toBe(2);

    await expect(
      withTransaction(t.conn, async (session) => {
        await Thing.create([{ n: 3 }], { session });
        throw new Error('falla a mitad de camino');
      }),
    ).rejects.toThrow('falla a mitad de camino');
    expect(await Thing.countDocuments()).toBe(2);
  });
});

describe('contadores [CRÍTICO]', () => {
  it('50 números en paralelo, sin huecos ni repetidos', async () => {
    const { nextNumber } = await import('../src/common/counters');
    const { withTransaction } = await import('../src/common/transaction');
    const nums = await Promise.all(
      Array.from({ length: 50 }, () => withTransaction(t.conn, (s) => nextNumber(t.conn, 'remito:0003', s))),
    );
    expect([...nums].sort((a, b) => a - b)).toEqual(Array.from({ length: 50 }, (_, i) => i + 1));
  });

  it('un número tomado en una transacción que falla no se consume', async () => {
    const { nextNumber, peekNext } = await import('../src/common/counters');
    const { withTransaction } = await import('../src/common/transaction');
    const before = await peekNext(t.conn, 'quote');
    await expect(
      withTransaction(t.conn, async (s) => {
        await nextNumber(t.conn, 'quote', s);
        throw new Error('rollback');
      }),
    ).rejects.toThrow();
    expect(await peekNext(t.conn, 'quote')).toBe(before);
  });

  it('la numeración solo avanza', async () => {
    const { advanceCounter, nextNumber, peekNext } = await import('../src/common/counters');
    const { withTransaction } = await import('../src/common/transaction');
    await withTransaction(t.conn, (s) => advanceCounter(t.conn, 'po', 100, s));
    expect(await peekNext(t.conn, 'po')).toBe(100);
    await expect(withTransaction(t.conn, (s) => advanceCounter(t.conn, 'po', 50, s))).rejects.toMatchObject({ code: 'COUNTER_BACKWARDS' });
    await expect(withTransaction(t.conn, (s) => advanceCounter(t.conn, 'po', 100, s))).rejects.toMatchObject({ code: 'COUNTER_BACKWARDS' });
    expect(await withTransaction(t.conn, (s) => nextNumber(t.conn, 'po', s))).toBe(100);
  });
});

describe('cifrado de campos', () => {
  it('ida y vuelta, rotación por keyId y detección de manipulación', async () => {
    const { encryptField, decryptField } = await import('../src/common/crypto');
    const enc = encryptField('clave-secreta-del-proveedor');
    expect(enc.keyId).toBe('k1');
    expect(enc.data).not.toContain('secreta');
    expect(decryptField(enc)).toBe('clave-secreta-del-proveedor');

    // Un valor cifrado con una clave anterior se sigue pudiendo leer.
    const { config } = await import('../src/common/config');
    config().FIELD_ENCRYPTION_ACTIVE_KEY = 'k0';
    const old = encryptField('vieja');
    config().FIELD_ENCRYPTION_ACTIVE_KEY = 'k1';
    expect(old.keyId).toBe('k0');
    expect(decryptField(old)).toBe('vieja');

    const tampered = { ...enc, data: Buffer.from('otra cosa').toString('base64') };
    expect(() => decryptField(tampered)).toThrow();
  });
});

describe('archivos', () => {
  it('detecta el tipo real por magic bytes', async () => {
    const { detectKind } = await import('../src/modules/files/files.service');
    expect(detectKind(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0]))).toBe('png');
    expect(detectKind(Buffer.from('%PDF-1.7'))).toBe('pdf');
    expect(detectKind(Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"></svg>'))).toBe('svg');
    expect(detectKind(Buffer.from('<svg onload="alert(1)"></svg>'))).toBeNull();
    expect(detectKind(Buffer.from('MZ ejecutable'))).toBeNull();
  });
});
