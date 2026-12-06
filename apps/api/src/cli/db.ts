import mongoose from 'mongoose';
import { auditModel } from '../modules/audit/audit.service';
import { fileSchema } from '../modules/files/files.service';
import { settingsSchema } from '../modules/settings/settings.model';
import { MODELS } from '../modules/users/models';
import { INVENTORY_MODELS } from '../modules/inventory/models';
import { CUSTOMER_MODELS } from '../modules/customers/models';
import { ORDER_MODELS } from '../modules/orders/models';
import { BILLING_MODELS } from '../modules/billing/models';
import { INVOICING_MODELS } from '../modules/invoicing/models';
import { PURCHASING_MODELS } from '../modules/purchasing/models';

/** Conexión para los comandos de consola, con los mismos modelos que la API. */
export async function connect(uri = process.env.MONGODB_MIGRATIONS_URI || process.env.MONGODB_URI) {
  if (!uri) throw new Error('Falta MONGODB_URI (o MONGODB_MIGRATIONS_URI) en el .env');
  const conn = await mongoose.createConnection(uri, { autoIndex: false }).asPromise();
  for (const [name, schema] of Object.entries({ ...MODELS, ...INVENTORY_MODELS, ...CUSTOMER_MODELS, ...ORDER_MODELS, ...BILLING_MODELS, ...INVOICING_MODELS, ...PURCHASING_MODELS })) conn.model(name, schema);
  conn.model('Settings', settingsSchema);
  conn.model('File', fileSchema);
  auditModel(conn);
  return conn;
}

export async function run(fn: () => Promise<void>) {
  try {
    await fn();
    process.exit(0);
  } catch (e) {
    console.error(`\n✗ ${(e as Error).message}`);
    process.exit(1);
  }
}
