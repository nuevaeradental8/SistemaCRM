import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createTestApp, type TestApp } from './helpers';

let t: TestApp;
beforeAll(async () => {
  t = await createTestApp();
});
afterAll(async () => {
  await t?.close();
});

describe('datos de ejemplo de WhatsApp', () => {
  it('carga 3 conversaciones, vincula el pedido del bot y anota el aviso de reposición; es idempotente', async () => {
    const ex = await import('../src/cli/example-data');
    await ex.seedInventory(t.conn);
    await ex.seedCustomers(t.conn);
    await ex.seedOrders(t.conn);
    expect((await ex.seedWhatsapp(t.conn)).created).toBe(true);
    expect((await ex.seedWhatsapp(t.conn)).created).toBe(false);
    const convs = await t.conn.collection('whatsappConversations').find({ example: true }).toArray();
    expect(convs).toHaveLength(3);
    expect(convs.filter((c) => c.status === 'humano' && c.unread > 0)).toHaveLength(1);
    const linked = await t.conn.collection('orders').findOne({ whatsappConversationId: { $ne: null } });
    expect(linked?.source).toBe('whatsapp');
    expect(await t.conn.collection('restockAlerts').countDocuments({ status: 'pendiente' })).toBe(1);
    expect(await t.conn.collection('agentInstructionVersions').countDocuments({ active: true })).toBe(1);
    // Casos para probar sin claves; el stock sigue cuadrando con los movimientos.
    await t.conn.model('User').insertMany(['julian', 'sofia'].map((n) => ({ name: n, email: `${n}@ejemplo.test`, role: 'ventas', example: true })));
    await ex.seedSales(t.conn);
    const fu = await ex.seedFollowups(t.conn);
    expect(fu).toMatchObject({ created: true, returnNumber: 'D-0001' });
    expect((await ex.seedFollowups(t.conn)).created).toBe(false);
    expect(await t.conn.collection('transferProofs').countDocuments({ status: 'pendiente' })).toBe(1);
    const movs = await t.conn.collection('stockMovements').aggregate([{ $group: { _id: '$variantId', sum: { $sum: '$qty' } } }]).toArray();
    const sums = new Map(movs.map((m) => [String(m._id), m.sum]));
    for (const p of await t.conn.collection('products').find({ example: true }).toArray()) for (const v of p.variants) expect(v.stock, `${p.sku} ${v.name}`).toBe(sums.get(String(v._id)) ?? 0);
  });
});
