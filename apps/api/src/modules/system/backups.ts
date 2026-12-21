import { Body, Controller, Get, Injectable, Logger, Param, Post, Req, Res, type OnModuleInit } from '@nestjs/common';
import { InjectConnection } from '@nestjs/mongoose';
import { backupKindLabel, backupRequestSchema, nextSlot } from '@ned/shared';
import type { Request, Response } from 'express';
import { createReadStream } from 'node:fs';
import { stat } from 'node:fs/promises';
import { basename, join } from 'node:path';
import { isValidObjectId, Types, type Connection, type Model } from 'mongoose';
import type { z } from 'zod';
import { Auth, clientIp, RequirePermission, RequireRecentAuth, type AuthContext } from '../../common/auth-context';
import { config } from '../../common/config';
import { op } from '../../common/db';
import { AppError, notFound } from '../../common/errors';
import { Zod } from '../../common/validation';
import { AuditService, type Actor } from '../audit/audit.service';
import { notify } from '../invoicing/arca.service';
import { JobsService } from '../jobs/jobs.service';
import { MailService } from '../mail/mail.service';
import type { BackupDoc } from './models';
import { SettingsService } from '../settings/settings.service';

// Sección 19: la API pide copias, las lista, las baja (las locales, de 48 h) y vigila que se hagan.
// Las hace el contenedor `backup` (src/cli/backup-worker.ts), que es el único con las herramientas y las credenciales.

const isDup = (e: unknown) => (e as { code?: number }).code === 11000;
const STALE_TITLE = 'No hay copias de seguridad en las últimas 12 horas';

@Injectable()
export class BackupsService implements OnModuleInit {
  private readonly log = new Logger('Backups');
  constructor(
    @InjectConnection() private readonly conn: Connection,
    private readonly audit: AuditService,
    private readonly settings: SettingsService,
    private readonly mail: MailService,
    private readonly jobs: JobsService,
  ) {}

  private get model() {
    return this.conn.model('Backup') as Model<BackupDoc>;
  }

  onModuleInit() {
    this.jobs.define('backups.watchdog', () => this.watchdog(), { every: '15 minutes' });
  }

  get enabled() {
    return config().BACKUP_ENABLED === 'true';
  }

  async list() {
    const rows = await this.model.find().sort({ requestedAt: -1 }).limit(60).lean();
    const users = await this.conn.model('User').find({ _id: op({ $in: rows.map((r) => r.requestedBy).filter(Boolean) }) }, { name: 1 }).lean<{ _id: Types.ObjectId; name: string }[]>();
    const local = new Set(await Promise.all(rows.map(async (r) => (r.file && (await this.localPath(r.file)) ? String(r._id) : null))));
    return rows.map((r) => ({
      id: String(r._id),
      kind: r.kind,
      kindLabel: backupKindLabel(r.kind),
      status: r.status,
      note: r.note,
      requestedBy: users.find((u) => r.requestedBy && u._id.equals(r.requestedBy))?.name ?? (r.requestedBy ? '—' : 'Sistema'),
      requestedAt: r.requestedAt,
      finishedAt: r.finishedAt,
      durationMs: r.durationMs,
      sizeBytes: r.sizeBytes,
      remote: r.remote,
      step: r.step,
      error: r.error,
      downloadable: local.has(String(r._id)),
    }));
  }

  /** Último resultado y próximo turno (Estado del sistema). */
  async summary() {
    const s = (await this.settings.get()).backup;
    const last = await this.model.findOne({ kind: op({ $ne: 'archivos' }), status: op({ $in: ['ok', 'error'] }) }).sort({ requestedAt: -1 }).lean();
    const lastOk = last?.status === 'ok' ? last : await this.model.findOne({ kind: op({ $ne: 'archivos' }), status: 'ok' }).sort({ requestedAt: -1 }).lean();
    return {
      enabled: this.enabled,
      last: last && { at: last.finishedAt ?? last.requestedAt, status: last.status, sizeBytes: last.sizeBytes, error: last.error },
      lastOkAt: lastOk?.finishedAt ?? null,
      next: this.enabled ? nextSlot(s.schedule, new Date()) : null,
      running: !!(await this.model.exists({ active: true })),
    };
  }

  /** Pide una copia (19.3). Si ya hay una pendiente o en curso, no arranca otra. */
  async request(kind: 'manual' | 'operacion', note: string, actor: Actor) {
    try {
      const [b] = await this.model.create([{ kind, status: 'pendiente', active: true, note, requestedBy: actor.userId ? new Types.ObjectId(actor.userId) : null, requestedAt: new Date() }]);
      await this.audit.record(actor, { action: 'backup.request', entity: 'backup', entityId: String(b!._id), details: { kind, note } });
      return { id: String(b!._id) };
    } catch (e) {
      if (isDup(e)) throw new AppError('BACKUP_IN_PROGRESS', 409, 'Ya hay una copia de seguridad en curso. Esperá a que termine.');
      throw e;
    }
  }

  /**
   * 19.2: copia automática antes de una operación riesgosa (cambio masivo de precios, importación).
   * Espera a que termine; si falla, la operación no se hace. Sin contenedor de respaldos (desarrollo), se saltea.
   */
  async beforeRiskyOp(reason: string, actor: Actor, timeoutMs = 120_000): Promise<string | null> {
    if (!this.enabled || !(await this.settings.get()).backup.beforeRiskyOps) return null;
    const until = Date.now() + timeoutMs;
    let id: string | null = null;
    while (!id) {
      try {
        id = (await this.request('operacion', reason, actor)).id;
      } catch (e) {
        if (!(e instanceof AppError && e.code === 'BACKUP_IN_PROGRESS') || Date.now() > until) throw e;
        await new Promise((r) => setTimeout(r, 1_000));
      }
    }
    for (;;) {
      const b = await this.model.findById(id, { status: 1, error: 1 }).lean();
      if (b?.status === 'ok') return id;
      if (b?.status === 'error') throw new AppError('BACKUP_FAILED', 503, `No se pudo hacer la copia de seguridad previa (${b.error ?? 'error'}): no se aplicó nada.`);
      if (Date.now() > until) throw new AppError('BACKUP_FAILED', 503, 'La copia de seguridad previa está tardando demasiado: no se aplicó nada. Probá de nuevo en unos minutos.');
      await new Promise((r) => setTimeout(r, 1_000));
    }
  }

  private async localPath(file: string) {
    const p = join(config().BACKUP_DIR, basename(file));
    // eslint-disable-next-line security/detect-non-literal-fs-filename -- rutas armadas con BACKUP_DIR y nombres generados acá
    return (await stat(p).catch(() => null))?.isFile() ? p : null;
  }

  async download(id: string, actor: Actor, res: Response) {
    const b = isValidObjectId(id) ? await this.model.findById(id).lean() : null;
    const path = b?.status === 'ok' && b.file ? await this.localPath(b.file) : null;
    if (!b || !path) throw notFound('Esa copia ya no está en el servidor (se guardan 48 h). Pedísela al técnico desde el almacenamiento externo.');
    await this.audit.record(actor, { action: 'backup.download', entity: 'backup', entityId: id, details: { file: b.file, sizeBytes: b.sizeBytes } });
    res.setHeader('Content-Type', 'application/octet-stream');
    res.setHeader('Content-Disposition', `attachment; filename="${basename(b.file!)}"`);
    // eslint-disable-next-line security/detect-non-literal-fs-filename -- rutas armadas con BACKUP_DIR y nombres generados acá
    createReadStream(path).pipe(res);
  }

  /** Cada 15 minutos: fallas, copias trabadas, caída de tamaño y 12 h sin copias (19.5). */
  async watchdog(now = new Date()) {
    const s = await this.settings.get();
    const say = (title: string, text: string) => notify(this.conn, s, this.mail, 'backup.failed', title, text).catch((e: Error) => this.log.error(`No se pudo avisar: ${e.message}`));
    // Pedidos que el contenedor nunca tomó (apagado o caído).
    await this.model.updateMany(
      { status: 'pendiente', requestedAt: op({ $lt: new Date(now.getTime() - 30 * 60_000) }) },
      { $set: { status: 'error', active: false, error: 'El contenedor de respaldos no respondió en 30 minutos', finishedAt: now } },
    );
    // Copias que quedaron "en curso" (el contenedor se cortó a la mitad, o vienen de una copia restaurada).
    await this.model.updateMany(
      { status: 'en_curso', startedAt: op({ $lt: new Date(now.getTime() - 2 * 3_600_000) }) },
      { $set: { status: 'error', active: false, step: '', error: 'Quedó a medias (más de 2 horas sin terminar)', finishedAt: now } },
    );
    for (const b of await this.model.find({ status: 'error', checkedAt: null }).lean()) {
      await say(`Falló la copia de seguridad (${backupKindLabel(b.kind).toLowerCase()})`, `La copia pedida el ${b.requestedAt.toLocaleString('es-AR', { timeZone: 'America/Argentina/Buenos_Aires' })} falló: ${b.error ?? 'sin detalle'}. Revisá Configuración → Datos y sistema.`);
      await this.model.updateOne({ _id: b._id }, { $set: { checkedAt: now } });
    }
    for (const b of await this.model.find({ status: 'ok', checkedAt: null }).sort({ requestedAt: 1 }).lean()) {
      const prev = await this.model.findOne({ status: 'ok', kind: b.kind === 'archivos' ? 'archivos' : op({ $ne: 'archivos' }), requestedAt: op({ $lt: b.requestedAt }) }).sort({ requestedAt: -1 }).lean();
      if (b.kind !== 'archivos' && prev?.sizeBytes && b.sizeBytes !== null && b.sizeBytes < prev.sizeBytes * 0.5) {
        await say('La copia de seguridad pesa mucho menos que la anterior', `La copia del ${b.requestedAt.toLocaleString('es-AR', { timeZone: 'America/Argentina/Buenos_Aires' })} pesa ${b.sizeBytes} bytes y la anterior ${prev.sizeBytes}. Puede faltar información: revisá la base.`);
      }
      await this.model.updateOne({ _id: b._id }, { $set: { checkedAt: now } });
    }
    if (this.enabled) {
      const since = new Date(now.getTime() - 12 * 3_600_000);
      const recent = await this.model.exists({ status: 'ok', kind: op({ $ne: 'archivos' }), finishedAt: op({ $gte: since }) });
      const told = await this.conn.model('Notification').exists({ event: 'backup.failed', title: STALE_TITLE, at: op({ $gte: since }) });
      if (!recent && !told) await say(STALE_TITLE, 'No llegó ninguna copia de la base en 12 horas. Revisá que el contenedor `backup` esté corriendo (docs/restauracion.md).');
    }
  }
}

@Controller('backups')
export class BackupsController {
  constructor(private readonly service: BackupsService) {}

  @Get()
  @RequirePermission('backups.run', 'backups.download')
  list() {
    return this.service.list();
  }

  /** "Hacer copia ahora" 🔒. El progreso llega por socket (colección `backups`). */
  @Post()
  @RequirePermission('backups.run')
  @RequireRecentAuth()
  request(@Body(new Zod(backupRequestSchema)) body: z.infer<typeof backupRequestSchema>, @Auth() a: AuthContext, @Req() req: Request) {
    return this.service.request('manual', body.note ?? '', { userId: a.userId, ip: clientIp(req) });
  }

  /** Baja el archivo cifrado 🔒 (sin la clave de respaldos no se puede abrir). */
  @Get(':id/download')
  @RequirePermission('backups.download')
  @RequireRecentAuth()
  async download(@Param('id') id: string, @Auth() a: AuthContext, @Req() req: Request, @Res() res: Response) {
    await this.service.download(id, { userId: a.userId, ip: clientIp(req) }, res);
  }
}
