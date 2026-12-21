import { Body, Controller, Get, Injectable, Param, Post, Req, Res, UploadedFile, UseInterceptors } from '@nestjs/common';
import { InjectConnection } from '@nestjs/mongoose';
import { FileInterceptor } from '@nestjs/platform-express';
import { customerCreateSchema, IMPORT_COLUMNS, IMPORT_ENTITIES, importPreviewSchema, IVA_CONDITIONS, normalizeSearch, parseARS, type ImportEntity } from '@ned/shared';
import type { Request, Response } from 'express';
import { isValidObjectId, Types, type Connection, type Model } from 'mongoose';
import { Auth, clientIp, RequirePermission, RequireRecentAuth, type AuthContext } from '../../common/auth-context';
import { nextNumber } from '../../common/counters';
import { op } from '../../common/db';
import { AppError, notFound } from '../../common/errors';
import { withTransaction } from '../../common/transaction';
import { Zod } from '../../common/validation';
import { AuditService, type Actor } from '../audit/audit.service';
import { customerSearchText } from '../customers/customers';
import { postLedger } from '../customers/ledger';
import type { CustomerDoc } from '../customers/models';
import { decodeCsv, parseCsv } from '../inventory/import-csv';
import type { ProductDoc } from '../inventory/models';
import { applyStock } from '../inventory/stock';
import { SettingsService } from '../settings/settings.service';
import { BackupsService } from './backups';
import { money, toCsv } from './exports';
import type { ImportDoc, ImportRow } from './models';

// Sección 20: importación inicial con fecha de corte. Vista previa con errores por fila; se aplica todo o nada,
// con copia de seguridad antes. Los productos usan la carga de catálogo de Inventario (7.7).

const MAX_ROWS = 5000;
const CSV_MAX = 5 * 1024 * 1024;
const head = (h: string) => normalizeSearch(h).trim().replace(/\s+/g, '_');
const ddmmyyyy = (iso: string) => `${iso.slice(8, 10)}/${iso.slice(5, 7)}/${iso.slice(0, 4)}`;
const yes = (v: string) => ['si', 'sí', 's', 'x', '1', 'true', 'socio'].includes(v.trim().toLowerCase());

/** Condición frente al IVA con las formas habituales de las planillas. */
function ivaCondition(v: string): (typeof IVA_CONDITIONS)[number] | null {
  const k = normalizeSearch(v).replace(/[^a-z]/g, '');
  if (['ri', 'responsableinscripto', 'inscripto'].includes(k)) return 'Responsable Inscripto';
  if (['mt', 'mono', 'monotributo', 'monotributista'].includes(k)) return 'Monotributo';
  if (['ex', 'exento'].includes(k)) return 'Exento';
  if (['cf', 'consumidorfinal'].includes(k)) return 'Consumidor Final';
  return null;
}

/** Lee el CSV con encabezado: devuelve filas como objetos por columna (sin el `*` de obligatoria). */
export function readTable(buf: Buffer, entity: ImportEntity): { rows: { line: number; v: Record<string, string> }[]; error: string | null } {
  const table = parseCsv(decodeCsv(buf));
  if (table.length < 2) return { rows: [], error: 'El archivo no tiene filas (la primera fila es el encabezado).' };
  if (table.length - 1 > MAX_ROWS) return { rows: [], error: `El archivo tiene más de ${MAX_ROWS} filas: dividilo.` };
  const cols = IMPORT_COLUMNS[entity].map((c) => c.replace('*', ''));
  const header = table[0]!.map(head);
  const missing = IMPORT_COLUMNS[entity].filter((c) => c.endsWith('*') && !header.includes(c.replace('*', '')));
  if (missing.length) return { rows: [], error: `Faltan columnas: ${missing.map((c) => c.replace('*', '')).join(', ')}. El encabezado tiene que tener: ${cols.join(', ')}.` };
  return {
    error: null,
    rows: table.slice(1).map((r, i) => ({ line: i + 2, v: Object.fromEntries(cols.map((c) => [c, (r[header.indexOf(c)] ?? '').trim()])) })),
  };
}

@Injectable()
export class ImportsService {
  constructor(
    @InjectConnection() private readonly conn: Connection,
    private readonly audit: AuditService,
    private readonly backups: BackupsService,
    private readonly settings: SettingsService,
  ) {}

  private get model() {
    return this.conn.model('Import') as Model<ImportDoc>;
  }
  private get customers() {
    return this.conn.model('Customer') as Model<CustomerDoc>;
  }

  async preview(entity: ImportEntity, buf: Buffer, filename: string, cutoff: string, actor: Actor) {
    const { rows: raw, error } = readTable(buf, entity);
    if (error) throw new AppError('VALIDATION_ERROR', 400, error);
    const rows = entity === 'clientes' ? await this.checkCustomers(raw) : entity === 'stock' ? await this.checkStock(raw) : await this.checkBalances(raw);
    const summary = { rows: rows.length, apply: rows.filter((r) => r.action === 'crear' || r.action === 'ajustar').length, skip: rows.filter((r) => r.action === 'omitir').length, errors: rows.filter((r) => r.action === 'error').length };
    const [doc] = await this.model.create([{ entity, status: 'vista_previa', cutoff, filename: filename.slice(0, 120), rows, summary, createdBy: actor.userId ? new Types.ObjectId(actor.userId) : null, createdAt: new Date() }]);
    return this.view(doc!.toObject());
  }

  private async checkCustomers(raw: { line: number; v: Record<string, string> }[]): Promise<ImportRow[]> {
    const seenCuit = new Map<string, number>();
    const seenPhone = new Map<string, number>();
    const out: ImportRow[] = [];
    for (const { line, v } of raw) {
      const iva = ivaCondition(v.condicion_iva ?? '');
      const member = yes(v.socio_circulo ?? '');
      const limit = v.tope ? parseARS(v.tope) : null;
      const parsed = customerCreateSchema.safeParse({
        name: v.nombre,
        cuit: v.cuit,
        ivaCondition: iva ?? '',
        phone: v.telefono,
        email: v.email,
        deliveryAddress: v.domicilio,
        circulo: { member, license: v.matricula },
        preferredPayment: 'transferencia',
        ...(v.tope && limit !== null && limit >= 0 && { creditLimitCents: limit }),
      });
      const errors: string[] = [];
      if (!iva) errors.push(`Condición frente al IVA desconocida ("${v.condicion_iva}"): usá RI, Monotributo, Exento o Consumidor Final`);
      if (v.tope && (limit === null || limit < 0)) errors.push(`Tope inválido ("${v.tope}")`);
      if (!parsed.success) errors.push(...parsed.error.issues.filter((i) => String(i.path[0]) !== 'ivaCondition').map((i) => i.message));
      if (errors.length || !parsed.success) {
        out.push({ line, data: v, action: 'error', note: errors.join(' · ') });
        continue;
      }
      const c = parsed.data;
      const dupCuit = c.cuit ? seenCuit.get(c.cuit) : undefined;
      const dupPhone = c.phone ? seenPhone.get(c.phone) : undefined;
      if (dupCuit || dupPhone) {
        out.push({ line, data: v, action: 'error', note: `Repetido en el archivo con la fila ${dupCuit ?? dupPhone} (mismo ${dupCuit ? 'CUIT' : 'teléfono'})` });
        continue;
      }
      if (c.cuit) seenCuit.set(c.cuit, line);
      if (c.phone) seenPhone.set(c.phone, line);
      const or: Record<string, string>[] = [...(c.cuit ? [{ cuit: c.cuit }] : []), ...(c.phone ? [{ phone: c.phone }] : [])];
      const existing = or.length ? await this.customers.findOne({ system: false, $or: or }, { name: 1, code: 1, cuit: 1 }).lean() : null;
      if (existing) {
        out.push({ line, data: { ...v, _parsed: c }, action: 'omitir', note: `Ya existe: ${existing.code} ${existing.name} (mismo ${c.cuit && existing.cuit === c.cuit ? 'CUIT' : 'teléfono'})` });
        continue;
      }
      out.push({ line, data: { ...v, _parsed: c }, action: 'crear', note: '' });
    }
    return out;
  }

  private async checkStock(raw: { line: number; v: Record<string, string> }[]): Promise<ImportRow[]> {
    const products = new Map((await this.conn.model('Product').find({ sku: op({ $in: [...new Set(raw.map((r) => r.v.sku!.toUpperCase()))] }) }).lean<ProductDoc[]>()).map((p) => [p.sku.toUpperCase(), p]));
    const seen = new Map<string, number>();
    return raw.map(({ line, v }) => {
      const p = products.get((v.sku ?? '').toUpperCase());
      const variant = p?.variants.find((x) => normalizeSearch(x.name) === normalizeSearch(v.variante ?? ''));
      const qty = /^\d+$/.test(v.cantidad ?? '') ? Number(v.cantidad) : null;
      const err = !p ? `No existe el SKU "${v.sku}" (cargá antes el catálogo)` : !variant ? `El producto ${p.sku} no tiene la variante "${v.variante}"` : qty === null ? `Cantidad inválida ("${v.cantidad}"): número entero, 0 o más` : null;
      if (err) return { line, data: v, action: 'error' as const, note: err };
      const key = `${String(p!._id)}:${String(variant!._id)}`;
      if (seen.has(key)) return { line, data: v, action: 'error' as const, note: `Repetida con la fila ${seen.get(key)}` };
      seen.set(key, line);
      const data = { ...v, productId: String(p!._id), variantId: String(variant!._id), qty };
      return qty === variant!.stock ? { line, data, action: 'omitir' as const, note: `Ya tiene ${qty}` } : { line, data, action: 'ajustar' as const, note: `${variant!.stock} → ${qty}` };
    });
  }

  private async checkBalances(raw: { line: number; v: Record<string, string> }[]): Promise<ImportRow[]> {
    const seen = new Map<string, number>();
    const out: ImportRow[] = [];
    for (const { line, v } of raw) {
      const key = (v.cliente ?? '').trim();
      const digits = key.replace(/\D/g, '');
      const c = !key
        ? null
        : await this.customers
            .findOne({ system: false, $or: [{ code: key.toUpperCase() }, ...(digits.length === 11 ? [{ cuit: digits }] : []), { name: key }] as Record<string, string>[] }, { code: 1, name: 1, balanceCents: 1 })
            .lean();
      const cents = parseARS(v.saldo ?? '');
      const err = !c ? `No encontré al cliente "${key}" (por código, CUIT o nombre exacto)` : cents === null ? `Saldo inválido ("${v.saldo}")` : null;
      if (err) {
        out.push({ line, data: v, action: 'error', note: err });
        continue;
      }
      const id = String(c!._id);
      if (seen.has(id)) {
        out.push({ line, data: v, action: 'error', note: `${c!.code} ${c!.name} está repetido con la fila ${seen.get(id)}` });
        continue;
      }
      seen.set(id, line);
      const loaded = await this.conn.model('LedgerEntry').exists({ customerId: c!._id, refType: 'import' });
      const data = { ...v, customerId: id, customer: `${c!.code} ${c!.name}`, cents };
      if (loaded) out.push({ line, data, action: 'error', note: `${c!.code} ${c!.name} ya tiene un saldo inicial importado` });
      else if (cents === 0) out.push({ line, data, action: 'omitir', note: 'Saldo cero' });
      else out.push({ line, data, action: 'ajustar', note: `${cents! > 0 ? 'Debe' : 'A favor'} ${money(Math.abs(cents!))}` });
    }
    return out;
  }

  /** Aplica la vista previa: todo o nada, con copia de seguridad antes (19.2). */
  async apply(id: string, actor: Actor) {
    const imp = isValidObjectId(id) ? await this.model.findById(id).lean() : null;
    if (!imp) throw notFound('No existe esa importación');
    if (imp.status !== 'vista_previa') throw new AppError('INVALID_STATE_TRANSITION', 409, 'Esta importación ya se aplicó.');
    if (imp.summary.errors) throw new AppError('VALIDATION_ERROR', 400, 'El archivo tiene filas con errores: corregilas y volvé a subirlo. No se importó nada.');
    const backupId = await this.backups.beforeRiskyOp(`Antes de importar ${IMPORT_ENTITIES.find(([k]) => k === imp.entity)![1].toLowerCase()}`, actor);
    const credit = (await this.settings.get()).credit;
    const userId = actor.userId ? new Types.ObjectId(actor.userId) : null;
    const rows = imp.rows.filter((r) => r.action === 'crear' || r.action === 'ajustar');
    await withTransaction(this.conn, async (session) => {
      // Una sola vez: el cambio de estado va primero y dentro de la transacción.
      const u = await this.model.updateOne({ _id: imp._id, status: 'vista_previa' }, { $set: { status: 'aplicada', appliedAt: new Date(), appliedBy: userId, backupId } }, { session });
      if (!u.modifiedCount) throw new AppError('INVALID_STATE_TRANSITION', 409, 'Esta importación ya se aplicó.');
      for (const r of rows) {
        if (imp.entity === 'clientes') {
          const c = r.data._parsed as ReturnType<typeof customerCreateSchema.parse>;
          const code = `C${String(await nextNumber(this.conn, 'customer', session)).padStart(4, '0')}`;
          const data = { name: c.name, cuit: c.cuit ?? '', ivaCondition: c.ivaCondition, phone: c.phone || undefined, email: c.email ?? '', deliveryAddress: c.deliveryAddress ?? '', notes: `Importado (${imp.filename}, fila ${r.line})`, circulo: { member: c.circulo?.member ?? false, license: c.circulo?.member ? (c.circulo.license ?? '') : '' }, preferredPayment: c.preferredPayment };
          await this.customers.create([{ ...data, code, creditLimitCents: c.creditLimitCents ?? credit.defaultLimitCents, searchText: customerSearchText({ ...data, code }), createdBy: userId, updatedBy: userId }], { session }).catch((e: { code?: number }) => {
            throw e.code === 11000 ? new AppError('DUPLICATE', 409, `Fila ${r.line}: ya existe un cliente con ese teléfono. No se importó nada.`) : e;
          });
        } else if (imp.entity === 'stock') {
          const p = await this.conn.model('Product').findById(r.data.productId).session(session).lean<ProductDoc>();
          const v = p?.variants.find((x) => String(x._id) === r.data.variantId);
          if (!p || !v) throw new AppError('NOT_FOUND', 404, `Fila ${r.line}: el producto o la variante ya no existe. No se importó nada.`);
          const delta = (r.data.qty as number) - v.stock;
          if (delta) await applyStock(this.conn, session, { productId: p._id, variantId: v._id, qty: delta, reason: 'adjustment', refType: 'import', refId: String(imp._id), note: `Stock inicial al ${ddmmyyyy(imp.cutoff)}`, userId: actor.userId ?? null });
        } else {
          const cents = r.data.cents as number;
          await postLedger(this.conn, session, { customerId: r.data.customerId as string, type: 'ajuste', ...(cents > 0 ? { debitCents: cents } : { creditCents: -cents }), refType: 'import', refId: imp._id, description: `Saldo inicial al ${ddmmyyyy(imp.cutoff)}`, docDate: new Date(`${imp.cutoff}T12:00:00-03:00`), userId: actor.userId ?? null, limit: 'skip' });
        }
      }
      await this.audit.record(actor, { action: 'import.apply', entity: 'import', entityId: String(imp._id), details: { entity: imp.entity, cutoff: imp.cutoff, filename: imp.filename, applied: rows.length, backupId } }, session);
    });
    return this.view((await this.model.findById(imp._id).lean())!);
  }

  async list() {
    const rows = await this.model.find({}, { rows: 0 }).sort({ createdAt: -1 }).limit(30).lean();
    return rows.map((r) => this.view({ ...r, rows: [] }));
  }

  async get(id: string) {
    const r = isValidObjectId(id) ? await this.model.findById(id).lean() : null;
    if (!r) throw notFound('No existe esa importación');
    return this.view(r);
  }

  private view(r: ImportDoc) {
    return {
      id: String(r._id),
      entity: r.entity,
      status: r.status,
      cutoff: r.cutoff,
      filename: r.filename,
      summary: r.summary,
      createdAt: r.createdAt,
      appliedAt: r.appliedAt,
      backupId: r.backupId,
      rows: r.rows.map(({ line, action, note, data }) => ({ line, action, note, data: Object.fromEntries(Object.entries(data).filter(([k]) => !k.startsWith('_') && typeof data[k] === 'string')) })),
    };
  }

  /** Planilla de control (sección 20): lo que el cliente compara con sus datos y firma antes de empezar. */
  async control() {
    const [prod] = await this.conn
      .model('Product')
      .aggregate<{ products: number; variants: number; units: number }>([{ $match: { active: true } }, { $group: { _id: null, products: { $sum: 1 }, variants: { $sum: { $size: '$variants' } }, units: { $sum: { $sum: '$variants.stock' } } } }]);
    const customers = await this.customers.find({ system: false }, { code: 1, name: 1, cuit: 1, balanceCents: 1 }).sort({ code: 1 }).lean();
    const withBalance = customers.filter((c) => c.balanceCents !== 0);
    return {
      generatedAt: new Date(),
      products: prod?.products ?? 0,
      variants: prod?.variants ?? 0,
      units: prod?.units ?? 0,
      customers: customers.length,
      balanceCents: withBalance.reduce((s, c) => s + c.balanceCents, 0),
      balances: withBalance.map((c) => ({ code: c.code, name: c.name, cuit: c.cuit, balanceCents: c.balanceCents })),
    };
  }

  async controlCsv() {
    const c = await this.control();
    const date = new Date(c.generatedAt.getTime() - 3 * 3_600_000).toISOString().slice(0, 16).replace('T', ' ');
    return toCsv(
      ['concepto', 'valor'],
      [
        ['Planilla de control generada', date],
        ['Productos activos', c.products],
        ['Variantes', c.variants],
        ['Unidades en stock', c.units],
        ['Clientes', c.customers],
        ['Suma de saldos de cuenta corriente', money(c.balanceCents)],
        [],
        ['codigo', 'cliente', 'cuit', 'saldo'],
        ...c.balances.map((b) => [b.code, b.name, b.cuit, money(b.balanceCents)]),
        [],
        ['Revisado y aprobado por (firma y aclaración)', ''],
      ],
    );
  }
}

@Controller('imports')
export class ImportsController {
  constructor(private readonly service: ImportsService) {}

  @Get()
  @RequirePermission('imports.run')
  list() {
    return this.service.list();
  }

  @Get('control')
  @RequirePermission('imports.run')
  control() {
    return this.service.control();
  }

  @Get('control.csv')
  @RequirePermission('imports.run')
  async controlCsv(@Res() res: Response) {
    res.setHeader('Content-Type', 'text/csv; charset=utf-8');
    res.setHeader('Content-Disposition', 'attachment; filename="planilla-de-control.csv"');
    res.send(await this.service.controlCsv());
  }

  @Get(':id/report')
  @RequirePermission('imports.run')
  report(@Param('id') id: string) {
    return this.service.get(id);
  }

  /** Vista previa: no escribe nada salvo el registro de la importación. */
  @Post(':entity')
  @RequirePermission('imports.run')
  @UseInterceptors(FileInterceptor('file', { limits: { fileSize: CSV_MAX, files: 1 } }))
  preview(@Param('entity') entity: string, @UploadedFile() file: Express.Multer.File | undefined, @Body() raw: unknown, @Auth() a: AuthContext, @Req() req: Request) {
    if (!IMPORT_ENTITIES.some(([k]) => k === entity)) throw notFound('No existe esa importación');
    const body = new Zod(importPreviewSchema).transform(raw);
    if (!file) throw new AppError('VALIDATION_ERROR', 400, 'Elegí el archivo CSV');
    return this.service.preview(entity as ImportEntity, file.buffer, file.originalname, body.cutoff, { userId: a.userId, ip: clientIp(req) });
  }

  @Post(':id/apply')
  @RequirePermission('imports.run')
  @RequireRecentAuth()
  apply(@Param('id') id: string, @Auth() a: AuthContext, @Req() req: Request) {
    return this.service.apply(id, { userId: a.userId, ip: clientIp(req) });
  }
}
