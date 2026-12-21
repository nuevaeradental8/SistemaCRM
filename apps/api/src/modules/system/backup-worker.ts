import { backupFolders, dueSlot, type BackupKind, type BackupSettings } from '@ned/shared';
import { readdir, rename, rm, stat } from 'node:fs/promises';
import { join } from 'node:path';
import type { Connection, Model } from 'mongoose';
import { DEFAULT_SETTINGS } from '../settings/settings.model';
import type { BackupDoc } from './models';

/**
 * Herramientas del contenedor de respaldos (19.1 y 19.4). Las reales están en src/cli/backup-worker.ts
 * (mongodump + age + rclone); los tests usan unas simuladas.
 */
export interface BackupTools {
  /** Volcado de toda la base en el mismo instante (`--oplog`), comprimido y cifrado, en `outFile`. */
  dumpDatabase(outFile: string): Promise<void>;
  /** Copia un archivo local al almacenamiento externo (`carpeta/nombre`), sin pisar lo que ya existe. */
  upload(localFile: string, remotePath: string): Promise<void>;
  /** Copia incremental de `uploads` (solo lo nuevo) y la configuración cifrada (compose, Caddyfile, .env). */
  backupFiles(stamp: string): Promise<{ sizeBytes: number | null; remote: string[] }>;
  /** Aviso al monitor externo (Healthchecks.io), si está configurado. */
  ping(ok: boolean): Promise<void>;
}

const LOCAL_HOURS = 48;
const STAMP = (d: Date) => new Date(d.getTime() - 3 * 3_600_000).toISOString().slice(0, 16).replace(/[-:T]/g, '').replace(/^(\d{8})/, '$1-');

export class BackupWorker {
  private readonly model: Model<BackupDoc>;
  constructor(
    private readonly conn: Connection,
    private readonly tools: BackupTools,
    private readonly dir: string,
    private readonly now: () => Date = () => new Date(),
  ) {
    this.model = conn.model('Backup') as Model<BackupDoc>;
  }

  private async backupSettings(): Promise<BackupSettings> {
    const s = await this.conn.collection('settings').findOne<{ backup?: Partial<BackupSettings> }>({ _id: 'main' as never }, { projection: { backup: 1 } });
    return { ...DEFAULT_SETTINGS.backup, ...(s?.backup ?? {}) };
  }

  /** Al arrancar: lo que quedó "en curso" se cortó con el contenedor. */
  async recoverInterrupted() {
    await this.model.updateMany({ status: 'en_curso' }, { $set: { status: 'error', active: false, error: 'Se interrumpió (se reinició el contenedor de respaldos)', finishedAt: this.now() } });
  }

  /** Encola los turnos programados que tocan (base y archivos). Un turno ocupado por otra copia se reintenta en la próxima vuelta. */
  async schedule() {
    const s = await this.backupSettings();
    const now = this.now();
    const add = async (kind: BackupKind, slot: string) => {
      await this.model.create([{ kind, status: 'pendiente', active: true, slot, requestedAt: now }]).catch((e: { code?: number }) => {
        if (e.code !== 11000) throw e;
      });
    };
    const base = dueSlot(s.schedule, now);
    if (base) await add('automatica', base.key);
    const files = dueSlot([s.filesSchedule], now);
    if (files) await add('archivos', `archivos ${files.key}`);
  }

  /** Toma la copia pendiente más vieja y la hace. Devuelve false si no había nada. */
  async runNext(): Promise<boolean> {
    const b = await this.model.findOneAndUpdate({ status: 'pendiente' }, { $set: { status: 'en_curso', startedAt: this.now(), step: 'Empezando' } }, { sort: { requestedAt: 1 }, returnDocument: 'after' }).lean();
    if (!b) return false;
    const started = Date.now();
    const step = (text: string) => this.model.updateOne({ _id: b._id }, { $set: { step: text } });
    try {
      const s = await this.backupSettings();
      const stamp = `${STAMP(b.requestedAt)}-${b.kind}-${String(b._id).slice(-6)}`;
      let result: { sizeBytes: number | null; remote: string[]; file: string | null };
      if (b.kind === 'archivos') {
        await step('Copiando archivos y configuración');
        result = { ...(await this.tools.backupFiles(stamp)), file: null };
      } else {
        await step('Copiando la base');
        const name = `ned-${stamp}.age`;
        const part = join(this.dir, `${name}.part`);
        await this.tools.dumpDatabase(part);
        // eslint-disable-next-line security/detect-non-literal-fs-filename -- rutas armadas con BACKUP_DIR y nombres generados acá
        await rename(part, join(this.dir, name));
        // eslint-disable-next-line security/detect-non-literal-fs-filename -- rutas armadas con BACKUP_DIR y nombres generados acá
        const sizeBytes = (await stat(join(this.dir, name))).size;
        const slot = b.slot ? { date: b.slot.slice(0, 10), time: b.slot.slice(11, 16) } : null;
        const folders = backupFolders(b.kind, slot, s.schedule);
        await step('Subiendo al almacenamiento externo');
        for (const f of folders) await this.tools.upload(join(this.dir, name), `${f}/${name}`);
        result = { sizeBytes, remote: folders, file: name };
      }
      await this.model.updateOne({ _id: b._id }, { $set: { status: 'ok', active: false, step: '', finishedAt: this.now(), durationMs: Date.now() - started, ...result } });
      await this.tools.ping(true).catch(() => undefined);
    } catch (e) {
      const msg = ((e as Error).message || 'error').trim().slice(-400);
      await this.model.updateOne({ _id: b._id }, { $set: { status: 'error', active: false, step: '', error: msg, finishedAt: this.now(), durationMs: Date.now() - started } });
      await rm(join(this.dir, `ned-${STAMP(b.requestedAt)}-${b.kind}-${String(b._id).slice(-6)}.age.part`), { force: true });
      await this.tools.ping(false).catch(() => undefined);
    }
    return true;
  }

  /** 19.4: en el servidor quedan solo las copias de las últimas 48 h. */
  async prune() {
    const limit = this.now().getTime() - LOCAL_HOURS * 3_600_000;
    // eslint-disable-next-line security/detect-non-literal-fs-filename -- rutas armadas con BACKUP_DIR y nombres generados acá
    for (const f of await readdir(this.dir).catch(() => [] as string[])) {
      if (!f.startsWith('ned-')) continue;
      const p = join(this.dir, f);
      // eslint-disable-next-line security/detect-non-literal-fs-filename -- rutas armadas con BACKUP_DIR y nombres generados acá
      if ((await stat(p)).mtimeMs < limit) await rm(p, { force: true });
    }
  }

  /** Una vuelta del bucle: turnos, todas las pendientes y limpieza. */
  async tick() {
    await this.schedule();
    while (await this.runNext());
    await this.prune();
  }
}
