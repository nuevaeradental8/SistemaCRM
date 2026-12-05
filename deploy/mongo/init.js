/* global db */
// Inicialización de MongoDB (desarrollo y producción). Corre una sola vez, con el volumen vacío.
// Crea los usuarios separados de 16.8 y deja auditLog como solo inserción para el usuario `app` (16.9).
//
// auditLog vive en una base aparte (`ned_audit`): los privilegios de MongoDB se suman y no se pueden restar,
// así que con readWrite sobre `ned` sería imposible negar el borrado de una sola colección.
// Las transacciones pueden abarcar las dos bases (ver docs/decisiones.md).

const APP_DB = 'ned';
const AUDIT_DB = 'ned_audit';

const admin = db.getSiblingDB('admin');

admin.createRole({
  role: 'nedAuditAppendOnly',
  privileges: [
    { resource: { db: AUDIT_DB, collection: 'auditLog' }, actions: ['find', 'insert', 'createIndex', 'listIndexes'] },
    { resource: { db: AUDIT_DB, collection: '' }, actions: ['listCollections'] },
  ],
  roles: [],
});

admin.createUser({
  user: 'app',
  pwd: process.env.MONGO_APP_PASSWORD,
  roles: [{ role: 'readWrite', db: APP_DB }, { role: 'nedAuditAppendOnly', db: 'admin' }],
});

admin.createUser({
  user: 'migrations',
  pwd: process.env.MONGO_MIGRATIONS_PASSWORD,
  roles: [
    { role: 'readWrite', db: APP_DB },
    { role: 'dbAdmin', db: APP_DB },
    { role: 'nedAuditAppendOnly', db: 'admin' },
    { role: 'dbAdmin', db: AUDIT_DB },
  ],
});

admin.createUser({
  user: 'readonly',
  pwd: process.env.MONGO_READONLY_PASSWORD,
  roles: [{ role: 'read', db: APP_DB }, { role: 'read', db: AUDIT_DB }],
});
