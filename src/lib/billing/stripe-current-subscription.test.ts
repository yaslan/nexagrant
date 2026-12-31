import { describe, expect, it } from 'vitest';
import type Stripe from 'stripe';
import { rowMoved, takesOver } from './stripe-current-subscription';

const sub = (id: string, status: Stripe.Subscription.Status, created: number) => ({ id, status, created });

describe('takesOver', () => {
  const runningOwner = sub('owner', 'active', 100);

  it.each([
    ['active', 200, true],
    ['trialing', 200, true],
    ['active', 50, false],
    ['active', 100, false],
    ['incomplete', 200, false],
    ['past_due', 200, false],
    ['canceled', 200, false],
  ] as const)('over a running owner: %s created at %i -> %s', (status, created, expected) => {
    expect(takesOver(sub('incoming', status, created), runningOwner)).toBe(expected);
  });

  it.each(['past_due', 'unpaid', 'paused'] as const)('an owner that is %s still holds the row', (status) => {
    expect(takesOver(sub('incoming', 'active', 50), sub('owner', status, 100))).toBe(false);
  });

  it.each(['canceled', 'incomplete_expired', 'incomplete'] as const)(
    'an owner that is %s gives way to an older one that still runs',
    (status) => {
      expect(takesOver(sub('incoming', 'past_due', 50), sub('owner', status, 100))).toBe(true);
    }
  );

  it('without an owner any subscription that has not ended takes the row', () => {
    expect(takesOver(sub('incoming', 'incomplete', 50), null)).toBe(true);
    expect(takesOver(sub('incoming', 'incomplete_expired', 50), null)).toBe(false);
  });
});

describe('rowMoved', () => {
  const row = { planId: 'p', status: 'ACTIVE', provider: 'stripe', providerSubId: 's' };

  it('sees a change in each compared column, and a row that appeared', () => {
    expect(rowMoved(row, { ...row })).toBe(false);
    expect(rowMoved(null, null)).toBe(false);
    expect(rowMoved(null, row)).toBe(true);
    for (const key of ['planId', 'status', 'provider', 'providerSubId'] as const) {
      expect(rowMoved(row, { ...row, [key]: 'other' })).toBe(true);
    }
  });
});
