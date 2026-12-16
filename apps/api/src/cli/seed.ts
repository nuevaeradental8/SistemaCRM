// Datos de ejemplo (sección 14). Solo en desarrollo: se niega a correr en producción.
// Etapa 1: los 4 usuarios de la demo. Cada etapa suma sus datos, todos marcados `example: true`.
import { pinSchema } from '@ned/shared';
import { hashSecret } from '../modules/auth/password';
import { ensureSettings } from '../modules/settings/settings.service';
import type { SettingsData } from '../modules/settings/settings.model';
import type { Types } from 'mongoose';
import { seedCustomers, seedInventory, seedInvoices, seedOrders, seedPurchasing, seedSales, seedWhatsapp, seedFollowups } from './example-data';
import { connect, run } from './db';

const USERS = [
  { name: 'Marina', email: 'marina@ejemplo.test', role: 'admin' },
  { name: 'Julián', email: 'julian@ejemplo.test', role: 'ventas' },
  { name: 'Sofía', email: 'sofia@ejemplo.test', role: 'ventas' },
  // En la demo es "Depósito y reparto": el rol depósito ya incluye entregar (16.3).
  { name: 'Hernán', email: 'hernan@ejemplo.test', role: 'deposito' },
  // Repartidor de la demo (Etapa 4): ve solo sus tandas.
  { name: 'Cristian', email: 'cristian@ejemplo.test', role: 'reparto' },
] as const;

void run(async () => {
  if (process.env.NODE_ENV === 'production') throw new Error('El seed de ejemplo nunca corre en producción.');
  const password = process.env.SEED_PASSWORD ?? '';
  const pin = process.env.SEED_PIN ?? '';
  if (password.length < 10) throw new Error('Definí SEED_PASSWORD (mínimo 10 caracteres) en el .env');
  if (!pinSchema.safeParse(pin).success) throw new Error('Definí SEED_PIN (4 a 6 dígitos) en el .env');

  const conn = await connect();
  const Users = conn.model('User');
  const real = await Users.countDocuments({ example: { $ne: true } });
  if (real > 0) throw new Error('La base tiene usuarios reales: el seed de ejemplo no se mezcla con datos reales.');

  await ensureSettings(conn.model<SettingsData>('Settings'));
  const [passwordHash, pinHash] = await Promise.all([hashSecret(password), hashSecret(pin)]);
  for (const u of USERS) {
    await Users.updateOne(
      { email: u.email },
      { $set: { ...u, passwordHash, pinHash, active: true, example: true, failedLogins: 0, lockedUntil: null, pinFailed: 0 } },
      { upsert: true },
    );
    console.log(`✓ ${u.name} (${u.role}) — ${u.email}`);
  }
  const marina = await Users.findOne({ email: 'marina@ejemplo.test' }, { _id: 1 }).lean<{ _id: Types.ObjectId }>();
  const inv = await seedInventory(conn, marina?._id ?? null);
  console.log(inv.created ? '✓ Inventario: 4 distribuidores y 8 productos con variantes' : '· Inventario de ejemplo ya cargado');
  const cus = await seedCustomers(conn, marina?._id ?? null);
  console.log(cus.created ? '✓ Clientes: 6 de ejemplo con movimientos de cuenta corriente' : '· Clientes de ejemplo ya cargados');
  const ord = await seedOrders(conn, marina?._id ?? null);
  console.log(ord.created ? '✓ Pedidos en todos los estados, 5 tandas y 6 presupuestos' : '· Pedidos de ejemplo ya cargados');
  const pos = await seedSales(conn);
  console.log(pos.created ? '✓ Mostrador: ventas del día, 3 remitos sin facturar de C05 y una venta en pausa' : '· Ventas de mostrador de ejemplo ya cargadas');
  const fac = await seedInvoices(conn);
  console.log(fac.created ? '✓ Facturas: A, B, Círculo en 3 y 6 cuotas y una pendiente de cargar en ARCA (CAE de ejemplo)' : '· Facturas de ejemplo ya cargadas');
  const comp = await seedPurchasing(conn, marina?._id ?? null);
  console.log(comp.created ? '✓ Compras: un pedido pendiente a un distribuidor y otro recibido con su ingreso' : '· Compras de ejemplo ya cargadas');
  const wa = await seedWhatsapp(conn);
  console.log(wa.created ? '✓ WhatsApp: 3 conversaciones (un pedido del bot, una consulta con aviso de reposición y un número derivado)' : '· Conversaciones de ejemplo ya cargadas');
  const fu = await seedFollowups(conn);
  console.log(fu.created ? `✓ Para probar sin claves: comprobante de transferencia por confirmar, conversación fuera de las 24 h, devolución ${fu.returnNumber ?? ''} y avisos en Inicio` : '· Casos de prueba ya cargados');
  console.log('\nContraseña: SEED_PASSWORD del .env · PIN: SEED_PIN del .env');
  await conn.close();
});
