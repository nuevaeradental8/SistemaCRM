import type { AddressInfo } from 'node:net';
import { io, type Socket } from 'socket.io-client';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { bearer, createTestApp, loginAs, reauth, type TestApp } from './helpers';

let t: TestApp;
let admin: Awaited<ReturnType<typeof loginAs>>;
beforeAll(async () => {
  t = await createTestApp();
  admin = await loginAs(t, 'admin');
});
afterAll(() => t.close());

const audit = () => t.conn.useDb(`${t.conn.name}_audit`).collection('auditLog');
const PNG = Buffer.from('89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000d4944415478da63f8ffff3f0005fe02fea7d6a4a50000000049454e44ae426082', 'hex');

describe('configuración (7.11)', () => {
  it('el admin ve la configuración con valores "a confirmar", contadores y sin secretos', async () => {
    const r = await t.http().get('/api/v1/settings').set(bearer(admin.token));
    expect(r.status).toBe(200);
    expect(r.body.business.name).toBe('Nueva Era Dental');
    expect(r.body.toConfirm).toContain('business.cuit');
    expect(r.body.counters).toMatchObject({ quote: 1, remito: 1, po: 1, return: 1 });
    expect(JSON.stringify(r.body)).not.toMatch(/tokenHash|Enc"/);
  });

  it('cualquier usuario ve la parte pública, pero no la completa', async () => {
    const v = await loginAs(t, 'ventas');
    expect((await t.http().get('/api/v1/settings/public').set(bearer(v.token))).body.security).toEqual({ idleLogoutHours: 8, screenLockMinutes: 10 });
    expect((await t.http().get('/api/v1/settings').set(bearer(v.token))).status).toBe(403);
  });

  it('los datos fiscales piden reconfirmar; el cambio sube la versión, limpia "a confirmar" y queda auditado', async () => {
    const before = (await t.http().get('/api/v1/settings').set(bearer(admin.token))).body;
    const business = { ...before.business, cuit: '30712345678', legalName: 'Nueva Era Dental SRL' };
    const r1 = await t.http().patch('/api/v1/settings/business').set(bearer(admin.token)).send(business);
    expect(r1.body.code).toBe('REAUTH_REQUIRED');

    await reauth(t, admin.token);
    const bad = await t.http().patch('/api/v1/settings/business').set(bearer(admin.token)).send({ ...business, cuit: '30-71234567-8' });
    expect(bad.status).toBe(400);
    const r2 = await t.http().patch('/api/v1/settings/business').set(bearer(admin.token)).send(business);
    expect(r2.status).toBe(200);

    const after = (await t.http().get('/api/v1/settings').set(bearer(admin.token))).body;
    expect(after.version).toBe(before.version + 1);
    expect(after.business.cuit).toBe('30712345678');
    expect(after.toConfirm.filter((k: string) => k.startsWith('business.'))).toEqual([]);

    const entry = await audit().findOne({ action: 'settings.update', entityId: 'business' });
    expect(entry).toMatchObject({ before: { cuit: '' }, after: { cuit: '30712345678' } });
    const hist = await t.http().get('/api/v1/settings/history?section=business').set(bearer(admin.token));
    expect(hist.body[0]).toMatchObject({ before: { cuit: '' }, after: { cuit: '30712345678' } });
  });

  it('valida cada sección con el esquema compartido', async () => {
    const ok = await t.http().patch('/api/v1/settings/security').set(bearer(admin.token)).send({ idleLogoutHours: 6, screenLockMinutes: 5 });
    expect(ok.status).toBe(200);
    expect((await t.http().patch('/api/v1/settings/security').set(bearer(admin.token)).send({ idleLogoutHours: 0, screenLockMinutes: 5 })).status).toBe(400);
    expect((await t.http().patch('/api/v1/settings/security').set(bearer(admin.token)).send({ idleLogoutHours: 6, screenLockMinutes: 5, extra: 1 })).status).toBe(400);
    expect((await t.http().patch('/api/v1/settings/inventada').set(bearer(admin.token)).send({})).status).toBe(404);
  });

  it('la numeración solo avanza y pide reconfirmar', async () => {
    const adv = () => t.http().post('/api/v1/settings/counters/remito/advance').set(bearer(admin.token));
    const s = await loginAs(t, 'admin');
    expect((await t.http().post('/api/v1/settings/counters/remito/advance').set(bearer(s.token)).send({ next: 1187 })).body.code).toBe('REAUTH_REQUIRED');
    await reauth(t, admin.token);
    expect((await adv().send({ next: 1187 })).status).toBe(201);
    const back = await adv().send({ next: 1000 });
    expect(back.status).toBe(400);
    expect(back.body.code).toBe('COUNTER_BACKWARDS');
    expect((await t.http().get('/api/v1/settings').set(bearer(admin.token))).body.counters.remito).toBe(1187);
    expect(await audit().countDocuments({ action: 'counter.advance', entityId: 'remito:0003' })).toBe(1);
  });

  it('sube el logo validando el tipo real y lo sirve por URL firmada', async () => {
    await reauth(t, admin.token);
    const fake = await t.http().post('/api/v1/settings/logo').set(bearer(admin.token)).attach('file', Buffer.from('MZ no soy una imagen'), 'logo.png');
    expect(fake.status).toBe(400);

    const up = await t.http().post('/api/v1/settings/logo').set(bearer(admin.token)).attach('file', PNG, 'logo.png');
    expect(up.status).toBe(201);
    const url: string = up.body.logoUrl;
    expect(url).toMatch(/^\/api\/v1\/files\/[0-9a-f-]{36}\?exp=\d+&sig=/);

    const img = await t.http().get(url);
    expect(img.status).toBe(200);
    expect(img.headers['content-type']).toBe('image/png');
    expect(img.headers['content-security-policy']).toContain('sandbox');
    expect((await t.http().get(url.replace(/sig=.*/, 'sig=alterada'))).status).toBe(403);
    expect((await t.http().get(url.replace(/exp=\d+/, 'exp=1'))).status).toBe(403);
  });

  it('el email de prueba sale al usuario que lo pide', async () => {
    expect((await t.http().post('/api/v1/settings/email/test').set(bearer(admin.token))).status).toBe(204);
    expect(t.outbox.at(-1)).toMatchObject({ to: admin.email, subject: 'Email de prueba de Nueva Era Dental' });
  });
});

describe('tiempo real (11)', () => {
  let url: string;
  const sockets: Socket[] = [];
  beforeAll(async () => {
    await t.app.listen(0);
    url = `http://127.0.0.1:${(t.app.getHttpServer().address() as AddressInfo).port}`;
  });
  afterAll(() => sockets.forEach((s) => s.close()));

  const connect = (token?: string) => {
    const s = io(url, { auth: token ? { token } : {}, transports: ['websocket'], reconnection: false });
    sockets.push(s);
    return s;
  };

  it('un cambio en Configuración llega a otra computadora sin recargar', async () => {
    const other = await loginAs(t, 'ventas');
    const s = connect(other.token);
    await new Promise<void>((res, rej) => {
      s.on('connect', () => res());
      s.on('connect_error', rej);
    });
    const got = new Promise<{ entity: string }>((res) => s.on('entity:changed', (e) => e.entity === 'settings' && res(e)));
    const t0 = Date.now();
    await t.http().patch('/api/v1/settings/quotes').set(bearer(admin.token)).send({ defaultValidityDays: 10, footerText: '' });
    await expect(got).resolves.toMatchObject({ entity: 'settings', id: 'main' });
    expect(Date.now() - t0).toBeLessThan(2000);
    // La caché del servidor también se actualizó.
    expect((await t.http().get('/api/v1/settings').set(bearer(admin.token))).body.quotes.defaultValidityDays).toBe(10);
  });

  it('el websocket sin token válido se desconecta', async () => {
    const s = connect('token-invalido');
    await new Promise<void>((res) => s.on('disconnect', () => res()));
    expect(s.connected).toBe(false);
  });
});
