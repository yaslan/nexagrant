import { describe, expect, it, vi } from 'vitest';

import { addonStatusOf, readAddonStatus } from './addon-status';
import type { TenantTx } from '@/lib/db';

/** NG-624: the four statuses and their boundaries. Pure; no database. */
describe('addonStatusOf', () => {
  const earlier = new Date('2026-11-01T10:00:00Z');
  const later = new Date('2026-12-01T10:00:00Z');

  it('notForSale: no rows and the sale switch closed', () => {
    expect(addonStatusOf({ purchasable: false, rows: [] })).toEqual({
      status: 'notForSale',
      endsAt: null,
    });
  });

  it('purchasable: no rows and the sale switch open; no end date', () => {
    expect(addonStatusOf({ purchasable: true, rows: [] })).toEqual({
      status: 'purchasable',
      endsAt: null,
    });
  });

  it('active: one live row (endedAt null), whatever the sale switch says', () => {
    expect(addonStatusOf({ purchasable: false, rows: [{ endedAt: null }] })).toEqual({
      status: 'active',
      endsAt: null,
    });
    expect(addonStatusOf({ purchasable: true, rows: [{ endedAt: null }] })).toEqual({
      status: 'active',
      endsAt: null,
    });
  });

  it('active wins over an older ended row (re-activated after a cancellation)', () => {
    expect(
      addonStatusOf({ purchasable: false, rows: [{ endedAt: earlier }, { endedAt: null }] })
    ).toEqual({ status: 'active', endsAt: null });
  });

  it('cancelled: only ended rows; endsAt is the latest endedAt', () => {
    expect(
      addonStatusOf({ purchasable: false, rows: [{ endedAt: earlier }, { endedAt: later }] })
    ).toEqual({ status: 'cancelled', endsAt: later });
  });

  it('cancelled wins over purchasable: a past buyer sees the cancellation', () => {
    expect(addonStatusOf({ purchasable: true, rows: [{ endedAt: earlier }] })).toEqual({
      status: 'cancelled',
      endsAt: earlier,
    });
  });

  it('boundary: endedAt equal to an earlier one is not "later" (keeps the same instant)', () => {
    const same = new Date(later.getTime());
    expect(
      addonStatusOf({ purchasable: false, rows: [{ endedAt: later }, { endedAt: same }] })
    ).toEqual({ status: 'cancelled', endsAt: later });
  });
});

/** Tenant scoping of the read: the query carries the tenant id it was given. */
describe('readAddonStatus', () => {
  it('filters AddOn rows by the given tenant and reads closed sale for M18', async () => {
    const findMany = vi.fn().mockResolvedValue([]);
    const findUnique = vi.fn().mockResolvedValue({ stripePriceId: null });
    const tx = { addOn: { findMany }, addOnCatalog: { findUnique } } as unknown as TenantTx;

    const result = await readAddonStatus(tx, 'tenant-a', 'M18');

    expect(findMany).toHaveBeenCalledWith({
      where: { tenantId: 'tenant-a', sku: 'addon_m18' },
      select: { endedAt: true },
    });
    expect(result).toEqual({ status: 'notForSale', endsAt: null });
  });

  it('a module without an add-on SKU is notForSale and reads nothing', async () => {
    const findMany = vi.fn();
    const tx = { addOn: { findMany }, addOnCatalog: { findUnique: vi.fn() } } as unknown as TenantTx;

    expect(await readAddonStatus(tx, 'tenant-a', 'M2')).toEqual({ status: 'notForSale', endsAt: null });
    expect(findMany).not.toHaveBeenCalled();
  });
});
