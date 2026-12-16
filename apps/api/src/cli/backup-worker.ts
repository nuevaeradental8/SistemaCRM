// Contenedor de respaldos (sección 19). Uso:
//   node -r @swc-node/register src/cli/backup-worker.ts            → bucle: turnos programados y pedidos de la app
//   node -r @swc-node/register src/cli/backup-worker.ts --now "nota" → una copia manual ya (deploy/backup-now.sh)
// Variables: BACKUP_MONGODB_URI (usuario `backup`, sin base en la ruta: --oplog exige copiar todo), BACKUP_AGE_RECIPIENT (clave PÚBLICA de age),
// RCLONE_REMOTE (p. ej. `ned:ned-backups`), RCLONE_FILES_REMOTE (remoto `crypt` para uploads), BACKUP_DIR,
// UPLOADS_DIR, BACKUP_CONFIG_DIR (compose, Caddyfile y .env) y, opcional, HEALTHCHECK_PING_URL.
import { spawn } from 'node:child_process';
import { mkdir, rm, stat } from 'node:fs/promises';
import { join } from 'node:path';
import mongoose from 'mongoose';
import { backupSchema } from '../modules/system/models';
import { settingsSchema } from '../modules/settings/settings.model';
import { BackupWorker, type BackupTools } from '../modules/system/backup-worker';

const env = (k: string) => {
  const v = process.env[k];
  if (!v) throw new Error(`Falta ${k}`);
  return v;
};

/** Corre un comando de bash con `pipefail`. Los valores viajan por variables de entorno, nunca pegados al comando. */
function sh(script: string, vars: Record<string, string> = {}): Promise<void> {
  return new Promise((resolve, reject) => {
    const p = spawn('bash', ['-o', 'pipefail', '-c', script], { env: { ...process.env, ...vars }, stdio: ['ignore', 'ignore', 'pipe'] });
    let err = '';
    p.stderr.on('data', (d: Buffer) => (err = (err + d.toString()).slice(-2000)));
    p.on('error', reject);
    p.on('close', (code) => (code === 0 ? resolve() : reject(new Error(err.trim().split('\n').slice(-3).join(' · ') || `salió con código ${code}`))));
  });
}

const tools = (dir: string): BackupTools => ({
  dumpDatabase: (out) => sh('mongodump --uri="$BACKUP_MONGODB_URI" --archive --gzip --oplog | age -r "$BACKUP_AGE_RECIPIENT" -o "$OUT"', { OUT: out }),
  // --immutable: nunca pisa ni borra lo que ya está (las credenciales tampoco deberían poder, 19.4).
  upload: (file, remote) => sh('rclone copyto --immutable "$FILE" "$RCLONE_REMOTE/$DEST"', { FILE: file, DEST: remote }),
  backupFiles: async (stamp) => {
    // Archivos: incremental (solo lo nuevo) por un remoto `crypt` de rclone, que cifra nombres y contenido.
    await sh('rclone copy --immutable "$UPLOADS_DIR" "$RCLONE_FILES_REMOTE/uploads"');
    const name = `config-${stamp}.tar.gz.age`;
    const out = join(dir, name);
    await sh('tar -C "$BACKUP_CONFIG_DIR" -cz . | age -r "$BACKUP_AGE_RECIPIENT" -o "$OUT"', { OUT: out });
    // eslint-disable-next-line security/detect-non-literal-fs-filename -- rutas armadas con BACKUP_DIR y nombres generados acá
    const sizeBytes = (await stat(out)).size;
    await sh('rclone copyto --immutable "$OUT" "$RCLONE_REMOTE/config/$NAME"', { OUT: out, NAME: name });
    await rm(out, { force: true });
    return { sizeBytes, remote: ['archivos', 'config'] };
  },
  ping: async (ok) => {
    const url = process.env.HEALTHCHECK_PING_URL;
    if (url) await fetch(ok ? url : `${url.replace(/\/$/, '')}/fail`, { method: 'POST', signal: AbortSignal.timeout(10_000) });
  },
});

async function main() {
  const dir = process.env.BACKUP_DIR || '/backups';
  // eslint-disable-next-line security/detect-non-literal-fs-filename -- rutas armadas con BACKUP_DIR y nombres generados acá
  await mkdir(dir, { recursive: true });
  for (const k of ['BACKUP_AGE_RECIPIENT', 'RCLONE_REMOTE', 'RCLONE_FILES_REMOTE']) env(k);
  const conn = await mongoose.createConnection(env('BACKUP_MONGODB_URI'), { autoIndex: false, dbName: process.env.BACKUP_DB_NAME || 'ned' }).asPromise();
  conn.model('Backup', backupSchema);
  conn.model('Settings', settingsSchema);
  const worker = new BackupWorker(conn, tools(dir), dir);

  const i = process.argv.indexOf('--now');
  if (i >= 0) {
    // deploy/backup-now.sh: pide una copia manual y la hace (si el bucle ya está corriendo otra, espera su turno).
    const note = process.argv[i + 1] ?? '';
    const deadline = Date.now() + 30 * 60_000;
    let id: unknown = null;
    while (!id) {
      try {
        const [b] = await conn.model('Backup').create([{ kind: 'manual', status: 'pendiente', active: true, note, requestedAt: new Date() }]);
        id = b!._id;
      } catch (e) {
        if ((e as { code?: number }).code !== 11000 || Date.now() > deadline) throw e;
        await new Promise((r) => setTimeout(r, 3_000));
      }
    }
    // Si el bucle del contenedor la toma primero, la espera; si no, la hace este proceso.
    for (;;) {
      await worker.runNext();
      const b = await conn.model('Backup').findById(id).lean<{ status: string; error: string | null; file: string | null; sizeBytes: number | null }>();
      if (b?.status === 'ok') {
        console.log(`✓ copia ${b.file} (${b.sizeBytes} bytes)`);
        break;
      }
      if (b?.status === 'error') throw new Error(`la copia falló: ${b.error}`);
      if (Date.now() > deadline) throw new Error('la copia tardó más de 30 minutos');
      await new Promise((r) => setTimeout(r, 2_000));
    }
    await conn.close();
    return;
  }

  await worker.recoverInterrupted();
  console.log(`Respaldos: esperando turnos y pedidos (copias locales en ${dir}).`);
  let stopping = false;
  for (const sig of ['SIGTERM', 'SIGINT'] as const) process.on(sig, () => (stopping = true));
  while (!stopping) {
    await worker.tick().catch((e: Error) => console.error(`✗ ${e.message}`));
    for (let s = 0; s < 15 && !stopping; s++) await new Promise((r) => setTimeout(r, 1_000));
  }
  await conn.close();
}

main().then(
  () => process.exit(0),
  (e: Error) => {
    console.error(`✗ ${e.message}`);
    process.exit(1);
  },
);
