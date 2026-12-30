import { describe, expect, it } from 'vitest';
import type Stripe from 'stripe';
import { scheduledCancelAt } from './subscription-sync';

const sub = (over: Record<string, unknown>, itemEnds: (number | undefined)[] = []) =>
  ({
    id: 'sub_1',
    cancel_at: null,
    cancel_at_period_end: false,
    items: { data: itemEnds.map((current_period_end) => ({ current_period_end })) },
    ...over,
  }) as unknown as Stripe.Subscription;

/** NG-681: which Stripe field the scheduled end comes from. Seconds in, Date out. */
describe('scheduledCancelAt', () => {
  it('nothing scheduled: null, whatever the period end is', () => {
    expect(scheduledCancelAt(sub({}, [2_000]))).toBeNull();
  });

  it('cancel_at is the date, with or without the period-end flag', () => {
    expect(scheduledCancelAt(sub({ cancel_at: 1_000 }, [2_000]))).toEqual(new Date(1_000_000));
    expect(scheduledCancelAt(sub({ cancel_at: 1_000, cancel_at_period_end: true }, [2_000]))).toEqual(new Date(1_000_000));
  });

  it('only the flag: the latest period end of the items', () => {
    expect(scheduledCancelAt(sub({ cancel_at_period_end: true }, [2_000, 3_000, 2_500]))).toEqual(new Date(3_000_000));
  });

  it('only the flag, older API version: the period end on the subscription', () => {
    expect(scheduledCancelAt(sub({ cancel_at_period_end: true, current_period_end: 4_000 }, [undefined]))).toEqual(new Date(4_000_000));
  });

  it('only the flag and no period end anywhere: null, not an invented date', () => {
    expect(scheduledCancelAt(sub({ cancel_at_period_end: true }))).toBeNull();
  });
});
