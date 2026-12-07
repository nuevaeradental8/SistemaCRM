import { RequestMethod } from '@nestjs/common';
import { METHOD_METADATA, PATH_METADATA } from '@nestjs/common/constants';
import { ModulesContainer } from '@nestjs/core';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { PERMISSION_KEY, PUBLIC_KEY } from '../src/common/auth-context';
import { bearer, createTestApp, loginAs, type TestApp } from './helpers';

let t: TestApp;
beforeAll(async () => {
  t = await createTestApp();
});
afterAll(() => t.close());

interface Route {
  method: string;
  path: string;
  isPublic: boolean;
  permissions: string[] | undefined;
}

/** Todas las rutas HTTP registradas en la app, con su metadata de seguridad. Crece sola con cada etapa. */
function routes(): Route[] {
  const out: Route[] = [];
  for (const mod of t.app.get(ModulesContainer).values()) {
    for (const wrapper of mod.controllers.values()) {
      const ctrl = wrapper.metatype as (new (...a: unknown[]) => unknown) | null;
      if (!ctrl) continue;
      const base = String(Reflect.getMetadata(PATH_METADATA, ctrl) ?? '');
      for (const name of Object.getOwnPropertyNames(ctrl.prototype)) {
        const handler = (ctrl.prototype as Record<string, unknown>)[name];
        if (name === 'constructor' || typeof handler !== 'function') continue;
        const sub = Reflect.getMetadata(PATH_METADATA, handler);
        const method = Reflect.getMetadata(METHOD_METADATA, handler) as RequestMethod | undefined;
        if (sub === undefined || method === undefined) continue;
        out.push({
          method: RequestMethod[method]!.toLowerCase(),
          path: `/api/v1/${[base, sub].filter((p) => p && p !== '/').join('/')}`.replace(/\/+/g, '/'),
          isPublic: !!(Reflect.getMetadata(PUBLIC_KEY, handler) ?? Reflect.getMetadata(PUBLIC_KEY, ctrl)),
          permissions: Reflect.getMetadata(PERMISSION_KEY, handler) ?? Reflect.getMetadata(PERMISSION_KEY, ctrl),
        });
      }
    }
  }
  return out;
}

const fill = (path: string) => path.replace(/:(\w+)/g, (_, p) => (p === 'section' ? 'business' : p === 'key' ? 'quote' : '000000000000000000000000'));
const call = (r: Route) => {
  const req = t.http()[r.method as 'get'](fill(r.path));
  return r.method === 'get' || r.method === 'delete' ? req : req.send({});
};

// Lista cerrada: agregar una ruta pública o sin permiso específico obliga a revisarla acá.
const PUBLIC = [
  'get /api/v1/health',
  'post /api/v1/auth/login',
  'post /api/v1/auth/refresh',
  // Etapa 8: webhook de Meta. Público pero firmado (16.7).
  'get /api/v1/whatsapp/webhook',
  'post /api/v1/whatsapp/webhook',
  'post /api/v1/auth/logout', // se identifica por la cookie de refresh
  'post /api/v1/auth/password/forgot',
  'post /api/v1/auth/password/reset',
  'post /api/v1/auth/invitations/accept',
  'get /api/v1/auth/pin/users', // cookie del puesto compartido
  'post /api/v1/auth/pin/switch', // cookie del puesto compartido + PIN
  'get /api/v1/files/:id', // URL firmada
];
const ANY_AUTHENTICATED = [
  'post /api/v1/auth/logout-all',
  'post /api/v1/auth/password/change',
  'post /api/v1/auth/lock',
  'post /api/v1/auth/reauth',
  'get /api/v1/me',
  'patch /api/v1/me/preferences',
  'get /api/v1/me/sessions',
  'delete /api/v1/me/sessions/:sid',
  'put /api/v1/me/pin',
  'get /api/v1/settings/public',
  // Etapa 2: consulta de inventario para todos los roles (7.6). Escribir pide permisos.
  'get /api/v1/products',
  'get /api/v1/products/:id',
  'get /api/v1/products/by-barcode/:code',
  'get /api/v1/price-lookup',
  'get /api/v1/stock-movements',
  'get /api/v1/price-changes',
  'get /api/v1/distributors',
  'get /api/v1/distributors/:id',
  'get /api/v1/catalog-lists',
  // Etapa 4: tandas. Con orders.dispatch se ven todas; con orders.deliver, solo las propias; sin ninguno, 403 (lo resuelve el servicio).
  'get /api/v1/delivery-runs',
  'get /api/v1/delivery-runs/:id',
  // Etapa 7: la lista de reposición es lectura de inventario (decisión 53). Pedir y recibir piden permisos.
  'get /api/v1/replenishment',
  'get /api/v1/distributors/:id/replenishment',
  // Etapa 9: Inicio. Cada rol ve lo que puede atender (lo filtra el servicio por permisos); descartar un aviso de su rol.
  'get /api/v1/dashboard',
  'post /api/v1/notifications/:id/dismiss',
];
const key = (r: Route) => `${r.method} ${r.path}`;

describe('autorización en todas las rutas (16.3 y 16.11)', () => {
  it('solo son públicas las rutas previstas', () => {
    expect(routes().filter((r) => r.isPublic).map(key).sort()).toEqual([...PUBLIC].sort());
  });

  it('las rutas sin permiso específico son solo las de la cuenta propia', () => {
    const open = routes().filter((r) => !r.isPublic && !r.permissions?.length).map(key).sort();
    expect(open).toEqual([...ANY_AUTHENTICATED].sort());
  });

  it('cada ruta protegida rechaza sin token (401)', async () => {
    const protectedRoutes = routes().filter((r) => !r.isPublic);
    expect(protectedRoutes.length).toBeGreaterThan(25);
    for (const r of protectedRoutes) {
      const res = await call(r);
      expect(res.status, key(r)).toBe(401);
      expect(res.body.code, key(r)).toBe('UNAUTHORIZED');
    }
  });

  it('cada ruta con permiso rechaza a un usuario sin ese permiso (403)', async () => {
    // Un repartidor sin su único permiso: no tiene ninguno.
    const nobody = await loginAs(t, 'reparto', { permissions: ['-orders.deliver'] });
    for (const r of routes().filter((x) => x.permissions?.length)) {
      const res = await call(r).set(bearer(nobody.token));
      expect(res.status, key(r)).toBe(403);
    }
  });

  it('un token alterado o firmado con otra clave se rechaza', async () => {
    const u = await loginAs(t, 'admin');
    const [h, p] = u.token.split('.');
    const forged = `${h}.${p}.firma-falsa`;
    expect((await t.http().get('/api/v1/me').set(bearer(forged))).status).toBe(401);
    const none = `${Buffer.from('{"alg":"none","typ":"JWT"}').toString('base64url')}.${p}.`;
    expect((await t.http().get('/api/v1/me').set(bearer(none))).status).toBe(401);
  });

  it('el repartidor no ve tandas ajenas (Etapa 4)', async () => {
    const admin = await loginAs(t, 'admin');
    const a = await loginAs(t, 'reparto');
    const b = await loginAs(t, 'reparto');
    const theirs = await t.http().post('/api/v1/delivery-runs').set(bearer(admin.token)).send({ date: '2030-01-02', windowFrom: '09:00', windowTo: '12:00', capacity: 5, driverUserId: b.id });
    expect(theirs.status, JSON.stringify(theirs.body)).toBe(201);
    const list = await t.http().get('/api/v1/delivery-runs?from=2030-01-01').set(bearer(a.token));
    expect(list.body.map((r: { id: string }) => r.id)).not.toContain(theirs.body.id);
    expect((await t.http().get(`/api/v1/delivery-runs/${theirs.body.id}`).set(bearer(a.token))).status).toBe(404);
    expect((await t.http().get(`/api/v1/delivery-runs/${theirs.body.id}`).set(bearer(b.token))).status).toBe(200);
    // Sin orders.deliver ni orders.dispatch no ve ninguna.
    const nobody = await loginAs(t, 'reparto', { permissions: ['-orders.deliver'] });
    expect((await t.http().get('/api/v1/delivery-runs').set(bearer(nobody.token))).status).toBe(403);
  });
  it.todo('el bot no accede a otros clientes (Etapa 8)');
  it.todo('un POST al webhook con firma inválida o sin firma se rechaza y no crea nada (Etapa 8)');
});

describe('inyección NoSQL (16.6)', () => {
  it('rechaza operadores en el body', async () => {
    const r = await t.http().post('/api/v1/auth/login').send({ email: { $gt: '' }, password: { $gt: '' } });
    expect(r.status).toBe(400);
    expect(r.body.code).toBe('VALIDATION_ERROR');
  });

  it('rechaza $where y claves con punto', async () => {
    expect((await t.http().post('/api/v1/auth/password/forgot').send({ $where: 'sleep(1000)' })).status).toBe(400);
    expect((await t.http().post('/api/v1/auth/password/forgot').send({ 'a.b': 1, email: 'x@y.com' })).status).toBe(400);
  });

  it('rechaza operadores en la query', async () => {
    const admin = await loginAs(t, 'admin');
    const r = await t.http().get('/api/v1/audit-log?userId[$ne]=x').set(bearer(admin.token));
    expect(r.status).toBe(400);
  });

  it('rechaza campos que no están en el esquema', async () => {
    const u = await loginAs(t, 'ventas');
    const r = await t.http().patch('/api/v1/me/preferences').set(bearer(u.token)).send({ uiAccent: 'azul', role: 'admin' });
    expect(r.status).toBe(400);
  });
});

describe('protección de la aplicación (16.6)', () => {
  it('manda cabeceras de seguridad', async () => {
    const r = await t.http().get('/api/v1/health');
    expect(r.status).toBe(200);
    expect(r.headers['x-content-type-options']).toBe('nosniff');
    expect(r.headers['strict-transport-security']).toBe('max-age=31536000; includeSubDomains');
    expect(r.headers['referrer-policy']).toBe('strict-origin-when-cross-origin');
    expect(r.headers['content-security-policy']).toContain("frame-ancestors 'none'");
    expect(r.headers['x-powered-by']).toBeUndefined();
  });

  it('CORS solo para el dominio del frontend', async () => {
    const ok = await t.http().options('/api/v1/auth/login').set('Origin', 'http://localhost:5173').set('Access-Control-Request-Method', 'POST');
    expect(ok.headers['access-control-allow-origin']).toBe('http://localhost:5173');
    const bad = await t.http().options('/api/v1/auth/login').set('Origin', 'https://otro.com').set('Access-Control-Request-Method', 'POST');
    expect(bad.headers['access-control-allow-origin']).not.toBe('https://otro.com');
  });

  it('limita el tamaño del body a 1 MB', async () => {
    const r = await t.http().post('/api/v1/auth/login').set('Content-Type', 'application/json').send(JSON.stringify({ email: 'a'.repeat(1_100_000) }));
    expect(r.status).toBe(413);
  });

  it('los errores tienen la forma { code, message } y no filtran detalles internos', async () => {
    const r = await t.http().get('/api/v1/no-existe');
    expect(r.status).toBe(404);
    expect(r.body).toEqual({ code: 'NOT_FOUND', message: 'No encontrado' });
  });
});
