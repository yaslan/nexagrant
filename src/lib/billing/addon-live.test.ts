import { afterEach, describe, expect, it, vi } from 'vitest';
import type { TenantTx } from '@/lib/db';
import { getEntitlements } from '@/lib/billing';
import { isAddonLive } from './addon-live';
import { addonStatusOf } from './addon-status';

const NOW = new Date('2026-12-15T10:00:00Z');
const PAST = new Date(NOW.getTime() - 1);
const FUTURE = new Date(NOW.getTime() + 1);

afterEach(() => vi.useRealTimers());

/** The condition `getEntitlements` carried before NG-681, kept to show access did not move. */
const before = (endedAt: Date | null) => !endedAt || endedAt > NOW;

describe('one rule for a live add-on (NG-681)', () => {
  const cases = [null, PAST, NOW, FUTURE].flatMap((endedAt) =>
    [null, PAST, NOW, FUTURE].map((cancelAt) => ({ endedAt, cancelAt }))
  );

  it.each(cases)('endedAt $endedAt, cancelAt $cancelAt: helper, access and status agree', async (row) => {
    vi.useFakeTimers({ now: NOW });
    const tx = {
      tenant: {
        findUnique: async () => ({
          subscription: { planId: 'pro', status: 'ACTIVE', planVersion: null, addOns: [{ sku: 'addon_m18', quantity: 1, ...row }] },
          moduleStates: [],
        }),
      },
      addOnCatalog: { findMany: async () => [{ sku: 'addon_m18', grantsModule: 'M18' }] },
    } as unknown as TenantTx;

    const expected = before(row.endedAt);
    expect(isAddonLive(row, NOW)).toBe(expected);
    expect((await getEntitlements('t', tx)).allowedModules.includes('M18')).toBe(expected);
    const { status } = addonStatusOf({ purchasable: false, rows: [{ ...row, subscriptionStatus: 'ACTIVE' }], now: NOW });
    expect(['active', 'ending'].includes(status)).toBe(expected);
  });
});
