import type { Model } from 'mongoose';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import {
  bearer,
  createTestApp,
  createUser,
  login,
  loginAs,
  PASSWORD,
  reauth,
  refreshCookieOf,
  XHR,
  type TestApp,
} from './helpers';

let t: TestApp;
// eslint-disable-next-line @typescript-eslint/no-explicit-any
let users: Model<any>;
let resetLimits: () => void;

beforeAll(async () => {
  t = await createTestApp();
  users = t.conn.model('User') as unknown as typeof users;
  ({ resetAllLimits: resetLimits } = await import('../src/common/rate-limit'));
});
afterAll(() => t.close());
beforeEach(() => {
  resetLimits();
  t.outbox.length = 0;
});

const audit = () => t.conn.useDb(`${t.conn.name}_audit`).collection('auditLog');
const tokenFromMail = (text: string) => /token=([\w-]+)/.exec(text)![1]!;

describe('login', () => {
  it('entra con email y contraseña y deja cookie de refresh segura', async () => {
    const u = await createUser(t, { role: 'ventas' });
    const res = await t.http().post('/api/v1/auth/login').send({ email: u.email.toUpperCase(), password: PASSWORD });
    expect(res.status).toBe(200);
    expect(res.body.accessToken).toBeTypeOf('string');
    const set = String(res.headers['set-cookie']);
    expect(set).toMatch(/ned_rt=/);
    expect(set).toMatch(/HttpOnly/);
    expect(set).toMatch(/SameSite=Strict/);
    expect(set).toMatch(/Path=\/api\/v1\/auth/);

    const me = await t.http().get('/api/v1/me').set(bearer(res.body.accessToken));
    expect(me.status).toBe(200);
    expect(me.body).toMatchObject({ email: u.email, role: 'ventas' });
    expect(me.body).not.toHaveProperty('passwordHash');
    expect(me.body.effectivePermissions).toContain('pos.sell');
    expect(await audit().countDocuments({ action: 'auth.login', entityId: u.id })).toBe(1);
  });

  it('responde lo mismo si el email no existe o la contraseña es incorrecta', async () => {
    const u = await createUser(t);
    const a = await t.http().post('/api/v1/auth/login').send({ email: u.email, password: 'incorrecta-123' });
    const b = await t.http().post('/api/v1/auth/login').send({ email: 'nadie@test.local', password: 'incorrecta-123' });
    expect(a.status).toBe(401);
    expect(b.status).toBe(401);
    expect(a.body).toEqual(b.body);
    expect(a.body.message).toBe('Email o contraseña incorrectos');
    expect(await audit().countDocuments({ action: 'auth.login_failed' })).toBeGreaterThanOrEqual(2);
  });

  it('limita a 5 intentos por cuenta cada 15 minutos', async () => {
    const u = await createUser(t);
    for (let i = 0; i < 5; i++) {
      expect((await t.http().post('/api/v1/auth/login').send({ email: u.email, password: 'mal-mal-mal' })).status).toBe(401);
    }
    const r = await t.http().post('/api/v1/auth/login').send({ email: u.email, password: PASSWORD });
    expect(r.status).toBe(429);
    expect(r.body.code).toBe('RATE_LIMITED');
  });

  it('bloquea la cuenta 15 minutos tras 10 fallidos seguidos y avisa por email', async () => {
    const u = await createUser(t);
    for (let i = 0; i < 10; i++) {
      resetLimits(); // aislamos el bloqueo del rate limit
      await t.http().post('/api/v1/auth/login').send({ email: u.email, password: 'mal-mal-mal' });
    }
    resetLimits();
    const r = await t.http().post('/api/v1/auth/login').send({ email: u.email, password: PASSWORD });
    expect(r.status).toBe(401);
    const doc = await users.findById(u.id).lean<{ lockedUntil: Date }>();
    expect(doc!.lockedUntil.getTime()).toBeGreaterThan(Date.now() + 14 * 60_000);
    await new Promise((r) => setTimeout(r, 20));
    expect(t.outbox.some((m) => m.to === u.email && /bloqueamos/i.test(m.subject))).toBe(true);

    // El admin la desbloquea.
    const admin = await loginAs(t, 'admin');
    expect((await t.http().post(`/api/v1/users/${u.id}/unlock`).set(bearer(admin.token))).status).toBe(204);
    expect((await t.http().post('/api/v1/auth/login').send({ email: u.email, password: PASSWORD })).status).toBe(200);
  });

  it('no deja entrar a un usuario desactivado', async () => {
    const u = await createUser(t);
    await users.updateOne({ _id: u.id }, { active: false });
    expect((await t.http().post('/api/v1/auth/login').send({ email: u.email, password: PASSWORD })).status).toBe(401);
  });
});

describe('refresh token', () => {
  it('rota en cada uso y exige X-Requested-With', async () => {
    const u = await loginAs(t, 'ventas');
    expect((await t.http().post('/api/v1/auth/refresh').set('Cookie', u.cookie)).status).toBe(403);

    const r1 = await t.http().post('/api/v1/auth/refresh').set('Cookie', u.cookie).set(XHR);
    expect(r1.status).toBe(200);
    const c2 = refreshCookieOf(r1.headers['set-cookie']);
    expect(c2).toBeDefined();
    expect(c2).not.toBe(u.cookie);
    expect((await t.http().get('/api/v1/me').set(bearer(r1.body.accessToken))).status).toBe(200);
  });

  it('el reuso de un refresh ya rotado revoca la familia (16.11)', async () => {
    const u = await loginAs(t, 'ventas');
    const r1 = await t.http().post('/api/v1/auth/refresh').set('Cookie', u.cookie).set(XHR);
    const c2 = refreshCookieOf(r1.headers['set-cookie'])!;

    // Pasada la ventana de gracia, alguien presenta el token viejo.
    const sid = u.cookie.split('=')[1]!.split('.')[0]!;
    await t.conn.model('Session').updateOne({ _id: sid }, { rotatedAt: new Date(Date.now() - 60_000) });
    const reuse = await t.http().post('/api/v1/auth/refresh').set('Cookie', u.cookie).set(XHR);
    expect(reuse.status).toBe(401);

    // El token legítimo también quedó revocado, y el access token deja de servir.
    expect((await t.http().post('/api/v1/auth/refresh').set('Cookie', c2).set(XHR)).status).toBe(401);
    expect((await t.http().get('/api/v1/me').set(bearer(r1.body.accessToken))).status).toBe(401);
    expect(await audit().countDocuments({ action: 'auth.refresh_reuse', entityId: sid })).toBe(1);
  });

  it('dos pestañas que refrescan a la vez no cierran la sesión', async () => {
    const u = await loginAs(t, 'ventas');
    const [a, b] = await Promise.all([
      t.http().post('/api/v1/auth/refresh').set('Cookie', u.cookie).set(XHR),
      t.http().post('/api/v1/auth/refresh').set('Cookie', u.cookie).set(XHR),
    ]);
    expect([a.status, b.status]).toEqual([200, 200]);
  });

  it('logout revoca la sesión y borra la cookie', async () => {
    const u = await loginAs(t, 'ventas');
    const r = await t.http().post('/api/v1/auth/logout').set('Cookie', u.cookie).set(XHR);
    expect(r.status).toBe(204);
    expect(String(r.headers['set-cookie'])).toMatch(/ned_rt=;/);
    expect((await t.http().get('/api/v1/me').set(bearer(u.token))).status).toBe(401);
    expect((await t.http().post('/api/v1/auth/refresh').set('Cookie', u.cookie).set(XHR)).status).toBe(401);
  });

  it('cierra la sesión por inactividad', async () => {
    const u = await loginAs(t, 'ventas');
    const sid = u.cookie.split('=')[1]!.split('.')[0]!;
    await t.conn.model('Session').updateOne({ _id: sid }, { lastUsedAt: new Date(Date.now() - 9 * 3600_000) });
    const r = await t.http().get('/api/v1/me').set(bearer(u.token));
    expect(r.status).toBe(401);
    expect(r.body.message).toMatch(/inactividad/);
  });
});

describe('desactivación, rol y sesiones (16.1)', () => {
  it('desactivar un usuario corta su sesión en la próxima petición', async () => {
    const admin = await loginAs(t, 'admin');
    const v = await loginAs(t, 'ventas');
    expect((await t.http().get('/api/v1/me').set(bearer(v.token))).status).toBe(200);

    await reauth(t, admin.token);
    const r = await t.http().patch(`/api/v1/users/${v.id}`).set(bearer(admin.token)).send({ active: false });
    expect(r.status).toBe(200);
    expect(r.body.active).toBe(false);

    expect((await t.http().get('/api/v1/me').set(bearer(v.token))).status).toBe(401);
    expect((await t.http().post('/api/v1/auth/refresh').set('Cookie', v.cookie).set(XHR)).status).toBe(401);
    const entry = await audit().findOne({ action: 'user.update', entityId: v.id });
    expect(entry).toMatchObject({ before: { active: true }, after: { active: false } });
  });

  it('un cambio de rol impacta en la próxima petición sin volver a entrar', async () => {
    const admin = await loginAs(t, 'admin');
    const v = await loginAs(t, 'ventas');
    expect((await t.http().get('/api/v1/users').set(bearer(v.token))).status).toBe(403);
    await reauth(t, admin.token);
    await t.http().patch(`/api/v1/users/${v.id}`).set(bearer(admin.token)).send({ permissions: ['users.manage'] });
    expect((await t.http().get('/api/v1/users').set(bearer(v.token))).status).toBe(200);
  });

  it('el admin no puede desactivarse a sí mismo', async () => {
    const admin = await loginAs(t, 'admin');
    await reauth(t, admin.token);
    const r = await t.http().patch(`/api/v1/users/${admin.id}`).set(bearer(admin.token)).send({ active: false });
    expect(r.status).toBe(403);
  });

  it('cerrar todas las sesiones invalida los tokens de todos los equipos', async () => {
    const u = await createUser(t, { role: 'ventas' });
    const a = await login(t, u.email);
    const b = await login(t, u.email);
    expect((await t.http().post('/api/v1/auth/logout-all').set(bearer(a.token))).status).toBe(204);
    expect((await t.http().get('/api/v1/me').set(bearer(b.token))).status).toBe(401);
  });

  it('"Mis sesiones" lista y cierra una sesión propia', async () => {
    const u = await createUser(t, { role: 'ventas' });
    const a = await login(t, u.email);
    const b = await login(t, u.email);
    const list = await t.http().get('/api/v1/me/sessions').set(bearer(a.token));
    expect(list.body).toHaveLength(2);
    const other = list.body.find((s: { current: boolean }) => !s.current);
    expect((await t.http().delete(`/api/v1/me/sessions/${other.id}`).set(bearer(a.token))).status).toBe(204);
    expect((await t.http().get('/api/v1/me').set(bearer(b.token))).status).toBe(401);
  });
});

describe('reconfirmación de contraseña (16.2)', () => {
  it('las acciones sensibles piden reconfirmar y valen 10 minutos', async () => {
    const admin = await loginAs(t, 'admin');
    const v = await createUser(t, { role: 'ventas' });
    const patch = () => t.http().patch(`/api/v1/users/${v.id}`).set(bearer(admin.token)).send({ role: 'deposito' });
    const r1 = await patch();
    expect(r1.status).toBe(403);
    expect(r1.body.code).toBe('REAUTH_REQUIRED');

    const bad = await t.http().post('/api/v1/auth/reauth').set(bearer(admin.token)).send({ password: 'otra-cosa-123' });
    expect(bad.status).toBe(401);

    await reauth(t, admin.token);
    expect((await patch()).status).toBe(200);

    const sid = admin.cookie.split('=')[1]!.split('.')[0]!;
    await t.conn.model('Session').updateOne({ _id: sid }, { reauthAt: new Date(Date.now() - 11 * 60_000) });
    expect((await patch()).body.code).toBe('REAUTH_REQUIRED');
  });

  it('con la pantalla bloqueada solo se puede desbloquear', async () => {
    const u = await loginAs(t, 'ventas');
    expect((await t.http().post('/api/v1/auth/lock').set(bearer(u.token))).status).toBe(204);
    const r = await t.http().get('/api/v1/me/sessions').set(bearer(u.token));
    expect(r.status).toBe(401);
    expect(r.body.details).toEqual({ locked: true });
    expect((await t.http().get('/api/v1/me').set(bearer(u.token))).body.locked).toBe(true);
    await reauth(t, u.token);
    expect((await t.http().get('/api/v1/me/sessions').set(bearer(u.token))).status).toBe(200);
  });
});

describe('contraseñas', () => {
  it('olvidé mi contraseña responde igual exista o no el email', async () => {
    const u = await createUser(t);
    const a = await t.http().post('/api/v1/auth/password/forgot').send({ email: u.email });
    const b = await t.http().post('/api/v1/auth/password/forgot').send({ email: 'nadie@test.local' });
    expect(a.status).toBe(204);
    expect(b.status).toBe(204);
    await new Promise((r) => setTimeout(r, 20));
    expect(t.outbox).toHaveLength(1);
  });

  it('el enlace sirve una sola vez, rechaza contraseñas comunes y cierra las sesiones', async () => {
    const u = await createUser(t);
    const s = await login(t, u.email);
    await t.http().post('/api/v1/auth/password/forgot').send({ email: u.email });
    await new Promise((r) => setTimeout(r, 20));
    const token = tokenFromMail(t.outbox[0]!.text);

    const weak = await t.http().post('/api/v1/auth/password/reset').send({ token, password: 'password123' });
    expect(weak.status).toBe(400);
    expect(weak.body.code).toBe('WEAK_PASSWORD');

    const ok = await t.http().post('/api/v1/auth/password/reset').send({ token, password: 'una frase larga y nueva' });
    expect(ok.status).toBe(204);
    expect((await t.http().post('/api/v1/auth/password/reset').send({ token, password: 'otra frase larga más' })).status).toBe(400);
    expect((await t.http().get('/api/v1/me').set(bearer(s.token))).status).toBe(401);
    expect((await t.http().post('/api/v1/auth/login').send({ email: u.email, password: 'una frase larga y nueva' })).status).toBe(200);
  });

  it('el enlace vence a los 30 minutos', async () => {
    const u = await createUser(t);
    await t.http().post('/api/v1/auth/password/forgot').send({ email: u.email });
    await new Promise((r) => setTimeout(r, 20));
    await t.conn.model('PasswordReset').updateMany({}, { expiresAt: new Date(Date.now() - 1000) });
    const r = await t.http().post('/api/v1/auth/password/reset').send({ token: tokenFromMail(t.outbox[0]!.text), password: 'una frase larga y nueva' });
    expect(r.status).toBe(400);
  });

  it('cambiar la contraseña pide la actual y cierra las demás sesiones', async () => {
    const u = await createUser(t);
    const a = await login(t, u.email);
    const b = await login(t, u.email);
    const wrong = await t.http().post('/api/v1/auth/password/change').set(bearer(a.token)).send({ currentPassword: 'no-es-esta', newPassword: 'nueva frase segura 2026' });
    expect(wrong.status).toBe(401);
    const r = await t.http().post('/api/v1/auth/password/change').set(bearer(a.token)).send({ currentPassword: PASSWORD, newPassword: 'nueva frase segura 2026' });
    expect(r.status).toBe(200);
    expect((await t.http().get('/api/v1/me').set(bearer(r.body.accessToken))).status).toBe(200);
    expect((await t.http().get('/api/v1/me').set(bearer(b.token))).status).toBe(401);
  });

  it('guarda las contraseñas con argon2id', async () => {
    const u = await createUser(t);
    const doc = await users.findById(u.id).lean<{ passwordHash: string }>();
    expect(doc!.passwordHash).toMatch(/^\$argon2id\$v=19\$m=19456,t=2,p=1\$/);
  });
});

describe('invitaciones (16.1)', () => {
  it('el admin invita, el usuario define su contraseña y entra; el enlace es de un solo uso', async () => {
    const admin = await loginAs(t, 'admin');
    const r = await t.http().post('/api/v1/users/invitations').set(bearer(admin.token)).send({ name: 'Julián', email: 'julian@test.local', role: 'ventas' });
    expect(r.status).toBe(201);
    const token = tokenFromMail(t.outbox[0]!.text);
    expect(t.outbox[0]!.text).toContain('/invitacion#token=');

    const inv = await t.conn.model('Invitation').findOne({ email: 'julian@test.local' }).lean<{ tokenHash: string }>();
    expect(inv!.tokenHash).not.toBe(token); // guardado hasheado

    const acc = await t.http().post('/api/v1/auth/invitations/accept').send({ token, password: 'mi frase muy personal' });
    expect(acc.status).toBe(200);
    const me = await t.http().get('/api/v1/me').set(bearer(acc.body.accessToken));
    expect(me.body).toMatchObject({ email: 'julian@test.local', role: 'ventas', name: 'Julián' });
    expect((await t.http().post('/api/v1/auth/invitations/accept').send({ token, password: 'otra frase distinta' })).status).toBe(400);
  });

  it('vence a las 48 horas', async () => {
    const admin = await loginAs(t, 'admin');
    await t.http().post('/api/v1/users/invitations').set(bearer(admin.token)).send({ name: 'Sofía', email: 'sofia@test.local', role: 'ventas' });
    await t.conn.model('Invitation').updateOne({ email: 'sofia@test.local' }, { expiresAt: new Date(Date.now() - 1) });
    const r = await t.http().post('/api/v1/auth/invitations/accept').send({ token: tokenFromMail(t.outbox[0]!.text), password: 'frase de sofía segura' });
    expect(r.status).toBe(400);
  });
});

describe('PIN en puestos compartidos (16.4)', () => {
  it('solo funciona en una computadora registrada como puesto y se bloquea a los 5 intentos', async () => {
    const admin = await loginAs(t, 'admin');
    const v = await createUser(t, { role: 'ventas', pin: '4321' });

    // Sin puesto registrado: rechazado.
    const noDevice = await t.http().post('/api/v1/auth/pin/switch').set(XHR).send({ userId: v.id, pin: '4321' });
    expect(noDevice.status).toBe(403);

    await reauth(t, admin.token);
    const reg = await t.http().post('/api/v1/settings/devices').set(bearer(admin.token)).send({ name: 'Mostrador' });
    expect(reg.status).toBe(201);
    const device = String(reg.headers['set-cookie']).match(/ned_device=[^;]+/)![0];

    const list = await t.http().get('/api/v1/auth/pin/users').set('Cookie', device).set(XHR);
    expect(list.body.map((u: { id: string }) => u.id)).toContain(v.id);

    // Cambia de usuario y cierra la sesión anterior del puesto.
    const sw = await t.http().post('/api/v1/auth/pin/switch').set('Cookie', `${device}; ${admin.cookie}`).set(XHR).send({ userId: v.id, pin: '4321' });
    expect(sw.status).toBe(200);
    expect((await t.http().get('/api/v1/me').set(bearer(sw.body.accessToken))).body.email).toBe(v.email);
    expect((await t.http().get('/api/v1/me').set(bearer(admin.token))).status).toBe(401);

    for (let i = 0; i < 4; i++) {
      expect((await t.http().post('/api/v1/auth/pin/switch').set('Cookie', device).set(XHR).send({ userId: v.id, pin: '0000' })).status).toBe(401);
    }
    const fifth = await t.http().post('/api/v1/auth/pin/switch').set('Cookie', device).set(XHR).send({ userId: v.id, pin: '0000' });
    expect(fifth.body.code).toBe('ACCOUNT_LOCKED');
    const correct = await t.http().post('/api/v1/auth/pin/switch').set('Cookie', device).set(XHR).send({ userId: v.id, pin: '4321' });
    expect(correct.body.code).toBe('ACCOUNT_LOCKED');
  });

  it('definir el PIN pide reconfirmar la contraseña y se guarda hasheado', async () => {
    const u = await loginAs(t, 'ventas');
    expect((await t.http().put('/api/v1/me/pin').set(bearer(u.token)).send({ pin: '1234' })).body.code).toBe('REAUTH_REQUIRED');
    await reauth(t, u.token);
    expect((await t.http().put('/api/v1/me/pin').set(bearer(u.token)).send({ pin: '12a4' })).status).toBe(400);
    expect((await t.http().put('/api/v1/me/pin').set(bearer(u.token)).send({ pin: '1234' })).status).toBe(204);
    const doc = await users.findById(u.id).lean<{ pinHash: string }>();
    expect(doc!.pinHash).toMatch(/^\$argon2id\$/);
  });
});

describe('preferencias', () => {
  it('el color de la interfaz persiste', async () => {
    const u = await loginAs(t, 'deposito');
    expect((await t.http().patch('/api/v1/me/preferences').set(bearer(u.token)).send({ uiAccent: 'bordo', uiTheme: 'dark' })).status).toBe(200);
    expect((await t.http().get('/api/v1/me').set(bearer(u.token))).body).toMatchObject({ uiAccent: 'bordo', uiTheme: 'dark' });
    expect((await t.http().patch('/api/v1/me/preferences').set(bearer(u.token)).send({ uiAccent: 'fucsia' })).status).toBe(400);
    // Tamaño de la letra
    expect((await t.http().get('/api/v1/me').set(bearer(u.token))).body.uiFontSize).toBe('normal');
    expect((await t.http().patch('/api/v1/me/preferences').set(bearer(u.token)).send({ uiFontSize: 'muy_grande' })).status).toBe(200);
    expect((await t.http().get('/api/v1/me').set(bearer(u.token))).body.uiFontSize).toBe('muy_grande');
    expect((await t.http().patch('/api/v1/me/preferences').set(bearer(u.token)).send({ uiFontSize: 'enorme' })).status).toBe(400);
  });
});
