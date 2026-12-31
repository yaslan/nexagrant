import { describe, expect, it, vi } from 'vitest';

import { addonEndsLabel, addonStatusOf, readAddonStatus } from './addon-status';
import type { TenantTx } from '@/lib/db';

/** NG-624, NG-681: the five statuses and their boundaries. Pure; no database. */
describe('addonStatusOf', () => {
  const earlier = new Date('2026-11-01T10:00:00Z');
  const later = new Date('2026-12-01T10:00:00Z');
  const now = new Date('2026-12-15T10:00:00Z');
  const soon = new Date('2027-01-10T10:00:00Z');
  const afterSoon = new Date('2027-02-10T10:00:00Z');

  const row = (endedAt: Date | null, cancelAt: Date | null = null, subscriptionStatus: string | null = 'ACTIVE') => ({
    endedAt,
    cancelAt,
    subscriptionStatus,
  });
  const statusOf = (rows: ReturnType<typeof row>[], purchasable = false) =>
    addonStatusOf({ purchasable, rows, now });

  // NG-697 (B-1/B-2): PAUSED and PAST_DUE are suspended; the sale switch never makes them purchasable.
  it.each(['PAUSED', 'PAST_DUE'])('%s: an open row is suspended, even with the sale open', (s) => {
    expect(statusOf([row(null, null, s)])).toEqual({ status: 'suspended', endsAt: null });
    expect(statusOf([row(null, null, s)], true)).toEqual({ status: 'suspended', endsAt: null });
    expect(statusOf([row(null, soon, s)]).status).toBe('suspended');
  });

  // NG-697: CANCELED is not a suspension. The open row grants nothing, and the sale switch decides,
  // so a new purchase is not blocked.
  it('CANCELED: an open row is not active and not suspended; a new purchase stays possible', () => {
    expect(statusOf([row(null, null, 'CANCELED')])).toEqual({ status: 'notForSale', endsAt: null });
    expect(statusOf([row(null, null, 'CANCELED')], true)).toEqual({ status: 'purchasable', endsAt: null });
    expect(statusOf([row(null, soon, 'CANCELED')]).status).not.toBe('ending');
  });

  it.each(['TRIALING', 'ACTIVE'])('%s: an open row is active', (s) => {
    expect(statusOf([row(null, null, s)])).toEqual({ status: 'active', endsAt: null });
  });

  it('notForSale: no rows and the sale switch closed', () => {
    expect(statusOf([])).toEqual({ status: 'notForSale', endsAt: null });
  });

  it('purchasable: no rows and the sale switch open; no end date', () => {
    expect(statusOf([], true)).toEqual({ status: 'purchasable', endsAt: null });
  });

  it('active: one live row (endedAt null), whatever the sale switch says', () => {
    expect(statusOf([row(null)])).toEqual({ status: 'active', endsAt: null });
    expect(statusOf([row(null)], true)).toEqual({ status: 'active', endsAt: null });
  });

  it('active wins over an older ended row (re-activated after a cancellation)', () => {
    expect(statusOf([row(earlier), row(null)])).toEqual({ status: 'active', endsAt: null });
  });

  it('cancelled: only ended rows; endsAt is the latest endedAt', () => {
    expect(statusOf([row(earlier), row(later)])).toEqual({ status: 'cancelled', endsAt: later });
  });

  it('cancelled wins over purchasable: a past buyer sees the cancellation', () => {
    expect(statusOf([row(earlier)], true)).toEqual({ status: 'cancelled', endsAt: earlier });
  });

  it('ending: a live row with cancelAt; endsAt is cancelAt', () => {
    expect(statusOf([row(null, soon)])).toEqual({ status: 'ending', endsAt: soon });
  });

  it('ending: a cancelAt already past does not end the row; only endedAt does', () => {
    expect(statusOf([row(null, later)])).toEqual({ status: 'ending', endsAt: later });
  });

  it('several live rows: ending only when all are scheduled, with the latest date', () => {
    expect(statusOf([row(null, soon), row(null)])).toEqual({ status: 'active', endsAt: null });
    expect(statusOf([row(null, afterSoon), row(null, soon)])).toEqual({ status: 'ending', endsAt: afterSoon });
  });

  it('an ended row keeps its cancelAt and is still cancelled, dated by endedAt', () => {
    expect(statusOf([row(earlier, later)])).toEqual({ status: 'cancelled', endsAt: earlier });
    expect(statusOf([row(earlier, soon), row(null)])).toEqual({ status: 'active', endsAt: null });
  });

  it('endedAt boundary: future is live, equal to now is cancelled', () => {
    expect(statusOf([row(new Date(now.getTime() + 1))])).toEqual({ status: 'active', endsAt: null });
    expect(statusOf([row(now)])).toEqual({ status: 'cancelled', endsAt: now });
    expect(statusOf([row(new Date(now.getTime() - 1))]).status).toBe('cancelled');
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
      select: { endedAt: true, cancelAt: true, subscription: { select: { status: true } } },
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

/**
 * NG-624 (fix F6): the end date is shown in Brussels time, not UTC and not the viewer's zone.
 * The instants are chosen so that the UTC date and the Brussels date differ.
 */
describe('addonEndsLabel (Europe/Brussels)', () => {
  it('winter (CET): 23:30 UTC on 31 Dec is already 1 Jan in Brussels', () => {
    const endsAt = new Date('2026-12-31T23:30:00Z');
    expect(addonEndsLabel(endsAt, 'tr')).toBe('1 Ocak 2027');
    expect(addonEndsLabel(endsAt, 'en')).toBe('1 January 2027');
  });

  it('summer (CEST): 22:30 UTC on 31 Jul is already 1 Aug in Brussels', () => {
    const endsAt = new Date('2026-07-31T22:30:00Z');
    expect(addonEndsLabel(endsAt, 'tr')).toBe('1 Ağustos 2026');
    expect(addonEndsLabel(endsAt, 'en')).toBe('1 August 2026');
  });

  it('a midday instant keeps its day in both locales', () => {
    const endsAt = new Date('2026-12-15T10:00:00Z');
    expect(addonEndsLabel(endsAt, 'tr')).toBe('15 Aralık 2026');
    expect(addonEndsLabel(endsAt, 'en')).toBe('15 December 2026');
  });

  it('shows only the day, month and year (no clock time in the label)', () => {
    const endsAt = new Date('2026-12-15T23:59:00Z');
    expect(addonEndsLabel(endsAt, 'en')).not.toMatch(/\d{1,2}:\d{2}/);
  });
});
