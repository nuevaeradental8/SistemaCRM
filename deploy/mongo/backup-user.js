/* global db */
// Usuario `backup` del contenedor de respaldos (sección 19). Idempotente: corre con el volumen vacío (initdb.d)
// y en bases que ya existen, a mano (docs/puesta-en-produccion.md):
//   docker compose exec -T mongo mongosh -u root -p "$MONGO_ROOT_PASSWORD" --quiet --file /docker-entrypoint-initdb.d/backup-user.js
// Puede leer todo (rol `backup`, incluido el oplog para --oplog) y solo escribir en la colección `backups`.

const admin = db.getSiblingDB('admin');
const pwd = process.env.MONGO_BACKUP_PASSWORD;
if (!pwd) throw new Error('Falta MONGO_BACKUP_PASSWORD');

if (!admin.getRole('nedBackupWorker')) {
  admin.createRole({
    role: 'nedBackupWorker',
    privileges: [{ resource: { db: 'ned', collection: 'backups' }, actions: ['find', 'insert', 'update'] }],
    roles: [],
  });
}
const roles = [{ role: 'backup', db: 'admin' }, { role: 'nedBackupWorker', db: 'admin' }];
if (admin.getUser('backup')) admin.updateUser('backup', { pwd, roles });
else admin.createUser({ user: 'backup', pwd, roles });
