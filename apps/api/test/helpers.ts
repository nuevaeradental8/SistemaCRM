import 'reflect-metadata';
import { getConnectionToken } from '@nestjs/mongoose';
import type { NestExpressApplication } from '@nestjs/platform-express';
import { Test } from '@nestjs/testing';
import type { HUMAN_ROLES } from '@ned/shared';
import { randomBytes } from 'node:crypto';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Connection, Model } from 'mongoose';
import request from 'supertest';
import { inject } from 'vitest';
import { META_APP_SECRET, META_PHONE_ID, META_TOKEN, META_VERIFY_TOKEN, startMetaSim, type MetaSim } from './meta-sim';

/** Configura el entorno antes de importar la app (config() se lee una sola vez por archivo de test). */
export function testEnv() {
  const base = inject('mongoUri');
  const db = `ned_test_${randomBytes(4).toString('hex')}`;
  const url = new URL(base);
  url.pathname = `/${db}`;
  Object.assign(process.env, {
    NODE_ENV: 'test',
    APP_URL: 'http://localhost:5173',
    MONGODB_URI: url.toString(),
    JWT_SECRET: randomBytes(48).toString('base64'),
    FIELD_ENCRYPTION_KEYS: JSON.stringify({ k1: randomBytes(32).toString('base64'), k0: randomBytes(32).toString('base64') }),
    FIELD_ENCRYPTION_ACTIVE_KEY: 'k1',
    FILE_URL_SIGNING_KEY: randomBytes(32).toString('base64'),
    SMTP_URL: 'smtp://localhost:1',
    MAIL_FROM: 'Test <test@localhost>',
    UPLOADS_DIR: mkdtempSync(join(tmpdir(), 'ned-uploads-')),
    // La cola procesa rápido en los tests; ARCA tiene timeout corto (el simulador lo provoca a propósito).
    JOBS_PROCESS_EVERY_MS: '200',
    ARCA_TIMEOUT_MS: '800',
    LLM_PROVIDER: 'fake',
  });
}

export const PASSWORD = 'caballo-bateria-grapa-correcta';

export interface TestApp {
  app: NestExpressApplication;
  conn: Connection;
  outbox: { to: string; subject: string; text: string }[];
  http: () => ReturnType<typeof request>;
  /** Simulador de la Cloud API de WhatsApp (Meta). */
  meta: MetaSim;
  close: () => Promise<void>;
}

export async function createTestApp(): Promise<TestApp> {
  testEnv();
  // WhatsApp apunta al simulador de Meta (y permite webhooks salientes a localhost, para el receptor de prueba).
  const meta = await startMetaSim();
  Object.assign(process.env, {
    META_GRAPH_URL: meta.url,
    WHATSAPP_TOKEN: META_TOKEN,
    WHATSAPP_PHONE_NUMBER_ID: META_PHONE_ID,
    WHATSAPP_APP_SECRET: META_APP_SECRET,
    WHATSAPP_VERIFY_TOKEN: META_VERIFY_TOKEN,
    WEBHOOKS_ALLOW_PRIVATE: 'true',
  });
  const { AppModule } = await import('../src/app.module');
  const { setupApp } = await import('../src/setup');
  const { MailService } = await import('../src/modules/mail/mail.service');
  const mod = await Test.createTestingModule({ imports: [AppModule] }).compile();
  const app = mod.createNestApplication<NestExpressApplication>({ logger: false, rawBody: true });
  setupApp(app);
  await app.init();
  const conn = app.get<Connection>(getConnectionToken());
  await Promise.all(Object.values(conn.models).map((m) => m.init()));
  const mail = app.get(MailService);
  mail.outbox = [];
  return {
    app,
    conn,
    outbox: mail.outbox,
    http: () => request(app.getHttpServer()),
    meta,
    close: async () => {
      await conn.dropDatabase();
      await conn.useDb(`${conn.name}_audit`).dropDatabase();
      await app.close();
      await meta.close();
    },
  };
}

export interface UserOpts {
  role?: (typeof HUMAN_ROLES)[number] | 'bot';
  email?: string;
  name?: string;
  permissions?: string[];
  pin?: string;
}

export async function createUser(t: TestApp, opts: UserOpts = {}) {
  const { hashSecret } = await import('../src/modules/auth/password');
  const users = t.conn.model('User') as unknown as Model<Record<string, unknown> & { _id: unknown }>;
  const role = opts.role ?? 'admin';
  const email = opts.email ?? `${role}-${randomBytes(3).toString('hex')}@test.local`;
  const u = await users.create({
    name: opts.name ?? `Usuario ${role}`,
    email,
    role,
    passwordHash: await hashSecret(PASSWORD),
    permissions: opts.permissions ?? [],
    pinHash: opts.pin ? await hashSecret(opts.pin) : null,
  });
  return { id: String(u._id), email };
}

/** Inicia sesión y devuelve el access token y la cookie de refresh. */
export async function login(t: TestApp, email: string, password = PASSWORD) {
  const { resetAllLimits } = await import('../src/common/rate-limit');
  resetAllLimits(); // todos los tests piden desde 127.0.0.1
  const res = await t.http().post('/api/v1/auth/login').send({ email, password });
  if (res.status !== 200) throw new Error(`login ${res.status}: ${JSON.stringify(res.body)}`);
  const cookie = refreshCookieOf(res.headers['set-cookie']);
  return { token: res.body.accessToken as string, cookie: cookie! };
}

export function refreshCookieOf(setCookie: unknown): string | undefined {
  const list = Array.isArray(setCookie) ? (setCookie as string[]) : setCookie ? [String(setCookie)] : [];
  return list.find((c) => c.startsWith('ned_rt='))?.split(';')[0];
}

export async function loginAs(t: TestApp, role: UserOpts['role'] = 'admin', extra: UserOpts = {}) {
  const u = await createUser(t, { ...extra, role });
  return { ...u, ...(await login(t, u.email)) };
}

export async function reauth(t: TestApp, token: string) {
  const r = await t.http().post('/api/v1/auth/reauth').set('Authorization', `Bearer ${token}`).send({ password: PASSWORD });
  if (r.status !== 204) throw new Error(`reauth ${r.status}`);
}

export const bearer = (token: string) => ({ Authorization: `Bearer ${token}` });
export const XHR = { 'X-Requested-With': 'XMLHttpRequest' };
