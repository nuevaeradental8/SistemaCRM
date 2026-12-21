import { mkdtempSync } from 'node:fs';
import { utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Model } from 'mongoose';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { bearer, createTestApp, loginAs, reauth, type TestApp } from './helpers';

// Etapa 10: respaldos (sección 19), estado del sistema, exportaciones e importación inicial (sección 20).

const BACKUP_DIR = mkdtempSync(join(tmpdir(), 'ned-backups-'));
process.env.BACKUP_ENABLED = 'true';
process.env.BACKUP_DIR = BACKUP_DIR;
process.env.APP_VERSION = 'v1.2.3-test';

let t: TestApp;
let admin: Awaited<ReturnType<typeof loginAs>>;
let ventas: Awaited<ReturnType<typeof loginAs>>;
const api = (token: string) => ({
  get: (url: string) => t.http().get(`/api/v1${url}`).set(bearer(token)),
  post: (url: string, body?: object) => t.http().post(`/api/v1${url}`).set(bearer(token)).send(body),
  upload: (url: string, csv: string, fields: Record<string, string> = {}) => {
    let r = t.http().post(`/api/v1${url}`).set(bearer(token)).attach('file', Buffer.from(csv, 'utf8'), 'datos.csv');
    for (const [k, v] of Object.entries(fields)) r = r.field(k, v);
    return r;
  },
});
const audit = () => t.conn.useDb(`${t.conn.name}_audit`).collection('auditLog');
const backups = () => t.conn.model('Backup') as Model<Record<string, unknown>>;

// Contenedor de respaldos con herramientas simuladas: escribe un archivo con el tamaño pedido.
let failNext: string | null = null;
let dumpSize = 1000;
const uploaded: string[] = [];
let worker: import('../src/modules/system/backup-worker').BackupWorker;
const fakeTools = {
  dumpDatabase: async (out: string) => {
    if (failNext) {
      const e = failNext;
      failNext = null;
      throw new Error(e);
    }
    // eslint-disable-next-line security/detect-non-literal-fs-filename -- rutas temporales del test
    await writeFile(out, Buffer.alloc(dumpSize, 1));
  },
  upload: async (_file: string, remote: string) => void uploaded.push(remote),
  backupFiles: async () => ({ sizeBytes: 10, remote: ['archivos', 'config'] }),
  ping: async () => undefined,
};
let loop: ReturnType<typeof setInterval> | null = null;
const startLoop = () => (loop = setInterval(() => void worker.runNext().catch(() => undefined), 100));
const stopLoop = () => loop && clearInterval(loop);

beforeAll(async () => {
  t = await createTestApp();
  const { BackupWorker } = await import('../src/modules/system/backup-worker');
  worker = new BackupWorker(t.conn, fakeTools, BACKUP_DIR);
  admin = await loginAs(t, 'admin');
  ventas = await loginAs(t, 'ventas');
  await reauth(t, admin.token);
});
afterAll(async () => {
  stopLoop();
  await t.close();
});

describe('respaldos (19)', () => {
  it('"Hacer copia ahora" pide reconfirmar, una sola a la vez, y el contenedor la hace y la sube a manual/', async () => {
    expect((await api(ventas.token).post('/backups', { note: 'x' })).status).toBe(403);
    const first = await api(admin.token).post('/backups', { note: 'Antes de tocar precios' });
    expect(first.status, JSON.stringify(first.body)).toBe(201);
    const second = await api(admin.token).post('/backups', {});
    expect(second.status).toBe(409);
    expect(second.body.code).toBe('BACKUP_IN_PROGRESS');

    expect(await worker.runNext()).toBe(true);
    const list = (await api(admin.token).get('/backups')).body as { id: string; status: string; note: string; sizeBytes: number; remote: string[]; downloadable: boolean; requestedBy: string }[];
    const b = list.find((x) => x.id === first.body.id)!;
    expect(b).toMatchObject({ status: 'ok', note: 'Antes de tocar precios', sizeBytes: 1000, remote: ['manual'], downloadable: true, requestedBy: 'Usuario admin' });
    expect(uploaded.at(-1)).toMatch(/^manual\/ned-.*\.age$/);
    expect(await audit().findOne({ action: 'backup.request', entityId: first.body.id })).toBeTruthy();
  });

  it('bajar una copia pide reconfirmar y queda auditado; pasadas las 48 h ya no está', async () => {
    const [b] = (await api(admin.token).get('/backups')).body as { id: string }[];
    const r = await api(admin.token).get(`/backups/${b!.id}/download`).buffer(true);
    expect(r.status).toBe(200);
    expect(r.headers['content-disposition']).toMatch(/ned-.*\.age/);
    expect(await audit().findOne({ action: 'backup.download', entityId: b!.id })).toBeTruthy();
    expect((await api(ventas.token).get(`/backups/${b!.id}/download`)).status).toBe(403);

    const doc = await backups().findById(b!.id).lean();
    const old = new Date(Date.now() - 49 * 3_600_000);
    // eslint-disable-next-line security/detect-non-literal-fs-filename -- rutas temporales del test
    await utimes(join(BACKUP_DIR, doc!.file as string), old, old);
    await worker.prune();
    expect((await api(admin.token).get(`/backups/${b!.id}/download`)).status).toBe(404);
    expect(((await api(admin.token).get('/backups')).body as { downloadable: boolean }[])[0]!.downloadable).toBe(false);
  });

  it('los turnos programados: el primero del día va a diaria (y semanal el domingo), uno por turno', async () => {
    const at = new Date('2026-12-13T03:05:00-03:00'); // domingo
    const w = new (await import('../src/modules/system/backup-worker')).BackupWorker(t.conn, fakeTools, BACKUP_DIR, () => at);
    await w.schedule();
    await w.schedule(); // el mismo turno no se encola dos veces
    expect(await backups().countDocuments({ slot: '2026-12-13 03:00' })).toBe(1);
    await w.runNext();
    expect((await backups().findOne({ slot: '2026-12-13 03:00' }).lean())!.remote).toEqual(['diaria', 'semanal']);
    // a las 03:35 toca también la de archivos
    const w2 = new (await import('../src/modules/system/backup-worker')).BackupWorker(t.conn, fakeTools, BACKUP_DIR, () => new Date('2026-12-13T03:35:00-03:00'));
    await w2.schedule();
    await w2.runNext();
    expect(await backups().findOne({ slot: 'archivos 2026-12-13 03:30', status: 'ok' })).toBeTruthy();
  });

  it('vigilancia: falla, caída de tamaño y 12 h sin copias avisan por correo y en Inicio (una vez)', async () => {
    const { BackupsService } = await import('../src/modules/system/backups');
    const svc = t.app.get(BackupsService);
    const notes = () => t.conn.model('Notification').find({ event: 'backup.failed' }).lean<{ title: string }[]>();
    await svc.watchdog();
    const before = (await notes()).length;

    // falla
    await api(admin.token).post('/backups', {});
    failNext = 'mongodump: connection refused';
    await worker.runNext();
    await svc.watchdog();
    expect((await notes()).some((n) => n.title.startsWith('Falló la copia'))).toBe(true);
    expect(t.outbox.some((m) => m.text.includes('connection refused'))).toBe(true);

    // caída de tamaño (menos de la mitad que la anterior)
    dumpSize = 300;
    await api(admin.token).post('/backups', {});
    await worker.runNext();
    await svc.watchdog();
    expect((await notes()).some((n) => n.title.includes('pesa mucho menos'))).toBe(true);
    const count = (await notes()).length;
    await svc.watchdog(); // ya revisadas: no repite
    expect((await notes()).length).toBe(count);
    expect(count).toBeGreaterThan(before);

    // 12 h sin copias
    await backups().collection.updateMany({}, [{ $set: { finishedAt: { $subtract: ['$finishedAt', 13 * 3_600_000] } } }]);
    await svc.watchdog();
    await svc.watchdog();
    expect((await notes()).filter((n) => n.title.includes('últimas 12 horas')).length).toBe(1);
    dumpSize = 1000;
  });

  it('el cambio masivo de precios hace una copia antes; si la copia falla, no cambia nada', async () => {
    const p = await api(admin.token).post('/products', { sku: 'BK-1', name: 'Guantes', brand: 'M', category: 'descartables', priceCents: 100_000, variants: [{ name: 'Única', minStock: 0, stock: 5 }] });
    expect(p.status, JSON.stringify(p.body)).toBe(201);
    const body = { mode: 'apply', filter: { q: 'BK-1' }, rule: { type: 'pct', value: 10, rounding: 1 }, exclude: [] };
    startLoop();
    failNext = 'disco lleno';
    const bad = await api(admin.token).post('/products/bulk-price', body);
    expect(bad.status, JSON.stringify(bad.body)).toBe(503);
    expect(bad.body.code).toBe('BACKUP_FAILED');
    expect((await api(admin.token).get(`/products/${p.body.id}`)).body.priceCents).toBe(100_000);
    const ok = await api(admin.token).post('/products/bulk-price', body);
    expect(ok.status, JSON.stringify(ok.body)).toBe(201);
    expect((await api(admin.token).get(`/products/${p.body.id}`)).body.priceCents).toBe(110_000);
    expect(await backups().countDocuments({ kind: 'operacion', status: 'ok', note: 'Antes del cambio masivo de precios' })).toBe(1);
    stopLoop();
  });
});

describe('estado del sistema y exportaciones (7.11.9)', () => {
  it('estado: versión, base, cola, WhatsApp, ARCA, disco y copias', async () => {
    expect((await api(ventas.token).get('/system/status')).status).toBe(403);
    const r = await api(admin.token).get('/system/status');
    expect(r.status).toBe(200);
    expect(r.body).toMatchObject({ version: 'v1.2.3-test', db: 'ok', jobs: 'ok', backup: { enabled: true } });
    expect(r.body.disk.usedPct).toBeGreaterThanOrEqual(0);
    expect(r.body.backup.next).toBeTruthy();
    expect(r.body.arca).toHaveProperty('hasCertificate');
  });

  it('exportaciones en CSV para Excel, auditadas; el período es obligatorio para comprobantes', async () => {
    expect((await api(ventas.token).get('/exports/clientes')).status).toBe(403);
    const r = await api(admin.token).get('/exports/stock').buffer(true);
    expect(r.status).toBe(200);
    expect(r.text.charCodeAt(0)).toBe(0xfeff);
    expect(r.text).toContain('sku;nombre;variante;stock;minimo');
    expect(r.text).toContain('BK-1;Guantes;Única;5;0');
    expect(await audit().findOne({ action: 'export.run', entityId: 'stock' })).toBeTruthy();
    expect((await api(admin.token).get('/exports/comprobantes')).status).toBe(400);
    expect((await api(admin.token).get('/exports/comprobantes?period=2026-12')).status).toBe(200);
    expect((await api(admin.token).get('/exports/nada')).status).toBe(404);
  });

  it('libro IVA digital: registros de ancho fijo (266 y 62)', async () => {
    const { ivaVentasCbte, ivaVentasAlicuotas } = await import('../src/modules/system/exports');
    const inv = { cbteTipo: 1, pointOfSale: 3, number: 42, receptor: { docTipo: 80, docNro: '20123456786' }, customer: { name: 'Dra. Peña' }, issuedAt: new Date('2026-12-10T15:00:00Z'), arca: { cbteDate: '20261210' }, totals: { netCents: 100_000, vatCents: 21_000, totalCents: 121_000, vat: [{ rate: 2100, baseCents: 100_000, vatCents: 21_000 }] } } as never;
    const line = ivaVentasCbte(inv);
    expect(line).toHaveLength(266);
    expect(line.slice(0, 8)).toBe('20261210');
    expect(line.slice(8, 11)).toBe('001');
    expect(line.slice(78, 108)).toBe('Dra. Pena'.padEnd(30));
    expect(line.slice(108, 123)).toBe('000000000121000');
    const [a] = ivaVentasAlicuotas(inv);
    expect(a).toHaveLength(62);
    expect(a!.slice(43, 47)).toBe('0005');
  });
});

describe('importación inicial (20)', () => {
  const cutoff = { cutoff: '2026-12-31' };

  it('clientes: vista previa con errores por fila y duplicados; con errores no se aplica', async () => {
    await api(admin.token).post('/customers', { name: 'Ya Existe', cuit: '27-28333444-4', ivaCondition: 'Monotributo', preferredPayment: 'transferencia' }).then((r) => expect(r.status, JSON.stringify(r.body)).toBe(201));
    const csv = ['nombre;cuit;condicion_iva;telefono;email;socio_circulo;matricula;tope', 'Dra. Uno;20-12345678-6;RI;0223 512-1111;uno@x.com;si;1234;150.000', 'Dr. Dos;;Monotributo;;;;;', 'Repetida;;mono;0223 512-1111;;;;', 'Mala;20123456780;RI;;;;;', 'Sin IVA;;nada;;;;;', 'Existente;27283334444;MT;;;;;'].join('\n');
    const r = await api(admin.token).upload('/imports/clientes', csv, cutoff);
    expect(r.status, JSON.stringify(r.body)).toBe(201);
    const by = (line: number) => (r.body.rows as { line: number; action: string; note: string }[]).find((x) => x.line === line)!;
    expect(by(2).action).toBe('crear');
    expect(by(3).action).toBe('crear');
    expect(by(4)).toMatchObject({ action: 'error' });
    expect(by(4).note).toContain('fila 2');
    expect(by(5).action).toBe('error');
    expect(by(6).note).toContain('IVA');
    expect(by(7)).toMatchObject({ action: 'omitir' });
    expect(r.body.summary).toEqual({ rows: 6, apply: 2, skip: 1, errors: 3 });
    const ap = await api(admin.token).post(`/imports/${r.body.id}/apply`);
    expect(ap.status).toBe(400);
    expect(await t.conn.model('Customer').countDocuments({ name: 'Dra. Uno' })).toBe(0);
  });

  it('clientes: se aplica todo junto, una sola vez, con copia antes y teléfono en E.164', async () => {
    const csv = 'Nombre;CUIT;Condición IVA;Teléfono;Socio círculo;Matrícula;Tope\nDra. Uno;20-12345678-6;RI;0223 512-1111;si;1234;150.000\nDr. Dos;;Monotributo;;;;';
    const r = await api(ventas.token).upload('/imports/clientes', csv, cutoff);
    expect(r.status).toBe(403);
    const pre = await api(admin.token).upload('/imports/clientes', csv, cutoff);
    expect(pre.body.summary.errors, JSON.stringify(pre.body.rows)).toBe(0);
    startLoop();
    const ap = await api(admin.token).post(`/imports/${pre.body.id}/apply`);
    stopLoop();
    expect(ap.status, JSON.stringify(ap.body)).toBe(201);
    expect(ap.body.status).toBe('aplicada');
    expect(ap.body.backupId).toBeTruthy();
    const c = await t.conn.model('Customer').findOne({ name: 'Dra. Uno' }).lean<{ phone: string; code: string; circulo: { member: boolean; license: string }; creditLimitCents: number }>();
    expect(c).toMatchObject({ phone: '+542235121111', circulo: { member: true, license: '1234' }, creditLimitCents: 15_000_000 });
    expect(c!.code).toMatch(/^C\d{4}$/);
    expect((await api(admin.token).post(`/imports/${pre.body.id}/apply`)).status).toBe(409);
    expect(await t.conn.model('Customer').countDocuments({ name: 'Dra. Uno' })).toBe(1);
    expect(await audit().findOne({ action: 'import.apply', entityId: pre.body.id })).toBeTruthy();
  });

  it('stock inicial: movimientos de ajuste con motivo "stock inicial"', async () => {
    const csv = 'sku;variante;cantidad\nBK-1;Única;12\nBK-1;Unica;3\nNOPE;S;1\nBK-1;XL;1\nBK-1;Única;-2';
    const bad = await api(admin.token).upload('/imports/stock', csv, cutoff);
    expect(bad.body.summary).toMatchObject({ rows: 5, errors: 4 });
    const pre = await api(admin.token).upload('/imports/stock', 'sku;variante;cantidad\nbk-1;única;12', cutoff);
    expect(pre.body.rows[0]).toMatchObject({ action: 'ajustar', note: '5 → 12' });
    startLoop();
    expect((await api(admin.token).post(`/imports/${pre.body.id}/apply`)).status).toBe(201);
    stopLoop();
    const p = await t.conn.model('Product').findOne({ sku: 'BK-1' }).lean<{ _id: unknown; variants: { stock: number }[] }>();
    expect(p!.variants[0]!.stock).toBe(12);
    const mv = await t.conn.model('StockMovement').findOne({ productId: p!._id, reason: 'adjustment', refType: 'import' }).lean<{ qty: number; note: string }>();
    expect(mv).toMatchObject({ qty: 7, note: 'Stock inicial al 31/12/2026' });
  });

  it('saldos iniciales: asiento de ajuste por cliente, no se cargan dos veces, y planilla de control', async () => {
    const uno = await t.conn.model('Customer').findOne({ name: 'Dra. Uno' }).lean<{ code: string; _id: unknown }>();
    const csv = `cliente;saldo\n${uno!.code};12.345,67\nDr. Dos;-500\nNadie;10\nDr. Dos;1`;
    const bad = await api(admin.token).upload('/imports/saldos', csv, cutoff);
    expect(bad.body.summary.errors).toBe(2);
    const pre = await api(admin.token).upload('/imports/saldos', `cliente;saldo\n${uno!.code};12.345,67\nDr. Dos;-500`, cutoff);
    expect(pre.body.summary).toMatchObject({ apply: 2, errors: 0 });
    startLoop();
    expect((await api(admin.token).post(`/imports/${pre.body.id}/apply`)).status).toBe(201);
    stopLoop();
    const e = await t.conn.model('LedgerEntry').findOne({ customerId: uno!._id, refType: 'import' }).lean<{ type: string; debitCents: number; description: string }>();
    expect(e).toMatchObject({ type: 'ajuste', debitCents: 1_234_567, description: 'Saldo inicial al 31/12/2026' });
    expect((await t.conn.model('Customer').findById(uno!._id).lean<{ balanceCents: number }>())!.balanceCents).toBe(1_234_567);
    // otra vez el mismo cliente: error
    const again = await api(admin.token).upload('/imports/saldos', `cliente;saldo\n${uno!.code};1`, cutoff);
    expect(again.body.rows[0].note).toContain('ya tiene un saldo inicial');

    const ctl = (await api(admin.token).get('/imports/control')).body;
    expect(ctl).toMatchObject({ balanceCents: 1_234_567 - 50_000 });
    expect(ctl.units).toBeGreaterThanOrEqual(12);
    expect(ctl.balances.map((b: { name: string }) => b.name)).toEqual(expect.arrayContaining(['Dra. Uno', 'Dr. Dos']));
    const csvCtl = await api(admin.token).get('/imports/control.csv').buffer(true);
    expect(csvCtl.text).toContain('Suma de saldos de cuenta corriente;11845,67');
  });
});
