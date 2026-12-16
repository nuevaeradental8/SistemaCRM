// Datos de ejemplo de inventario (sección 14), tomados de la demo. Todo marcado `example: true`.
// Lo usan `pnpm api seed` (solo desarrollo) y el servidor de E2E.
import { ean13 } from '@ned/shared';
import { Types, type Connection } from 'mongoose';
import { op } from '../common/db';
import { withTransaction } from '../common/transaction';
import { searchTextOf } from '../modules/inventory/products.service';
import { applyStock } from '../modules/inventory/stock';

export const EXAMPLE_DISTRIBUTORS = [
  { key: 'D01', name: 'Pampa Insumos Dentales SRL', cuit: '30714022885', contactName: 'Germán Ortiz', phone: '+54 9 11 4521-7730', email: 'ventas@pampainsumos.com.ar', paymentTerms: '30 días', leadTimeDays: 3, notes: 'Pedido mínimo $150.000. Entregan martes y jueves.' },
  { key: 'D02', name: 'Descartables del Atlántico', cuit: '30709881231', contactName: 'Romina Paz', phone: '+54 9 223 611-2040', email: 'pedidos@descatlantico.com.ar', paymentTerms: '15 días', leadTimeDays: 1, notes: 'Local en MDP, se puede retirar en el día.' },
  { key: 'D03', name: 'Endo Sur Importaciones', cuit: '30712556902', contactName: 'Pablo Ferrari', phone: '+54 9 11 3388-1192', email: 'pablo@endosur.com.ar', paymentTerms: 'Contado', leadTimeDays: 5, notes: '5% de bonificación pagando por transferencia.' },
  { key: 'D04', name: 'Odonto Litoral SA', cuit: '30698745127', contactName: 'Lucas Benítez', phone: '+54 9 341 520-8811', email: 'comercial@odontolitoral.com.ar', paymentTerms: '45 días', leadTimeDays: 4, notes: '' },
] as const;

type V = [name: string, stock: number];
export const EXAMPLE_PRODUCTS: { sku: string; dist: string; name: string; brand: string; category: string; unit: string; price: number; min: number; variants: V[] }[] = [
  { sku: 'GUA-NIT-100', dist: 'D02', name: 'Guantes de nitrilo sin polvo', brand: 'Descarpack', category: 'descartables', unit: 'caja x100', price: 9800, min: 20, variants: [['XS', 12], ['S', 48], ['M', 64], ['L', 9], ['XL', 0]] },
  { sku: 'RES-Z350-4G', dist: 'D01', name: 'Resina Filtek Z350 XT jeringa 4 g', brand: '3M', category: 'restauración', unit: 'jeringa', price: 38500, min: 6, variants: [['A1', 14], ['A2', 22], ['A3', 17], ['A3.5', 5], ['B1', 3]] },
  { sku: 'ANE-CAR-4%', dist: 'D03', name: 'Carticaína 4% c/ epinefrina', brand: 'Totalcaína Forte', category: 'anestesia', unit: 'caja x50 tubos', price: 52000, min: 10, variants: [['1:100.000', 31], ['1:200.000', 8]] },
  { sku: 'FRE-DIA-FG', dist: 'D01', name: 'Fresas diamantadas FG', brand: 'KG Sorensen', category: 'rotatorios', unit: 'unidad', price: 2900, min: 30, variants: [['1012 redonda', 85], ['2135 cono', 40], ['3118 llama', 22]] },
  { sku: 'ALG-JEL-450', dist: 'D04', name: 'Alginato fraguado normal 450 g', brand: 'Jeltrate', category: 'impresión', unit: 'bolsa', price: 11200, min: 12, variants: [['Normal', 26], ['Rápido', 11]] },
  { sku: 'ION-VIT-15', dist: 'D01', name: 'Ionómero vítreo restaurador', brand: 'GC Fuji IX', category: 'restauración', unit: 'kit', price: 46800, min: 4, variants: [['A2', 6], ['A3', 2]] },
  { sku: 'BAR-TRI-50', dist: 'D02', name: 'Barbijo triple capa con elástico', brand: 'Bioseg', category: 'descartables', unit: 'caja x50', price: 4300, min: 25, variants: [['Celeste', 70], ['Blanco', 18]] },
  { sku: 'LIM-K-21', dist: 'D03', name: 'Limas K manuales 21 mm', brand: 'Dentsply Maillefer', category: 'endodoncia', unit: 'blister x6', price: 8900, min: 10, variants: [['#15-40', 19], ['#45-80', 7], ['#08', 0]] },
];

/** Carga distribuidores y productos de ejemplo si todavía no hay. Idempotente. */
export async function seedInventory(conn: Connection, userId: Types.ObjectId | null = null) {
  const Product = conn.model('Product');
  if (await Product.exists({ example: true })) return { created: false };

  await withTransaction(conn, async (session) => {
    const distIds = new Map<string, Types.ObjectId>();
    for (const d of EXAMPLE_DISTRIBUTORS) {
      const { key, ...data } = d;
      const [doc] = await conn.model('Distributor').create([{ ...data, priceListUpdatedAt: new Date(Date.now() - 30 * 86_400_000), example: true, createdBy: userId }], { session });
      distIds.set(key, doc!._id as Types.ObjectId);
    }
    let code = 100;
    for (const p of EXAMPLE_PRODUCTS) {
      const variants = p.variants.map(([name]) => ({ _id: new Types.ObjectId(), name, barcode: ean13(`7790000${String(code++).padStart(5, '0')}`), stock: 0, minStock: p.min }));
      const priceCents = p.price * 100;
      const [doc] = await Product.create(
        [
          {
            sku: p.sku,
            name: p.name,
            brand: p.brand,
            category: p.category,
            unit: p.unit,
            distributorId: distIds.get(p.dist),
            priceCents,
            lastCostCents: Math.round(priceCents * 0.68),
            variants,
            searchText: searchTextOf({ sku: p.sku, name: p.name, brand: p.brand, variants }),
            example: true,
            createdBy: userId,
          },
        ],
        { session },
      );
      await conn.model('Barcode').insertMany(variants.map((v) => ({ _id: v.barcode, productId: doc!._id, variantId: v._id })), { session });
      for (const [i, [, stock]] of p.variants.entries()) {
        if (stock) await applyStock(conn, session, { productId: doc!._id as Types.ObjectId, variantId: variants[i]!._id, qty: stock, reason: 'adjustment', refType: 'manual', note: 'Stock inicial (ejemplo)', userId: userId ? String(userId) : null });
      }
    }
    // Un cambio de precio viejo para que el historial no arranque vacío.
    await conn.model('PriceChange').create(
      [
        {
          userId,
          at: new Date(Date.now() - 20 * 86_400_000),
          scope: 'bulk',
          filter: { distributorId: String(distIds.get('D02')) },
          rule: { type: 'pct', value: 8, rounding: 100 },
          description: 'Aumento 8% (redondeo a $100) · ejemplo',
          items: [
            { sku: 'GUA-NIT-100', name: 'Guantes de nitrilo sin polvo', fromCents: 910_000, toCents: 980_000 },
            { sku: 'BAR-TRI-50', name: 'Barbijo triple capa con elástico', fromCents: 400_000, toCents: 430_000 },
          ],
        },
      ],
      { session },
    );
    await conn.model('Settings').updateOne(
      { _id: 'main' },
      { $addToSet: { 'catalogLists.brands': { $each: EXAMPLE_PRODUCTS.map((p) => p.brand) }, 'catalogLists.units': { $each: EXAMPLE_PRODUCTS.map((p) => p.unit) } } },
      { session },
    );
  });
  return { created: true };
}

// Clientes de la demo (sección 14): 6 clientes, 4 socios del Círculo. Los CUIT de la demo no tienen dígito
// verificador válido: acá se corrigió el último dígito. Topes en centavos.
export const EXAMPLE_CUSTOMERS = [
  { key: 'C01', name: 'Dra. Valeria Sosa', cuit: '27284512362', ivaCondition: 'Monotributo', circulo: { member: true, license: 'MP 4512' }, phone: '+54 9 223 512-3344', email: 'vsosa.odonto@gmail.com', deliveryAddress: 'Rivadavia 2875, 2° B', preferredPayment: 'transferencia', creditLimitCents: 30_000_000 },
  { key: 'C02', name: 'Clínica Dental Atlántica SRL', cuit: '30712345671', ivaCondition: 'Responsable Inscripto', circulo: { member: false, license: '' }, phone: '+54 9 223 400-1188', email: 'compras@dentalatlantica.com.ar', deliveryAddress: 'Av. Colón 3410', preferredPayment: 'cuenta_corriente', creditLimitCents: 150_000_000 },
  { key: 'C03', name: 'Dr. Martín Iturralde', cuit: '20301128747', ivaCondition: 'Monotributo', circulo: { member: true, license: 'MP 3877' }, phone: '+54 9 223 488-1029', email: 'iturralde.mj@hotmail.com', deliveryAddress: 'San Luis 1920', preferredPayment: 'circulo', creditLimitCents: 0 },
  { key: 'C04', name: 'Od. Lucía Ferreyra', cuit: '27356671207', ivaCondition: 'Monotributo', circulo: { member: true, license: 'MP 6021' }, phone: '+54 9 223 600-7781', email: 'lu.ferreyra.odo@gmail.com', deliveryAddress: 'Juan B. Justo 5120', preferredPayment: 'contra_reembolso', creditLimitCents: 15_000_000 },
  { key: 'C05', name: 'Consultorio Sonrisas (Dr. Gómez)', cuit: '20258744110', ivaCondition: 'Responsable Inscripto', circulo: { member: false, license: '' }, phone: '+54 9 223 533-0921', email: 'sonrisas.consultorio@gmail.com', deliveryAddress: 'Av. Constitución 6210', preferredPayment: 'cuenta_corriente', creditLimitCents: 80_000_000 },
  { key: 'C06', name: 'Dr. Esteban Ruiz', cuit: '20330049120', ivaCondition: 'Monotributo', circulo: { member: true, license: 'MP 5190' }, phone: '+54 9 223 455-9002', email: 'eruiz.dental@gmail.com', deliveryAddress: 'Gascón 2244', preferredPayment: 'transferencia', creditLimitCents: 20_000_000 },
] as const;

type Mov =
  | { kind: 'saldo_inicial' | 'monto_pendiente'; cents: number; concept: string; daysAgo?: number }
  | { kind: 'cobro'; cents: number; method: string; reference: string; daysAgo?: number }
  | { kind: 'descuento' | 'acreditacion'; cents: number; concept: string; daysAgo?: number };

// Uno sobre el tope (C02), uno con deuda vencida (C04), el resto con saldo o al día.
const EXAMPLE_MOVEMENTS: Record<string, Mov[]> = {
  C01: [
    { kind: 'saldo_inicial', cents: 12_000_000, concept: 'Saldo inicial', daysAgo: 20 },
    { kind: 'cobro', cents: 5_000_000, method: 'transferencia', reference: 'Op 88213', daysAgo: 6 },
  ],
  C02: [
    { kind: 'saldo_inicial', cents: 140_000_000, concept: 'Saldo inicial', daysAgo: 25 },
    { kind: 'monto_pendiente', cents: 24_000_000, concept: 'Flete y armado de consultorio', daysAgo: 3 },
    { kind: 'cobro', cents: 10_000_000, method: 'cheque', reference: 'Cheque Galicia 4471', daysAgo: 1 },
  ],
  C04: [
    { kind: 'monto_pendiente', cents: 9_500_000, concept: 'Saldo de pedido anterior', daysAgo: 45 },
    { kind: 'acreditacion', cents: 2_000_000, concept: 'Devolución de producto fallado', daysAgo: 10 },
  ],
  C05: [
    { kind: 'saldo_inicial', cents: 42_000_000, concept: 'Saldo inicial', daysAgo: 18 },
    { kind: 'cobro', cents: 15_000_000, method: 'efectivo', reference: '', daysAgo: 4 },
    { kind: 'descuento', cents: 1_200_000, concept: 'Bonificación por volumen', daysAgo: 2 },
  ],
};

/** Carga los clientes de ejemplo y sus movimientos de cuenta corriente si todavía no hay. Idempotente. */
export async function seedCustomers(conn: Connection, userId: Types.ObjectId | null = null) {
  const Customer = conn.model('Customer');
  if (await Customer.exists({ example: true })) return { created: false };
  const { normalizePhone, normalizeSearch } = await import('@ned/shared');
  const { nextNumber } = await import('../common/counters');
  const { postLedger } = await import('../modules/customers/ledger');
  const uid = userId ? String(userId) : null;

  await withTransaction(conn, async (session) => {
    for (const c of EXAMPLE_CUSTOMERS) {
      const { key, ...data } = c;
      const code = `C${String(await nextNumber(conn, 'customer', session)).padStart(4, '0')}`;
      const phone = normalizePhone(data.phone)!;
      const [doc] = await Customer.create(
        [{ ...data, phone, code, searchText: normalizeSearch([data.name, code, data.cuit, phone.slice(1)].join(' ')), example: true, createdBy: userId }],
        { session },
      );
      for (const m of EXAMPLE_MOVEMENTS[key] ?? []) {
        const at = new Date(Date.now() - (m.daysAgo ?? 0) * 86_400_000);
        const _id = new Types.ObjectId();
        let entryId: Types.ObjectId;
        if (m.kind === 'saldo_inicial' || m.kind === 'monto_pendiente') {
          const inicial = m.kind === 'saldo_inicial';
          const number = inicial ? '' : `NDI-${String(await nextNumber(conn, 'debit_note_internal', session)).padStart(4, '0')}`;
          const r = await postLedger(conn, session, { customerId: doc!._id as Types.ObjectId, type: inicial ? 'ajuste' : 'nota_debito', debitCents: m.cents, refType: inicial ? null : 'charge', refId: inicial ? null : _id, refNumber: number, description: inicial ? `Saldo inicial al ${at.toLocaleDateString('es-AR')}` : `Monto pendiente · ${m.concept}`, userId: uid });
          entryId = r.entry._id;
          if (!inicial) await conn.model('Charge').create([{ _id, number, customerId: doc!._id, at, amountCents: m.cents, concept: m.concept, kind: 'monto_pendiente', userId, ledgerEntryId: entryId, example: true }], { session });
        } else {
          const cobro = m.kind === 'cobro';
          const number = cobro ? `RC-${String(await nextNumber(conn, 'receipt', session)).padStart(5, '0')}` : `NCI-${String(await nextNumber(conn, 'credit_note_internal', session)).padStart(4, '0')}`;
          const r = await postLedger(conn, session, {
            customerId: doc!._id as Types.ObjectId,
            type: cobro ? 'cobro' : m.kind === 'descuento' ? 'descuento' : 'nota_credito',
            creditCents: m.cents,
            refType: 'payment',
            refId: _id,
            refNumber: number,
            description: cobro ? ['Cobro', m.method, m.reference].filter(Boolean).join(' · ') : `${m.kind === 'descuento' ? 'Descuento' : 'Acreditación'} · ${m.concept}`,
            userId: uid,
          });
          entryId = r.entry._id;
          await conn.model('Payment').create(
            [{ _id, number, customerId: doc!._id, at, amountCents: m.cents, kind: m.kind, method: cobro ? m.method : null, reference: cobro ? m.reference : m.concept, origin: cobro ? 'pedidos' : 'ajuste', cashRegister: cobro, userId, ledgerEntryId: entryId, example: true }],
            { session },
          );
        }
        // Fecha de ejemplo en el pasado (solo el seed reescribe `at`).
        await conn.model('LedgerEntry').updateOne({ _id: entryId }, { $set: { at, example: true } }, { session });
      }
    }
  });
  return { created: true };
}

// ---------- Etapa 4: pedidos, tandas y presupuestos de la demo ----------

type It = [sku: string, variant: string, qty: number];
interface ExampleOrder {
  c: string;
  source: 'whatsapp' | 'manual';
  status: 'nuevo' | 'preparando' | 'en_tanda' | 'entregado';
  method: 'transferencia' | 'contra_reembolso' | 'cuenta_corriente' | 'circulo';
  items: It[];
  daysAgo: number;
  note?: string;
  run?: string;
  delivered?: { time: string; receivedBy: string };
  quote?: string;
}

const EXAMPLE_ORDERS: ExampleOrder[] = [
  { c: 'C01', source: 'whatsapp', status: 'nuevo', method: 'transferencia', items: [['RES-Z350-4G', 'A2', 3], ['GUA-NIT-100', 'S', 2]], daysAgo: 0, note: 'Entregar a la tarde' },
  { c: 'C03', source: 'whatsapp', status: 'nuevo', method: 'circulo', items: [['ANE-CAR-4%', '1:100.000', 2]], daysAgo: 0 },
  // C02 ya supera el tope: este pedido muestra el aviso rojo y pide autorización.
  { c: 'C02', source: 'manual', status: 'nuevo', method: 'cuenta_corriente', items: [['FRE-DIA-FG', '2135 cono', 5]], daysAgo: 0 },
  { c: 'C02', source: 'manual', status: 'preparando', method: 'transferencia', items: [['BAR-TRI-50', 'Celeste', 10], ['GUA-NIT-100', 'M', 8], ['ALG-JEL-450', 'Normal', 4]], daysAgo: 0 },
  { c: 'C04', source: 'whatsapp', status: 'preparando', method: 'contra_reembolso', items: [['LIM-K-21', '#15-40', 3], ['FRE-DIA-FG', '1012 redonda', 10]], daysAgo: 0 },
  { c: 'C05', source: 'whatsapp', status: 'en_tanda', method: 'contra_reembolso', items: [['ION-VIT-15', 'A3', 1], ['GUA-NIT-100', 'L', 4]], daysAgo: 3, run: 'T3' },
  { c: 'C06', source: 'manual', status: 'en_tanda', method: 'transferencia', items: [['RES-Z350-4G', 'A3', 2]], daysAgo: 3, run: 'T1' },
  { c: 'C02', source: 'manual', status: 'entregado', method: 'cuenta_corriente', items: [['GUA-NIT-100', 'M', 6]], daysAgo: 3, run: 'P1', delivered: { time: '18:25', receivedBy: 'Recepción (Paula)' } },
  { c: 'C01', source: 'whatsapp', status: 'entregado', method: 'transferencia', items: [['ANE-CAR-4%', '1:100.000', 1]], daysAgo: 5, run: 'P2', delivered: { time: '10:47', receivedBy: 'Secretaria (Marta)' }, quote: 'convertido' },
];

/** Tandas: 3 próximas (T1–T3) y 2 pasadas (P1, P2) con las entregas registradas. Días relativos a hoy. */
const EXAMPLE_RUNS: Record<string, { day: number; from: string; to: string; driver: 'hernan' | 'cristian'; capacity: number; departed?: string }> = {
  T1: { day: 1, from: '09:00', to: '12:00', driver: 'hernan', capacity: 10 },
  T2: { day: 1, from: '15:00', to: '18:00', driver: 'hernan', capacity: 10 },
  T3: { day: 2, from: '09:00', to: '12:00', driver: 'cristian', capacity: 8 },
  P1: { day: -1, from: '15:00', to: '18:00', driver: 'hernan', capacity: 10, departed: '14:50' },
  P2: { day: -2, from: '09:00', to: '12:00', driver: 'hernan', capacity: 10, departed: '09:05' },
};

/** Presupuestos en todos los estados. `old`: factor del precio con que se cargó (precios viejos). */
const EXAMPLE_QUOTES: { key: string; c: string; status: string; items: It[]; daysAgo: number; old?: number }[] = [
  { key: 'borrador', c: 'C06', status: 'borrador', items: [['LIM-K-21', '#15-40', 4], ['ANE-CAR-4%', '1:100.000', 1]], daysAgo: 0 },
  { key: 'aceptado', c: 'C05', status: 'aceptado', items: [['ION-VIT-15', 'A2', 2], ['RES-Z350-4G', 'A2', 4], ['FRE-DIA-FG', '2135 cono', 10]], daysAgo: 2 },
  { key: 'enviado', c: 'C02', status: 'enviado', items: [['GUA-NIT-100', 'M', 20], ['BAR-TRI-50', 'Celeste', 20], ['ALG-JEL-450', 'Normal', 6]], daysAgo: 3, old: 0.97 },
  { key: 'convertido', c: 'C01', status: 'convertido', items: [['ANE-CAR-4%', '1:100.000', 1]], daysAgo: 6, old: 0.93 },
  { key: 'rechazado', c: 'C03', status: 'rechazado', items: [['ALG-JEL-450', 'Rápido', 2]], daysAgo: 9 },
  { key: 'vencido', c: 'C04', status: 'vencido', items: [['RES-Z350-4G', 'A1', 3]], daysAgo: 13, old: 0.86 },
];

/** Pedidos en todos los estados, tandas y presupuestos de ejemplo. Los confirmados descuentan stock con movimiento. Idempotente. */
export async function seedOrders(conn: Connection, userId: Types.ObjectId | null = null) {
  if (await conn.model('Order').exists({ example: true })) return { created: false };
  const { totalsOf, lineNet, deliveryCompliance } = await import('@ned/shared');
  const { nextNumber } = await import('../common/counters');
  const { addDays, endOfDayAR, todayAR } = await import('../modules/orders/lines');
  const today = todayAR();
  const users = await conn.model('User').find({ email: op({ $in: ['hernan@ejemplo.test', 'cristian@ejemplo.test'] }) }, { email: 1 }).lean<{ _id: Types.ObjectId; email: string }[]>();
  const driver = (k: 'hernan' | 'cristian') => users.find((u) => u.email.startsWith(k))?._id ?? null;
  const customers = new Map<string, Types.ObjectId>();
  for (const c of EXAMPLE_CUSTOMERS) {
    const doc = await conn.model('Customer').findOne({ example: true, name: c.name }, { _id: 1 }).lean<{ _id: Types.ObjectId }>();
    if (doc) customers.set(c.key, doc._id);
  }
  const products = await conn.model('Product').find({ example: true }).lean<{ _id: Types.ObjectId; sku: string; name: string; priceCents: number; vatRate: number; variants: { _id: Types.ObjectId; name: string }[] }[]>();
  const lines = (items: It[], factor = 1) =>
    items.map(([sku, variant, qty]) => {
      const p = products.find((x) => x.sku === sku)!;
      const v = p.variants.find((x) => x.name === variant)!;
      const price = Math.round((p.priceCents * factor) / 100) * 100;
      return { productId: p._id, variantId: v._id, sku, name: p.name, variantName: v.name, qty, unitPriceCents: price, listPriceCentsAtEntry: price, discountPct: 0, vatRate: p.vatRate, lineNetCents: lineNet(price, qty) };
    });
  const at = (daysAgo: number, time = '10:00') => new Date(`${addDays(today, -daysAgo)}T${time}:00-03:00`);
  const event = (type: string, when: Date) => ({ at: when, userId, type });
  const { issueRemito } = await import('../modules/billing/remitos');
  const { ensureSettings } = await import('../modules/settings/settings.service');
  await ensureSettings(conn.model('Settings') as never);
  const settings = (await conn.model('Settings').findById('main').lean()) as unknown as import('../modules/settings/settings.model').SettingsData;
  const who = { userId: String(userId ?? new Types.ObjectId()), name: 'Seed', role: 'admin', permissions: [] };

  await withTransaction(conn, async (session) => {
    const runs = new Map<string, { _id: Types.ObjectId; date: string; from: string; to: string; departedAt: Date | null }>();
    for (const [key, r] of Object.entries(EXAMPLE_RUNS)) {
      const date = addDays(today, r.day);
      const departedAt = r.departed ? new Date(`${date}T${r.departed}:00-03:00`) : null;
      const [doc] = await conn.model('DeliveryRun').create([{ date, windowFrom: r.from, windowTo: r.to, driverUserId: driver(r.driver), capacity: r.capacity, departedAt, example: true, createdBy: userId }], { session });
      runs.set(key, { _id: doc!._id as Types.ObjectId, date, from: r.from, to: r.to, departedAt });
    }

    const quoteIds = new Map<string, Types.ObjectId>();
    for (const q of EXAMPLE_QUOTES) {
      const items = lines(q.items, q.old);
      const issuedAt = at(q.daysAgo);
      const number = `PR-${String(await nextNumber(conn, 'quote', session)).padStart(4, '0')}`;
      const events = [event('created', issuedAt), ...(q.status === 'vencido' ? [event('expired', at(q.daysAgo - 7, '23:59'))] : [])];
      const [doc] = await conn.model('Quote').create(
        [
          {
            number,
            customerId: customers.get(q.c),
            status: q.status,
            issuedAt,
            validUntil: endOfDayAR(addDays(today, 7 - q.daysAgo)),
            items,
            totals: totalsOf(items),
            priceListDate: issuedAt,
            sends: ['enviado', 'aceptado'].includes(q.status) ? [{ channel: 'whatsapp', at: issuedAt, userId, status: 'manual', providerId: null }] : [],
            events,
            example: true,
            createdBy: userId,
          },
        ],
        { session },
      );
      quoteIds.set(q.key, doc!._id as Types.ObjectId);
    }

    for (const o of EXAMPLE_ORDERS) {
      const _id = new Types.ObjectId();
      const items = lines(o.items);
      const number = `P-${String(await nextNumber(conn, 'order', session)).padStart(4, '0')}`;
      const createdAt = at(o.daysAgo, '09:30');
      const committed = o.status !== 'nuevo';
      if (committed) {
        for (const l of items) await applyStock(conn, session, { productId: l.productId, variantId: l.variantId, qty: -l.qty, reason: 'order_confirmed', refType: 'order', refId: String(_id), note: number, userId: userId ? String(userId) : null });
      }
      const run = o.run ? runs.get(o.run)! : null;
      const deliveredAt = o.delivered && run ? new Date(`${run.date}T${o.delivered.time}:00-03:00`) : null;
      const comp = o.delivered && run ? deliveryCompliance(o.delivered.time, run.from, run.to, 15) : null;
      const events = [event('created', createdAt), ...(committed ? [event('confirmed', createdAt)] : []), ...(run ? [event('dispatched', createdAt)] : []), ...(deliveredAt ? [event('delivered', deliveredAt)] : [])];
      await conn.model('Order').create(
        [
          {
            _id,
            number,
            customerId: customers.get(o.c),
            source: o.source,
            status: o.status,
            items,
            totals: totalsOf(items),
            payment: { method: o.method, installments: o.method === 'circulo' ? 3 : null, posMethod: null },
            stockCommitted: committed,
            quoteId: o.quote ? quoteIds.get(o.quote) : null,
            deliveryNote: o.note ?? '',
            delivery: {
              runId: run?._id ?? null,
              windowFrom: run?.from ?? null,
              windowTo: run?.to ?? null,
              departedAt: run?.departedAt ?? null,
              deliveredAt,
              receivedBy: o.delivered?.receivedBy ?? '',
              compliance: comp?.compliance ?? null,
              lateMinutes: comp?.lateMinutes ?? 0,
              onTime: comp ? comp.compliance === 'en_franja' : null,
            },
            events,
            example: true,
            createdBy: userId,
          },
        ],
        { session },
      );
      // createdAt es inmutable para Mongoose: la fecha de ejemplo se escribe directo en la colección.
      await conn.collection('orders').updateOne({ _id }, { $set: { createdAt } }, { session });
      // Etapa 5: lo que está en tanda o entregado tiene su remito (6.3.2), con la venta asentada en la cuenta corriente.
      if (run) {
        const customer = await conn.model('Customer').findById(customers.get(o.c)).session(session).lean();
        const [y, m, d] = run.date.split('-');
        const order = { _id, number, customerId: customers.get(o.c)!, items, totals: totalsOf(items), discountPct: 0, payment: { method: o.method, installments: o.method === 'circulo' ? 3 : null, posMethod: null }, buyerName: '', buyerDocument: '' };
        const r = await issueRemito(conn, session, { order, customer: customer as never, settings, delivery: `Tanda ${d}/${m}/${y} ${run.from}–${run.to}`, who, limit: 'skip' });
        await backdate(conn, session, r, createdAt);
        await conn.collection('orders').updateOne({ _id }, { $set: { remitoId: r.remitoId } }, { session });
      }
      if (o.quote) await conn.model('Quote').updateOne({ _id: quoteIds.get(o.quote) }, { $set: { orderId: _id } }, { session });
    }
  });
  return { created: true };
}

/** Fecha de ejemplo en el pasado para un remito y su asiento (solo el seed reescribe fechas). */
async function backdate(conn: Connection, session: import('mongoose').ClientSession, r: { remitoId: Types.ObjectId; ledgerEntryId: Types.ObjectId | null }, when: Date) {
  await conn.collection('remitos').updateOne({ _id: r.remitoId }, { $set: { issuedAt: when, example: true } }, { session });
  if (r.ledgerEntryId) await conn.collection('ledgerEntries').updateOne({ _id: r.ledgerEntryId }, { $set: { at: when, example: true } }, { session });
}

// ---------- Etapa 5: ventas de mostrador ----------

/** Ventas de mostrador: las del día (caja con local y pedidos) y dos anteriores de C05, que junta 3 remitos sin facturar. */
const EXAMPLE_POS: { c: string | 'CF'; method: 'efectivo' | 'debito' | 'cuenta_corriente' | 'qr'; items: It[]; daysAgo: number; time: string; seller: 'julian' | 'sofia' }[] = [
  { c: 'C05', method: 'cuenta_corriente', items: [['GUA-NIT-100', 'M', 2]], daysAgo: 12, time: '11:20', seller: 'julian' },
  { c: 'C05', method: 'cuenta_corriente', items: [['BAR-TRI-50', 'Celeste', 3], ['ALG-JEL-450', 'Normal', 1]], daysAgo: 6, time: '16:05', seller: 'sofia' },
  { c: 'CF', method: 'efectivo', items: [['BAR-TRI-50', 'Celeste', 1], ['GUA-NIT-100', 'S', 1]], daysAgo: 0, time: '09:12', seller: 'julian' },
  { c: 'C01', method: 'debito', items: [['RES-Z350-4G', 'A2', 1]], daysAgo: 0, time: '10:40', seller: 'sofia' },
  { c: 'C05', method: 'cuenta_corriente', items: [['FRE-DIA-FG', '1012 redonda', 4]], daysAgo: 0, time: '11:55', seller: 'julian' },
  { c: 'CF', method: 'qr', items: [['GUA-NIT-100', 'L', 2]], daysAgo: 0, time: '12:30', seller: 'sofia' },
];

/** Idempotente: si ya hay ventas de mostrador de ejemplo, no hace nada. */
export async function seedSales(conn: Connection) {
  if (await conn.model('Order').exists({ example: true, source: 'pos' })) return { created: false };
  const { totalsOf, lineNet, POS_TO_PAYMENT } = await import('@ned/shared');
  const { nextNumber } = await import('../common/counters');
  const { addDays, todayAR } = await import('../modules/orders/lines');
  const { issueRemito } = await import('../modules/billing/remitos');
  const { postLedger } = await import('../modules/customers/ledger');
  const { ensureSettings } = await import('../modules/settings/settings.service');
  const { ensureConsumidorFinal } = await import('../modules/customers/customers');
  await ensureSettings(conn.model('Settings') as never);
  await ensureConsumidorFinal(conn);
  const settings = (await conn.model('Settings').findById('main').lean()) as unknown as import('../modules/settings/settings.model').SettingsData;
  const today = todayAR();
  const users = await conn.model('User').find({ email: op({ $in: ['julian@ejemplo.test', 'sofia@ejemplo.test'] }) }, { email: 1, name: 1 }).lean<{ _id: Types.ObjectId; email: string; name: string }[]>();
  const products = await conn.model('Product').find({ example: true }).lean<{ _id: Types.ObjectId; sku: string; name: string; priceCents: number; vatRate: number; variants: { _id: Types.ObjectId; name: string }[] }[]>();
  const customerOf = async (key: string) =>
    key === 'CF' ? conn.model('Customer').findOne({ code: 'CF' }).lean() : conn.model('Customer').findOne({ example: true, name: EXAMPLE_CUSTOMERS.find((c) => c.key === key)!.name }).lean();

  await withTransaction(conn, async (session) => {
    for (const v of EXAMPLE_POS) {
      const seller = users.find((u) => u.email.startsWith(v.seller))!;
      const who = { userId: String(seller._id), name: seller.name, role: 'ventas', permissions: [] };
      const c = (await customerOf(v.c)) as unknown as { _id: Types.ObjectId; system: boolean; name: string };
      const items = v.items.map(([sku, variant, qty]) => {
        const p = products.find((x) => x.sku === sku)!;
        const pv = p.variants.find((x) => x.name === variant)!;
        return { productId: p._id, variantId: pv._id, sku, name: p.name, variantName: pv.name, qty, unitPriceCents: p.priceCents, listPriceCentsAtEntry: p.priceCents, discountPct: 0, vatRate: p.vatRate, lineNetCents: lineNet(p.priceCents, qty) };
      });
      const totals = totalsOf(items);
      const when = new Date(`${addDays(today, -v.daysAgo)}T${v.time}:00-03:00`);
      const _id = new Types.ObjectId();
      const number = `P-${String(await nextNumber(conn, 'order', session)).padStart(4, '0')}`;
      for (const l of items) await applyStock(conn, session, { productId: l.productId, variantId: l.variantId, qty: -l.qty, reason: 'pos_sale', refType: 'order', refId: String(_id), note: number, userId: who.userId });
      const onAccount = v.method === 'cuenta_corriente';
      const order = { _id, number, customerId: c._id, items, totals, discountPct: 0, payment: { method: onAccount ? 'cuenta_corriente' : 'contado', installments: null, posMethod: v.method }, buyerName: '', buyerDocument: '' };
      const r = await issueRemito(conn, session, { order, customer: c as never, settings, delivery: 'Retira en el local', who, limit: 'skip' });
      await backdate(conn, session, r, when);
      if (!onAccount) {
        const pid = new Types.ObjectId();
        const pnum = `RC-${String(await nextNumber(conn, 'receipt', session)).padStart(5, '0')}`;
        const entry = c.system
          ? null
          : await postLedger(conn, session, { customerId: c._id, type: 'cobro', creditCents: totals.totalCents, refType: 'payment', refId: pid, refNumber: pnum, description: `Cobro ${pnum} · mostrador ${number}`, userId: who.userId });
        if (entry) await conn.collection('ledgerEntries').updateOne({ _id: entry.entry._id }, { $set: { at: when, example: true } }, { session });
        await conn.model('Payment').create(
          [{ _id: pid, number: pnum, customerId: c._id, at: when, amountCents: totals.totalCents, kind: 'cobro', method: POS_TO_PAYMENT[v.method as keyof typeof POS_TO_PAYMENT], reference: `Mostrador ${number} · R ${r.formatted}`, allocations: [{ orderId: _id, remitoId: r.remitoId, amountCents: totals.totalCents }], origin: 'local', cashRegister: true, userId: seller._id, ledgerEntryId: entry?.entry._id ?? null, example: true }],
          { session },
        );
      }
      await conn.model('Order').create(
        [{ ...order, source: 'pos', status: 'entregado', stockCommitted: true, remitoId: r.remitoId, sellerUserId: seller._id, delivery: { deliveredAt: when }, events: [{ at: when, userId: seller._id, type: 'pos_sale' }], example: true, createdBy: seller._id }],
        { session },
      );
      await conn.collection('orders').updateOne({ _id }, { $set: { createdAt: when } }, { session });
    }
    // Una venta en pausa de Sofía (consumidor final con un producto).
    const p = products.find((x) => x.sku === 'BAR-TRI-50')!;
    await conn.model('PosDraft').create(
      [{ userId: users.find((u) => u.email.startsWith('sofia'))!._id, customerId: (await customerOf('CF') as unknown as { _id: Types.ObjectId })._id, items: [{ productId: String(p._id), variantId: String(p.variants[0]!._id), qty: 2 }], posMethod: 'efectivo', paused: true, pausedAt: new Date() }],
      { session },
    );
  });
  return { created: true };
}

// ---------- Etapa 6: facturas y Círculo ----------

/**
 * Facturas de ejemplo ya autorizadas (CAE de ejemplo, no de ARCA; en el punto de venta manual): una A de la Clínica, una de Valeria Sosa por el
 * Círculo en 3 cuotas, una factura manual de Martín Iturralde en 6 cuotas y una B pendiente de cargar en ARCA.
 * Consultorio Sonrisas conserva sus remitos sin facturar. Idempotente.
 */
export async function seedInvoices(conn: Connection) {
  if (await conn.model('Invoice').exists({ example: true })) return { created: false };
  const s = await import('@ned/shared');
  const { postLedger } = await import('../modules/customers/ledger');
  const { issuerSnapshot, partySnapshot } = await import('../modules/billing/remitos');
  const { ensureSettings } = await import('../modules/settings/settings.service');
  const { todayAR } = await import('../modules/orders/lines');
  await ensureSettings(conn.model('Settings') as never);
  const settings = (await conn.model('Settings').findById('main').lean()) as unknown as import('../modules/settings/settings.model').SettingsData;
  const arca = { ...{ pointOfSale: 3, manualPointOfSale: 4, cuit: '', env: 'homologacion' }, ...(settings.arca as object) } as { pointOfSale: number; manualPointOfSale: number; cuit: string; env: string };
  const circulo = { surcharges: { '1': 0, '3': 600, '6': 1400 }, closingDay: 25, ...((settings as { circulo?: object }).circulo ?? {}) } as { surcharges: Record<string, number>; closingDay: number };
  const byName = async (key: string) => (await conn.model('Customer').findOne({ example: true, name: EXAMPLE_CUSTOMERS.find((c) => c.key === key)!.name }).lean()) as unknown as import('../modules/customers/models').CustomerDoc;
  const counters = new Map<string, number>();
  const nextNum = (pv: number, tipo: number) => {
    const k = `${pv}:${tipo}`;
    counters.set(k, (counters.get(k) ?? 0) + 1);
    return counters.get(k)!;
  };

  await withTransaction(conn, async (session) => {
    const make = async (o: {
      key: string;
      letter: 'A' | 'B';
      remitoFilter?: Record<string, unknown>;
      manualLines?: { description: string; qty: number; unitPriceCents: number }[];
      payment: { method: 'cuenta_corriente' | 'cobrado' | 'circulo'; installments: number };
      pendingManual?: boolean;
      daysAgo: number;
    }) => {
      const c = await byName(o.key);
      const remitos = o.remitoFilter ? ((await conn.model('Remito').find({ customerId: c._id, invoiceId: null, ...o.remitoFilter }).session(session).lean()) as unknown as import('../modules/billing/models').RemitoDoc[]) : [];
      if (o.remitoFilter && !remitos.length) return;
      const lines: import('@ned/shared').InvoiceLine[] = o.manualLines
        ? o.manualLines.map((l) => ({ ...l, sku: '', netCents: l.qty * l.unitPriceCents, vatRate: 2100, kind: 'item' as const }))
        : remitos.flatMap((r) => r.items.map((l) => ({ description: `${l.name} — ${l.variantName}`, sku: l.sku, qty: l.qty, unitPriceCents: l.unitPriceCents, netCents: s.applyDiscount(l.lineNetCents, r.discountPct), vatRate: l.vatRate, kind: 'item' as const })));
      const bps = o.payment.method === 'circulo' ? (circulo.surcharges[String(o.payment.installments)] ?? 0) : 0;
      if (bps) {
        const net = s.circuloSurchargeNet(s.invoiceTotals(lines).netCents, bps);
        lines.push({ description: `Recargo financiación Círculo · ${o.payment.installments} cuotas`, sku: 'REC-CIRC', qty: 1, unitPriceCents: net, netCents: net, vatRate: 2100, kind: 'surcharge' });
      }
      const totals = s.invoiceTotals(lines);
      // Las de ejemplo van al punto de venta manual (cargadas a mano): no ocupan números del de webservice, que asigna ARCA.
      const pv = arca.manualPointOfSale;
      const cbteTipo = s.CBTE_TIPO.factura[o.letter];
      const number = o.pendingManual ? null : nextNum(pv, cbteTipo);
      const _id = new Types.ObjectId();
      const when = new Date(Date.now() - o.daysAgo * 86_400_000);
      const label = `Factura ${o.letter} ${s.formatInvoiceNumber(pv, number)}`;
      const entries: Types.ObjectId[] = [];
      let chargeId: Types.ObjectId | null = null;
      if (!o.pendingManual) {
        const surcharge = lines.filter((l) => l.kind === 'surcharge').reduce((a, l) => a + l.netCents + s.vatOf(l.netCents, l.vatRate), 0);
        if (o.manualLines) {
          chargeId = new Types.ObjectId();
          const e = await postLedger(conn, session, { customerId: c._id, type: 'factura_manual', debitCents: totals.totalCents, refType: 'invoice', refId: _id, refNumber: label, description: `${label} · factura manual`, limit: 'skip' });
          entries.push(e.entry._id);
          await conn.model('Charge').create([{ _id: chargeId, number: label, customerId: c._id, at: when, amountCents: totals.totalCents, concept: o.manualLines.map((l) => l.description).join(', '), kind: 'factura_manual', invoiceId: _id, ledgerEntryId: e.entry._id, example: true }], { session });
        } else if (surcharge) {
          const e = await postLedger(conn, session, { customerId: c._id, type: 'nota_debito', debitCents: surcharge, refType: 'invoice', refId: _id, refNumber: label, description: `${label} · recargo Círculo ${o.payment.installments} cuotas`, limit: 'skip' });
          entries.push(e.entry._id);
        }
        for (const id of entries) await conn.collection('ledgerEntries').updateOne({ _id: id }, { $set: { at: when, example: true } }, { session });
        if (o.payment.method === 'circulo') {
          const first = s.firstPeriod(todayAR(when), circulo.closingDay);
          const amounts = s.installmentsOf(totals.totalCents, o.payment.installments);
          await conn.model('CirculoInstallment').create(
            amounts.map((amountCents, k) => ({ invoiceId: _id, customerId: c._id, license: c.circulo?.license ?? '', cuit: c.cuit ?? '', invoiceLabel: label, period: s.addMonths(first, k), n: k + 1, of: amounts.length, amountCents, example: true })),
            { session, ordered: true },
          );
        }
      }
      const cae = number ? `7${String(46_000_000_000_000 + number * 7919 + cbteTipo).slice(-13)}` : null;
      await conn.model('Invoice').create(
        [
          {
            _id,
            type: 'factura',
            letter: o.letter,
            cbteTipo,
            pointOfSale: pv,
            number,
            formatted: s.formatInvoiceNumber(pv, number),
            customerId: c._id,
            remitoIds: remitos.map((r) => r._id),
            remitoNumbers: remitos.map((r) => r.formatted),
            orderIds: remitos.flatMap((r) => r.orderIds),
            manual: !!o.manualLines,
            lines,
            discountPct: 0,
            totals,
            payment: { method: o.payment.method, installments: o.payment.installments, installmentCents: s.installmentsOf(totals.totalCents, o.payment.installments)[0], surchargeBps: bps },
            receptor: { ...s.receptorDoc(c.cuit ?? ''), condIvaId: s.IVA_CONDITION_ID[c.ivaCondition] ?? 5 },
            arca: {
              status: o.pendingManual ? 'pendiente_manual' : 'autorizado',
              source: 'manual',
              env: arca.env,
              cae,
              caeExpiry: number ? new Date(when.getTime() + 10 * 86_400_000).toISOString().slice(0, 10) : null,
              cbteDate: number ? todayAR(when).replace(/-/g, '') : null,
              requestedAt: when,
              attempts: number ? 1 : 0,
              attemptNumber: null,
              observations: [],
            },
            issuedAt: when,
            authorizedAt: number ? when : null,
            ledgerEntryIds: entries,
            chargeId,
            issuer: { ...issuerSnapshot(settings, 'factura'), arcaCuit: arca.cuit || settings.business.cuit || '' },
            customer: partySnapshot(c),
            example: true,
          },
        ],
        { session },
      );
      if (remitos.length) {
        await conn.model('Remito').updateMany({ _id: op({ $in: remitos.map((r) => r._id) }) }, { $set: { invoiceId: _id, invoiceDecision: 'facturar' } }, { session });
        await conn.model('Order').updateMany({ _id: op({ $in: remitos.flatMap((r) => r.orderIds) }) }, { $set: { invoiceId: _id, invoiceDecision: 'facturar' } }, { session });
      }
    };
    await make({ key: 'C02', letter: 'A', remitoFilter: { 'payment.method': 'cuenta_corriente' }, payment: { method: 'cuenta_corriente', installments: 1 }, daysAgo: 2 });
    await make({ key: 'C01', letter: 'B', remitoFilter: { 'payment.method': 'transferencia' }, payment: { method: 'circulo', installments: 3 }, daysAgo: 4 });
    await make({ key: 'C03', letter: 'B', manualLines: [{ description: 'Kit de ortodoncia (pedido especial)', qty: 1, unitPriceCents: 18_000_000 }], payment: { method: 'circulo', installments: 6 }, daysAgo: 1 });
    await make({ key: 'C01', letter: 'B', remitoFilter: { 'payment.method': 'contado' }, payment: { method: 'cobrado', installments: 1 }, pendingManual: true, daysAgo: 0 });
  });
  return { created: true };
}

// ---------- Etapa 7: reposición y compras ----------

/**
 * Pedidos a distribuidores de ejemplo: uno pendiente a Descartables del Atlántico (guantes L y XL, bajo el mínimo)
 * y uno ya recibido de Pampa Insumos con su ingreso IN-0001 (que sumó stock con su movimiento). Idempotente.
 */
export async function seedPurchasing(conn: Connection, userId: Types.ObjectId | null = null) {
  if (await conn.model('PurchaseOrder').exists({ example: true })) return { created: false };
  const { nextNumber } = await import('../common/counters');
  const dist = async (key: string) => (await conn.model('Distributor').findOne({ example: true, name: EXAMPLE_DISTRIBUTORS.find((d) => d.key === key)!.name }).lean()) as unknown as { _id: Types.ObjectId };
  const products = await conn.model('Product').find({ example: true }).lean<{ _id: Types.ObjectId; sku: string; name: string; variants: { _id: Types.ObjectId; name: string }[] }[]>();
  const item = (sku: string, variant: string, qtyOrdered: number, qtyReceived = 0) => {
    const p = products.find((x) => x.sku === sku)!;
    const v = p.variants.find((x) => x.name === variant)!;
    return { productId: p._id, variantId: v._id, sku, name: p.name, variantName: v.name, qtyOrdered, qtyReceived };
  };
  const daysAgo = (n: number) => new Date(Date.now() - n * 86_400_000);
  await withTransaction(conn, async (session) => {
    const [d01, d02] = [await dist('D01'), await dist('D02')];
    const pending = `OC-${String(await nextNumber(conn, 'po', session)).padStart(4, '0')}`;
    await conn.model('PurchaseOrder').create([{ number: pending, distributorId: d02._id, status: 'pedido', items: [item('GUA-NIT-100', 'L', 20), item('GUA-NIT-100', 'XL', 20)], sentVia: 'whatsapp', userId, example: true }], { session });
    const done = `OC-${String(await nextNumber(conn, 'po', session)).padStart(4, '0')}`;
    const poId = new Types.ObjectId();
    const recId = new Types.ObjectId();
    const rec = `IN-${String(await nextNumber(conn, 'goods', session)).padStart(4, '0')}`;
    const items = [item('ION-VIT-15', 'A3', 4, 4), item('FRE-DIA-FG', '3118 llama', 20, 20)];
    for (const i of items) await applyStock(conn, session, { productId: i.productId, variantId: i.variantId, qty: i.qtyOrdered, reason: 'purchase_receipt', refType: 'goodsReceipt', refId: String(recId), note: `${rec} · Remito 0001-00045821`, userId: userId ? String(userId) : null });
    await conn.model('PurchaseOrder').create([{ _id: poId, number: done, distributorId: d01._id, status: 'recibido', items, sentVia: 'email', receiptIds: [recId], userId, example: true }], { session });
    await conn.model('GoodsReceipt').create(
      [
        {
          _id: recId,
          number: rec,
          distributorId: d01._id,
          docType: 'Remito',
          docNumber: '0001-00045821',
          docDate: new Date(Date.now() - 3 * 86_400_000).toISOString().slice(0, 10),
          purchaseOrderId: poId,
          fileId: null,
          extractedBy: 'manual',
          lines: items.map((i) => ({ supplierCode: i.sku === 'ION-VIT-15' ? 'PI-2210' : 'PI-0388', description: `${i.name} ${i.variantName}`, productId: i.productId, variantId: i.variantId, sku: i.sku, name: i.name, variantName: i.variantName, qty: i.qtyOrdered, unitCostCents: i.sku === 'ION-VIT-15' ? 3_120_000 : 160_000 })),
          userId,
          at: daysAgo(3),
          example: true,
        },
      ],
      { session },
    );
    for (const [code, i] of [['PI-2210', items[0]!], ['PI-0388', items[1]!]] as const) {
      await conn.model('SupplierCode').updateOne({ distributorId: d01._id, code }, { $set: { productId: i.productId, variantId: i.variantId } }, { upsert: true, session });
    }
    await conn.collection('purchaseOrders').updateOne({ _id: poId }, { $set: { createdAt: daysAgo(6) } }, { session });
  });
  return { created: true };
}

/**
 * WhatsApp de ejemplo (Etapa 8): un pedido tomado por el bot (el P- de Valeria Sosa), una consulta sin stock con su
 * aviso de reposición y un número desconocido derivado a una persona, sin leer. Instrucciones del agente, versión 1.
 */
export async function seedWhatsapp(conn: Connection) {
  const Convs = conn.collection('whatsappConversations');
  if (await Convs.findOne({ example: true })) return { created: false };
  const { formatARS } = await import('@ned/shared');
  const { DEFAULT_INSTRUCTIONS } = await import('../modules/whatsapp/agent.service');
  const Msgs = conn.collection('whatsappMessages');
  const customer = async (key: string) => (await conn.model('Customer').findOne({ example: true, name: EXAMPLE_CUSTOMERS.find((c) => c.key === key)!.name }).lean()) as unknown as { _id: Types.ObjectId; name: string; phone: string };
  const ago = (min: number) => new Date(Date.now() - min * 60_000);
  const conv = async (data: { phone: string; profileName: string; customerId: Types.ObjectId | null; status: string; unread: number; msgs: { dir: 'in' | 'out' | 'system'; body: string; min: number; kind?: string; tools?: string[] }[] }) => {
    const last = data.msgs.at(-1)!;
    const lastIn = [...data.msgs].reverse().find((m) => m.dir === 'in')!;
    const { insertedId } = await Convs.insertOne({
      phone: data.phone,
      profileName: data.profileName,
      customerId: data.customerId,
      status: data.status,
      assignedUserId: null,
      lastMessageAt: ago(last.min),
      lastCustomerMessageAt: ago(lastIn.min),
      lastPreview: data.msgs.filter((m) => m.dir !== 'system').at(-1)!.body.slice(0, 120),
      unread: data.unread,
      processingUntil: null,
      keepUntil: null,
      anonymizedAt: null,
      example: true,
      createdAt: ago(data.msgs[0]!.min),
      updatedAt: ago(last.min),
    });
    let n = 0;
    await Msgs.insertMany(
      data.msgs.map((m) => ({
        conversationId: insertedId,
        direction: m.dir,
        author: m.dir === 'in' ? 'cliente' : m.dir === 'out' ? 'bot' : 'sistema',
        kind: m.kind ?? 'text',
        body: m.body,
        media: null,
        providerMessageId: m.dir === 'system' ? null : `wamid.ejemplo.${String(insertedId)}.${++n}`,
        at: ago(m.min),
        userId: null,
        handled: true,
        status: m.dir === 'in' ? 'recibido' : m.dir === 'out' ? 'leido' : 'recibido',
        attempts: m.dir === 'out' ? 1 : 0,
        error: '',
        templateName: null,
        ref: null,
        agentRun: m.tools ? { provider: 'anthropic', model: 'claude-opus-5-5', inputTokens: 2_400, outputTokens: 180, toolCalls: m.tools.map((name) => ({ name, input: {}, output: '', ms: 120 })), ms: 4_200 } : null,
        mediaPurgedAt: null,
      })),
    );
    return insertedId;
  };
  const digits = (p: string) => p.replace(/\D/g, '');

  // 1. Pedido tomado por el bot: el pedido nuevo de Valeria Sosa que entró por WhatsApp.
  const c01 = await customer('C01');
  const order = (await conn.model('Order').findOne({ customerId: c01._id, source: 'whatsapp', status: 'nuevo' }).lean()) as unknown as { _id: Types.ObjectId; number: string; totals: { totalCents: number } } | null;
  const a = await conv({
    phone: digits(c01.phone),
    profileName: 'Valeria Sosa',
    customerId: c01._id,
    status: 'bot',
    unread: 0,
    msgs: [
      { dir: 'in', body: 'Hola! Necesito 3 resinas Z350 A2 y 2 cajas de guantes S, por transferencia. Si pueden, a la tarde.', min: 95 },
      { dir: 'out', body: `¡Hola Valeria! Cargué el pedido ${order?.number ?? ''} por ${order ? formatARS(order.totals.totalCents) : ''} con IVA, por transferencia, con la nota "Entregar a la tarde". Una persona del equipo lo confirma y te avisamos.`, min: 94, tools: ['buscar_productos', 'buscar_productos', 'crear_pedido'] },
      { dir: 'in', body: 'Genial, gracias!', min: 90 },
      { dir: 'out', body: '¡De nada! Cualquier cosa escribime por acá.', min: 90, tools: [] },
    ],
  });
  if (order) await conn.collection('orders').updateOne({ _id: order._id }, { $set: { whatsappConversationId: a } });

  // 2. Consulta sin stock: el bot ofrece avisar y anota el aviso de reposición.
  const c06 = await customer('C06');
  const b = await conv({
    phone: digits(c06.phone),
    profileName: 'Esteban Ruiz',
    customerId: c06._id,
    status: 'bot',
    unread: 0,
    msgs: [
      { dir: 'in', body: '¿Tienen guantes de nitrilo talle XL?', min: 300 },
      { dir: 'out', body: 'Los guantes de nitrilo sin polvo talle XL están sin stock en este momento. ¿Querés que te avise por acá cuando ingresen?', min: 299, tools: ['buscar_productos'] },
      { dir: 'in', body: 'Sí, avisame porfa', min: 280 },
      { dir: 'out', body: 'Listo, te avisamos por acá cuando ingresen los guantes de nitrilo XL.', min: 280, tools: ['avisar_cuando_ingrese'] },
    ],
  });
  const gloves = (await conn.model('Product').findOne({ example: true, sku: 'GUA-NIT-100' }).lean()) as unknown as { _id: Types.ObjectId; variants: { _id: Types.ObjectId; name: string }[] } | null;
  const xl = gloves?.variants.find((v) => v.name === 'XL');
  if (gloves && xl) await conn.collection('restockAlerts').insertOne({ customerId: c06._id, productId: gloves._id, variantId: xl._id, conversationId: b, status: 'pendiente', notifiedAt: null, createdAt: ago(280), example: true });

  // 3. Número sin cliente: derivado a una persona, sin leer.
  await conv({
    phone: '5492234567890',
    profileName: 'Laura (Consultorio Batán)',
    customerId: null,
    status: 'humano',
    unread: 2,
    msgs: [
      { dir: 'in', body: 'Hola, ¿hacen envíos a Batán? Quería abrir cuenta.', min: 25 },
      { dir: 'out', body: '¡Hola! Para abrir una cuenta te paso con una persona del equipo, en un rato te responde.', min: 24, tools: ['derivar_a_humano'] },
      { dir: 'system', body: 'Derivada a una persona: número sin cliente que quiere abrir cuenta', min: 24, kind: 'handoff' },
      { dir: 'in', body: 'Dale, gracias. Somos dos odontólogas.', min: 20 },
    ],
  });

  if (!(await conn.collection('agentInstructionVersions').findOne({ active: true }))) {
    await conn.collection('agentInstructionVersions').insertOne({ text: DEFAULT_INSTRUCTIONS, active: true, createdBy: null, createdAt: new Date() });
  }
  return { created: true };
}

/**
 * Casos que se prueban sin claves (Etapa 9): un comprobante de transferencia por confirmar (con su foto, en
 * WhatsApp), una conversación fuera de la ventana de 24 h (solo plantillas), una devolución con crédito en cuenta
 * corriente y avisos en Inicio.
 */
export async function seedFollowups(conn: Connection) {
  if (await conn.collection('returns').findOne({ example: true })) return { created: false };
  const { applyDiscount, invoiceTotals, lineNet } = await import('@ned/shared');
  const { nextNumber } = await import('../common/counters');
  const { applyStock } = await import('../modules/inventory/stock');
  const { postLedger } = await import('../modules/customers/ledger');
  const { mkdir, writeFile } = await import('node:fs/promises');
  const { join, resolve } = await import('node:path');
  const { randomUUID } = await import('node:crypto');
  const customer = async (key: string) => (await conn.model('Customer').findOne({ example: true, name: EXAMPLE_CUSTOMERS.find((c) => c.key === key)!.name }).lean()) as unknown as { _id: Types.ObjectId; name: string; phone: string };
  const ago = (min: number) => new Date(Date.now() - min * 60_000);
  const digits = (p: string) => p.replace(/\D/g, '');
  const Convs = conn.collection('whatsappConversations');
  const Msgs = conn.collection('whatsappMessages');

  // 1. Comprobante de transferencia de Lucía Ferreyra, por confirmar en Cobranzas.
  const c04 = await customer('C04');
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="360" height="460" viewBox="0 0 360 460"><rect width="360" height="460" fill="#fff"/><rect width="360" height="64" fill="#1f6f8b"/><text x="20" y="40" font-family="Arial" font-size="20" fill="#fff">Comprobante de transferencia</text><g font-family="Arial" font-size="15" fill="#222"><text x="20" y="110">Fecha: ${new Date().toLocaleDateString('es-AR')}</text><text x="20" y="145">De: Lucía Ferreyra</text><text x="20" y="180">Para: Nueva Era Dental</text><text x="20" y="215">Concepto: Pedido</text><text x="20" y="270" font-size="30" font-weight="bold">$ 58.200,00</text><text x="20" y="320" fill="#777">Operación 000193-EJEMPLO</text></g><text x="20" y="430" font-family="Arial" font-size="12" fill="#999">Imagen de ejemplo</text></svg>`;
  const fileId = randomUUID();
  const dir = resolve(process.env.UPLOADS_DIR ?? './uploads');
  await mkdir(dir, { recursive: true });
  await writeFile(join(dir, fileId), svg);
  await conn.collection('files').insertOne({ _id: fileId as never, kind: 'svg', size: Buffer.byteLength(svg), purpose: 'whatsapp', createdBy: null });
  const conv04 = (
    await Convs.insertOne({ phone: digits(c04.phone), profileName: 'Lucía Ferreyra', customerId: c04._id, status: 'bot', assignedUserId: null, lastMessageAt: ago(40), lastCustomerMessageAt: ago(42), lastPreview: 'Recibimos el comprobante. Lo revisa una persona del equipo y queda acreditado.', unread: 0, processingUntil: null, keepUntil: null, anonymizedAt: null, example: true, createdAt: ago(45), updatedAt: ago(40) })
  ).insertedId;
  const base = { conversationId: conv04, userId: null, handled: true, attempts: 1, error: '', templateName: null, ref: null, mediaPurgedAt: null };
  const photo = await Msgs.insertOne({ ...base, direction: 'in', author: 'cliente', kind: 'image', body: 'Te paso el comprobante de la transferencia 🙌', media: { kind: 'image', fileId, mime: 'image/svg+xml', filename: 'comprobante.svg', providerMediaId: null }, providerMessageId: 'wamid.ejemplo.c04.1', at: ago(42), status: 'recibido', agentRun: null, attempts: 0 });
  await Msgs.insertOne({ ...base, direction: 'out', author: 'bot', kind: 'text', body: 'Recibimos el comprobante. Lo revisa una persona del equipo y queda acreditado.', media: null, providerMessageId: 'wamid.ejemplo.c04.2', at: ago(40), status: 'leido', agentRun: { provider: 'anthropic', model: 'claude-opus-5-5', inputTokens: 1_900, outputTokens: 60, toolCalls: [{ name: 'registrar_comprobante_transferencia', input: {}, output: '', ms: 90 }], ms: 2_800 } });
  const order04 = (await conn.model('Order').findOne({ customerId: c04._id }).sort({ createdAt: -1 }).lean()) as unknown as { _id: Types.ObjectId } | null;
  await conn.collection('transferProofs').insertOne({ customerId: c04._id, orderId: order04?._id ?? null, conversationId: conv04, messageId: photo.insertedId, fileId, status: 'pendiente', paymentId: null, resolvedBy: null, resolvedAt: null, note: '', createdAt: ago(41), example: true });

  // 2. Conversación con la Clínica de hace 3 días: fuera de la ventana de 24 h, una persona solo puede mandar plantillas.
  const c02 = await customer('C02');
  const conv02 = (
    await Convs.insertOne({ phone: digits(c02.phone), profileName: 'Compras Clínica Atlántica', customerId: c02._id, status: 'bot', assignedUserId: null, lastMessageAt: ago(3 * 1440), lastCustomerMessageAt: ago(3 * 1440 + 2), lastPreview: 'Sí: el presupuesto vale 7 días. Cuando quieras te lo paso a pedido.', unread: 0, processingUntil: null, keepUntil: null, anonymizedAt: null, example: true, createdAt: ago(3 * 1440 + 5), updatedAt: ago(3 * 1440) })
  ).insertedId;
  await Msgs.insertMany([
    { ...base, conversationId: conv02, direction: 'in', author: 'cliente', kind: 'text', body: '¿El presupuesto que nos mandaron sigue vigente?', media: null, providerMessageId: 'wamid.ejemplo.c02.1', at: ago(3 * 1440 + 2), status: 'recibido', agentRun: null, attempts: 0 },
    { ...base, conversationId: conv02, direction: 'out', author: 'bot', kind: 'text', body: 'Sí: el presupuesto vale 7 días. Cuando quieras te lo paso a pedido.', media: null, providerMessageId: 'wamid.ejemplo.c02.2', at: ago(3 * 1440), status: 'leido', agentRun: { provider: 'anthropic', model: 'claude-opus-5-5', inputTokens: 1_500, outputTokens: 40, toolCalls: [{ name: 'consultar_pedido', input: {}, output: '', ms: 80 }], ms: 2_100 } },
  ]);

  // 3. Devolución de un renglón de un remito sin facturar de Consultorio Sonrisas: vuelve al stock y queda crédito.
  const c05 = await customer('C05');
  const remito = (await conn.model('Remito').findOne({ customerId: c05._id, invoiceId: null, voided: null }).sort({ number: 1 }).lean()) as unknown as {
    _id: Types.ObjectId;
    formatted: string;
    orderIds: Types.ObjectId[];
    discountPct: number;
    items: { productId: Types.ObjectId; variantId: Types.ObjectId; sku: string; name: string; variantName: string; unitPriceCents: number; discountPct: number; vatRate: number }[];
  } | null;
  let returnNumber: string | null = null;
  if (remito?.items[0]) {
    const l = remito.items[0];
    const netCents = applyDiscount(lineNet(l.unitPriceCents, 1, l.discountPct), remito.discountPct);
    const t = invoiceTotals([{ netCents, vatRate: l.vatRate, kind: 'item' }], 0);
    await conn.transaction(async (session) => {
      const _id = new Types.ObjectId();
      returnNumber = `D-${String(await nextNumber(conn, 'return', session)).padStart(4, '0')}`;
      await applyStock(conn, session, { productId: l.productId, variantId: l.variantId, qty: 1, reason: 'return', refType: 'return', refId: String(_id), note: returnNumber });
      const { entry } = await postLedger(conn, session, { customerId: c05._id, type: 'ajuste', creditCents: t.totalCents, refType: 'return', refId: _id, refNumber: returnNumber, description: `Crédito por devolución ${returnNumber} (R ${remito.formatted})` });
      await conn.collection('returns').insertOne(
        {
          _id,
          number: returnNumber,
          customerId: c05._id,
          orderId: remito.orderIds[0] ?? null,
          remitoId: remito._id,
          remitoNumber: remito.formatted,
          invoiceId: null,
          items: [{ productId: l.productId, variantId: l.variantId, sku: l.sku, name: l.name, variantName: l.variantName, qty: 1, unitPriceCents: l.unitPriceCents, discountPct: l.discountPct, vatRate: l.vatRate, netCents, restock: true }],
          reason: 'error_pedido',
          notes: 'Se llevó un tono que no era',
          settlement: 'credito_cc',
          totals: { netCents: t.netCents, vatCents: t.vatCents, totalCents: t.totalCents },
          creditNoteId: null,
          creditNoteStatus: null,
          ledgerEntryId: entry._id,
          paymentId: null,
          exchangeOrderId: null,
          status: 'confirmada',
          voided: null,
          userId: (await conn.model('User').findOne({ email: 'julian@ejemplo.test' }, { _id: 1 }).lean<{ _id: Types.ObjectId }>())?._id ?? new Types.ObjectId(),
          at: ago(120),
          example: true,
        },
        { session },
      );
    });
  }

  // 4. Avisos en Inicio (Configuración → Avisos, columna "en la app").
  const wa = (await conn.model('Order').findOne({ source: 'whatsapp', status: 'nuevo' }).lean()) as unknown as { number: string } | null;
  await conn.collection('notifications').insertMany([
    { event: 'order.whatsapp_new', title: `Pedido nuevo por WhatsApp: ${wa?.number ?? ''}`.trim(), text: 'Lo cargó el asistente de WhatsApp.', roles: ['admin', 'ventas'], link: '/pedidos', at: ago(90), dismissedBy: [], example: true },
    { event: 'payment.transfer_to_confirm', title: `Comprobante de transferencia de ${c04.name}`, text: 'Confirmalo en Cuenta corriente → Cobranzas.', roles: ['admin', 'ventas'], link: '/facturacion/cobranzas', at: ago(41), dismissedBy: [], example: true },
  ]);
  return { created: true, returnNumber };
}
