// Servidor para los tests E2E de Playwright: API real contra un replica set en memoria, con los 4 usuarios
// de la demo. No usa Docker ni el .env. Uso: pnpm --filter @ned/api e2e:server
import 'reflect-metadata';
import { NestFactory } from '@nestjs/core';
import type { NestExpressApplication } from '@nestjs/platform-express';
import { getConnectionToken } from '@nestjs/mongoose';
import { MongoMemoryReplSet } from 'mongodb-memory-server';
import { randomBytes } from 'node:crypto';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Connection } from 'mongoose';

export const E2E_PASSWORD = 'frase-de-prueba-e2e';
export const E2E_PIN = '2580';

async function main() {
  const rs = await MongoMemoryReplSet.create({ replSet: { count: 1, storageEngine: 'wiredTiger' } });
  const uri = new URL(rs.getUri());
  uri.pathname = '/ned_e2e';
  Object.assign(process.env, {
    NODE_ENV: 'test',
    PORT: process.env.PORT ?? '3000',
    APP_URL: process.env.APP_URL ?? 'http://localhost:4173',
    MONGODB_URI: uri.toString(),
    JWT_SECRET: randomBytes(48).toString('base64'),
    FIELD_ENCRYPTION_KEYS: JSON.stringify({ k1: randomBytes(32).toString('base64') }),
    FIELD_ENCRYPTION_ACTIVE_KEY: 'k1',
    FILE_URL_SIGNING_KEY: randomBytes(32).toString('base64'),
    SMTP_URL: 'smtp://localhost:1',
    MAIL_FROM: 'E2E <e2e@localhost>',
    UPLOADS_DIR: mkdtempSync(join(tmpdir(), 'ned-e2e-')),
  });

  const { AppModule } = await import('../src/app.module');
  const { setupApp } = await import('../src/setup');
  const { MailService } = await import('../src/modules/mail/mail.service');
  const { hashSecret } = await import('../src/modules/auth/password');

  const app = await NestFactory.create<NestExpressApplication>(AppModule, { logger: ['error', 'warn'], bufferLogs: true });
  setupApp(app);
  app.get(MailService).outbox = []; // los emails quedan en memoria
  const conn = app.get<Connection>(getConnectionToken());
  const [passwordHash, pinHash] = await Promise.all([hashSecret(E2E_PASSWORD), hashSecret(E2E_PIN)]);
  await conn.model('User').insertMany([
    { name: 'Marina', email: 'marina@ejemplo.test', role: 'admin', passwordHash, pinHash, example: true },
    { name: 'Julián', email: 'julian@ejemplo.test', role: 'ventas', passwordHash, pinHash, example: true },
    { name: 'Sofía', email: 'sofia@ejemplo.test', role: 'ventas', passwordHash, pinHash, example: true },
    { name: 'Hernán', email: 'hernan@ejemplo.test', role: 'deposito', passwordHash, pinHash, example: true },
    { name: 'Cristian', email: 'cristian@ejemplo.test', role: 'reparto', passwordHash, pinHash, example: true },
  ]);
  const { seedCustomers, seedInventory, seedOrders, seedSales } = await import('../src/cli/example-data');
  await seedInventory(conn);
  await seedCustomers(conn);
  await seedOrders(conn);
  await seedSales(conn);
  // Un presupuesto vencido por perfil de Playwright (escritorio y celular renuevan uno cada uno).
  const vencido = await conn.collection('quotes').findOne({ status: 'vencido' });
  if (vencido) {
    const { nextNumber } = await import('../src/common/counters');
    const { _id, ...rest } = vencido;
    const n = await conn.transaction((session) => nextNumber(conn, 'quote', session));
    await conn.collection('quotes').insertOne({ ...rest, number: `PR-${String(n).padStart(4, '0')}` });
  }
  // Todos los navegadores de Playwright piden desde 127.0.0.1: el límite de login por IP (20 cada 15 min)
  // cortaría la corrida. Los límites se prueban en los tests de integración, no acá.
  const { resetAllLimits } = await import('../src/common/rate-limit');
  setInterval(resetAllLimits, 2000).unref();
  await app.listen(Number(process.env.PORT));
  console.log(`API de E2E lista en :${process.env.PORT}`);

  const stop = async () => {
    await app.close();
    await rs.stop();
    process.exit(0);
  };
  process.on('SIGINT', stop);
  process.on('SIGTERM', stop);
}

void main();
