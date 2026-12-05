// 16.9: el usuario `app` de la base no puede borrar ni modificar el auditLog.
// Necesita el Mongo de docker-compose.dev.yml (con --auth y el rol de deploy/mongo/init.js).
// Uso: pnpm db:up && pnpm --filter @ned/api test:docker
import mongoose from 'mongoose';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

const uri = process.env.MONGODB_URI;

describe.skipIf(!uri)('auditLog solo inserción (Mongo real con roles)', () => {
  let conn: mongoose.Connection;
  beforeAll(async () => {
    conn = await mongoose.createConnection(uri!).asPromise();
  });
  afterAll(() => conn?.close());

  const audit = () => conn.useDb(`${conn.name}_audit`).collection('auditLog');

  it('app puede insertar y leer', async () => {
    const r = await audit().insertOne({ at: new Date(), action: 'test.docker', userId: null });
    expect(r.acknowledged).toBe(true);
    expect(await audit().findOne({ _id: r.insertedId })).not.toBeNull();
  });

  it('app no puede borrar, modificar ni eliminar la colección', async () => {
    await expect(audit().deleteMany({ action: 'test.docker' })).rejects.toThrow(/not authorized|Unauthorized/i);
    await expect(audit().updateMany({}, { $set: { action: 'x' } })).rejects.toThrow(/not authorized|Unauthorized/i);
    await expect(audit().drop()).rejects.toThrow(/not authorized|Unauthorized/i);
  });

  it('la base corre como replica set (transacciones disponibles)', async () => {
    const hello = await conn.db!.admin().command({ hello: 1 });
    expect(hello.setName).toBe('rs0');
  });
});
