import { describe, expect, it } from 'vitest';
import { effectivePermissions, PERMISSIONS } from './permissions';

describe('permisos', () => {
  it('admin tiene todo', () => {
    expect(effectivePermissions('admin')).toEqual([...PERMISSIONS]);
  });

  it('suma extra y quita con "-"', () => {
    const p = effectivePermissions('ventas', ['credit.override', '-pos.sell', 'inventado.algo']);
    expect(p).toContain('credit.override');
    expect(p).not.toContain('pos.sell');
    expect(p).not.toContain('inventado.algo');
  });

  it('reparto solo entrega', () => {
    expect(effectivePermissions('reparto')).toEqual(['orders.deliver']);
  });
});
