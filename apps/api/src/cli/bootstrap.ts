// Corre en todos los entornos (también en producción, en cada despliegue). Idempotente:
// crea la configuración con valores por defecto si no existe y sincroniza los índices.
import { auditModel } from '../modules/audit/audit.service';
import { ensureSettings } from '../modules/settings/settings.service';
import type { SettingsData } from '../modules/settings/settings.model';
import { ensureConsumidorFinal } from '../modules/customers/customers';
import { connect, run } from './db';

void run(async () => {
  const conn = await connect();
  await ensureSettings(conn.model<SettingsData>('Settings'));
  for (const model of [...Object.values(conn.models), auditModel(conn)]) {
    await model.createCollection().catch(() => undefined);
    await model.syncIndexes();
    console.log(`✓ índices de ${model.collection.collectionName}`);
  }
  await ensureConsumidorFinal(conn);
  console.log('✓ cliente de sistema Consumidor final');
  console.log('✓ configuración inicial lista');
  await conn.close();
});
