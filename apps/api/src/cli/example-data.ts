// Datos de ejemplo de inventario (sección 14), tomados de la demo. Todo marcado `example: true`.
// Lo usan `pnpm api seed` (solo desarrollo) y el servidor de E2E.
import { ean13 } from '@ned/shared';
import { Types, type Connection } from 'mongoose';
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
