import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type Stripe from 'stripe';
import type { PrismaClient } from '@prisma/client';
import { createDbClient, type TenantTx } from '@/lib/db';
import { envValue } from './helpers/dotenv';
import { assertRlsSubjectRole, requireRlsTestUrl, skipOrFailInCi } from './helpers/live-db-role';
import { requireId } from './helpers/teardown-guard';

/**
 * NG-681 — a scheduled cancellation is recorded on the add-on, against the real database.
 *
 * `AddOn.cancelAt` is information; `AddOn.endedAt` is what closes access. Every step here checks
 * both the column and what `getEntitlements` answers, so a date that closed the module early, or
 * an ended row that left it open, fails.
 *
 * The code under test runs over the RLS-subject role; fixtures and read-back use the owner.
 */

const SUITE = 'ng-681-addon-cancel-at.live';
const ADMIN_URL = envValue('DATABASE_URL');
const RUN = `ng681-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`;

const state = vi.hoisted(() => ({ rls: undefined as PrismaClient | undefined }));

/** Two events of one second are settled by asking Stripe (NG-699); this is its answer. */
const stripe = vi.hoisted(() => ({ holds: null as unknown }));
vi.mock('stripe', () => ({
  default: class {
    subscriptions = { retrieve: async () => stripe.holds };
  },
}));

vi.mock('@/lib/db', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/db')>();
  return {
    ...actual,
    withTenant: (tenantId: string, cb: Parameters<typeof actual.withTenant>[1]) =>
      actual.withTenantOn(state.rls!, tenantId, cb),
  };
});

const { withTenant } = await import('@/lib/db');
const { getEntitlements } = await import('@/lib/billing');
const { readAddonStatus } = await import('@/lib/billing/addon-status');
const { lockPilotRow } = await import('@/lib/billing/pilot');
const { handleSubscriptionCancellation, syncStripeSubscription } = await import(
  '@/lib/billing/subscription-sync'
);

const rlsUrl = requireRlsTestUrl(envValue('DATABASE_URL_RLS_TEST'), SUITE);
const admin: PrismaClient | undefined = ADMIN_URL ? createDbClient(ADMIN_URL) : undefined;
const rls: PrismaClient | undefined = rlsUrl ? createDbClient(rlsUrl) : undefined;
state.rls = rls;

const reachable =
  admin !== undefined &&
  rls !== undefined &&
  (await Promise.all([admin.$queryRaw`SELECT 1`, rls.$queryRaw`SELECT 1`])
    .then(() => true)
    .catch(() => false));
if (!reachable) skipOrFailInCi(SUITE, 'Postgres or the RLS-subject role is unreachable');
else await assertRlsSubjectRole(rls!, SUITE);

const PLAN_ID = `plan-${RUN}`;
const PLAN_PRICE = `price-plan-${RUN}`;
// Own catalogue row: `addon_m18` has no Stripe price (sale closed) and must keep none.
const SKU = `addon-${RUN}`;
const ADDON_PRICE = `price-addon-${RUN}`;
const A = `${RUN}-a`;
const B = `${RUN}-b`;

/** Whole seconds, as Stripe sends them. */
const DAY = 86_400;
const NOW_S = Math.floor(Date.now() / 1000);
const PERIOD_END_S = NOW_S + 20 * DAY;
const at = (seconds: number) => new Date(seconds * 1000);

/** The current API shape: the period end is on the items, `cancel_at` on the subscription. */
function subscription(tenantId: string, over: Record<string, unknown> = {}, withAddon = true): Stripe.Subscription {
  const items = [
    { id: `si-${tenantId}`, quantity: 1, current_period_end: PERIOD_END_S, price: { id: PLAN_PRICE, unit_amount: 4900, currency: 'usd' } },
    { id: `si-addon-${tenantId}`, quantity: 1, current_period_end: PERIOD_END_S, price: { id: ADDON_PRICE, unit_amount: 900, currency: 'usd' } },
  ];
  return {
    id: `sub-${tenantId}`,
    customer: `cus-${tenantId}`,
    status: 'active',
    metadata: { tenantId },
    billing_cycle_anchor: 0,
    cancel_at: null,
    cancel_at_period_end: false,
    items: { data: withAddon ? items : items.slice(0, 1) },
    ...over,
  } as unknown as Stripe.Subscription;
}

const SCHEDULED = { cancel_at: PERIOD_END_S, cancel_at_period_end: true };

let seq = 0;
const eventId = () => `evt-${RUN}-${(seq += 1)}`;

const rows = (tenantId: string) =>
  admin!.addOn.findMany({ where: { tenantId, sku: SKU }, orderBy: { startedAt: 'asc' } });

async function moduleOpen(tenantId: string): Promise<boolean> {
  const e = await withTenant(tenantId, (tx) => getEntitlements(tenantId, tx));
  return e.allowedModules.includes('M18');
}

async function wipeRows(): Promise<void> {
  for (const id of [A, B]) {
    const tenantId = requireId(id, 'tenantId');
    await admin!.auditEvent.deleteMany({ where: { tenantId } });
    await admin!.creditLedger.deleteMany({ where: { tenantId } });
    await admin!.addOn.deleteMany({ where: { tenantId } });
    await admin!.moduleState.deleteMany({ where: { tenantId } });
    await admin!.stripeEventLog.deleteMany({ where: { tenantId } });
    await admin!.subscription.deleteMany({ where: { tenantId } });
  }
}

describe.skipIf(!reachable)('scheduled cancellation on the add-on (live)', () => {
  beforeAll(async () => {
    await admin!.plan.create({
      data: {
        id: PLAN_ID,
        name: PLAN_ID,
        monthlyCents: 4900,
        yearlyCents: 49000,
        currency: 'USD',
        seats: 3,
        workspaces: 1,
        aiCreditsMonthly: 10,
        modules: ['M1'],
        stripePriceMonthly: PLAN_PRICE,
        visibility: 'private',
      },
    });
    await admin!.addOnCatalog.create({
      data: { sku: SKU, name: SKU, currency: 'USD', grantsModule: 'M18', stripePriceId: ADDON_PRICE },
    });
    await admin!.tenant.createMany({
      data: [A, B].map((id) => ({ id, name: id, slug: id, country: 'TR' })),
    });
  });

  beforeEach(wipeRows);

  afterAll(async () => {
    await wipeRows();
    await admin!.tenant.deleteMany({ where: { id: { in: [requireId(A, 'id'), requireId(B, 'id')] } } });
    await admin!.addOnCatalog.deleteMany({ where: { sku: SKU } });
    await admin!.plan.deleteMany({ where: { id: PLAN_ID } });
    await Promise.all([admin?.$disconnect(), rls?.$disconnect()]);
  });

  /** `getEntitlements` reads the compiled catalogue, which has no probe plan. */
  async function openCheck(tenantId: string): Promise<boolean> {
    await admin!.subscription.update({ where: { tenantId }, data: { planId: 'pro' } });
    try {
      return await moduleOpen(tenantId);
    } finally {
      await admin!.subscription.update({ where: { tenantId }, data: { planId: PLAN_ID } });
    }
  }

  it('scheduled: the date is written, endedAt stays empty and the module stays open', async () => {
    await syncStripeSubscription(subscription(A), eventId(), at(NOW_S));
    expect(await rows(A)).toMatchObject([{ cancelAt: null, endedAt: null }]);

    await syncStripeSubscription(subscription(A, SCHEDULED), eventId(), at(NOW_S + 10));

    expect(await rows(A)).toMatchObject([{ cancelAt: at(PERIOD_END_S), endedAt: null }]);
    expect(await openCheck(A)).toBe(true);
  });

  it('taken back: the date is cleared and the module stays open', async () => {
    await syncStripeSubscription(subscription(A, SCHEDULED), eventId(), at(NOW_S));
    expect(await rows(A)).toMatchObject([{ cancelAt: at(PERIOD_END_S) }]);

    await syncStripeSubscription(subscription(A), eventId(), at(NOW_S + 10));

    expect(await rows(A)).toMatchObject([{ cancelAt: null, endedAt: null }]);
    expect(await openCheck(A)).toBe(true);
  });

  it('ended: endedAt is written now, not the scheduled date, and the module closes', async () => {
    await syncStripeSubscription(subscription(A, SCHEDULED), eventId(), at(NOW_S));
    expect(await openCheck(A)).toBe(true);

    await handleSubscriptionCancellation(subscription(A, { ...SCHEDULED, status: 'canceled' }), eventId(), at(NOW_S + 10));

    const [row] = await rows(A);
    expect(row!.endedAt).not.toBeNull();
    expect(Math.abs(row!.endedAt!.getTime() - Date.now())).toBeLessThan(60_000);
    expect(row!.cancelAt).toEqual(at(PERIOD_END_S));
    expect(await openCheck(A)).toBe(false);
  });

  it('a cancel_at without cancel_at_period_end is recorded too', async () => {
    const custom = NOW_S + 50 * DAY;
    await syncStripeSubscription(subscription(A, { cancel_at: custom }), eventId(), at(NOW_S));
    expect(await rows(A)).toMatchObject([{ cancelAt: at(custom), endedAt: null }]);
  });

  it('redelivered: the same event twice leaves the same row', async () => {
    const id = eventId();
    await syncStripeSubscription(subscription(A, SCHEDULED), id, at(NOW_S));
    const first = await rows(A);
    const again = await syncStripeSubscription(subscription(A, SCHEDULED), id, at(NOW_S));
    expect(again.status).toBe('skipped');
    expect(await rows(A)).toEqual(first);
  });

  it('out of order: an older "scheduled" does not undo a newer "taken back"', async () => {
    await syncStripeSubscription(subscription(A), eventId(), at(NOW_S));
    await syncStripeSubscription(subscription(A), eventId(), at(NOW_S + 20)); // taken back, arrives first
    await syncStripeSubscription(subscription(A, SCHEDULED), eventId(), at(NOW_S + 10)); // late

    expect(await rows(A)).toMatchObject([{ cancelAt: null, endedAt: null }]);
  });

  it('out of order: an older "not scheduled" does not clear a newer date', async () => {
    await syncStripeSubscription(subscription(A, SCHEDULED), eventId(), at(NOW_S + 20));
    await syncStripeSubscription(subscription(A), eventId(), at(NOW_S + 10)); // late

    expect(await rows(A)).toMatchObject([{ cancelAt: at(PERIOD_END_S), endedAt: null }]);
  });

  it('out of order: a late event after the end does not touch the ended row', async () => {
    await syncStripeSubscription(subscription(A, SCHEDULED), eventId(), at(NOW_S));
    await handleSubscriptionCancellation(subscription(A, { status: 'canceled' }), eventId(), at(NOW_S + 20));
    const [ended] = await rows(A);

    await syncStripeSubscription(subscription(A), eventId(), at(NOW_S + 10));

    expect(await rows(A)).toEqual([ended]);
  });

  it('an ended row keeps its date when the add-on comes back without a cancellation', async () => {
    await syncStripeSubscription(subscription(A, SCHEDULED), eventId(), at(NOW_S));
    await syncStripeSubscription(subscription(A, SCHEDULED, false), eventId(), at(NOW_S + 10));
    const [ended] = await rows(A);
    expect(ended).toMatchObject({ cancelAt: at(PERIOD_END_S), endedAt: expect.any(Date) });

    await syncStripeSubscription(subscription(A), eventId(), at(NOW_S + 20));

    const after = await rows(A);
    expect(after).toHaveLength(2);
    expect(after.find((row) => row.id === ended!.id)).toEqual(ended);
    expect(after.find((row) => row.id !== ended!.id)).toMatchObject({ cancelAt: null, endedAt: null });
  });

  it('both handlers record the event time that later events are ordered against', async () => {
    const [synced, cancelled] = [eventId(), eventId()];
    await syncStripeSubscription(subscription(A), synced, at(NOW_S));
    await handleSubscriptionCancellation(subscription(A, { status: 'canceled' }), cancelled, at(NOW_S + 10));
    const log = await admin!.stripeEventLog.findMany({ where: { tenantId: A }, orderBy: { eventCreatedAt: 'asc' } });
    expect(log).toMatchObject([
      { stripeEventId: synced, handler: 'subscription.sync', eventCreatedAt: at(NOW_S) },
      { stripeEventId: cancelled, handler: 'subscription.cancel', eventCreatedAt: at(NOW_S + 10) },
    ]);
  });

  it('two events of the same second: what Stripe has now is written', async () => {
    stripe.holds = subscription(A, SCHEDULED);
    await syncStripeSubscription(subscription(A), eventId(), at(NOW_S));
    await syncStripeSubscription(subscription(A, SCHEDULED), eventId(), at(NOW_S));
    expect(await rows(A)).toMatchObject([{ cancelAt: at(PERIOD_END_S) }]);
    await syncStripeSubscription(subscription(A), eventId(), at(NOW_S)); // the older picture, last
    expect(await rows(A)).toMatchObject([{ cancelAt: at(PERIOD_END_S) }]);
  });

  it('an add-on item removed on its own ends as before; the plan stays', async () => {
    await syncStripeSubscription(subscription(A, SCHEDULED), eventId(), at(NOW_S));
    await syncStripeSubscription(subscription(A, SCHEDULED, false), eventId(), at(NOW_S + 10));
    const [row] = await rows(A);
    expect(row!.endedAt).not.toBeNull();
    expect(await openCheck(A)).toBe(false);
  });

  it('a second tenant is not touched by any step', async () => {
    await syncStripeSubscription(subscription(B), eventId(), at(NOW_S));
    const before = await rows(B);
    expect(before).toMatchObject([{ cancelAt: null, endedAt: null }]);

    await syncStripeSubscription(subscription(A, SCHEDULED), eventId(), at(NOW_S + 10));
    expect(await rows(B)).toEqual(before);
    await syncStripeSubscription(subscription(A), eventId(), at(NOW_S + 20));
    await handleSubscriptionCancellation(subscription(A, { status: 'canceled' }), eventId(), at(NOW_S + 30));

    expect(await rows(B)).toEqual(before);
    expect(await openCheck(B)).toBe(true);

    // The order marker is per tenant: A's newer events do not make B's event look late.
    await syncStripeSubscription(subscription(B, SCHEDULED), eventId(), at(NOW_S + 5));
    expect(await rows(B)).toMatchObject([{ cancelAt: at(PERIOD_END_S) }]);
  });

  it('getEntitlements: cancelAt never closes access; only a past endedAt does', async () => {
    await syncStripeSubscription(subscription(A), eventId(), at(NOW_S));
    const set = (data: { cancelAt: Date | null; endedAt: Date | null }) =>
      admin!.addOn.updateMany({ where: { tenantId: A, sku: SKU }, data });
    const past = at(NOW_S - DAY);
    const future = at(NOW_S + DAY);

    await set({ cancelAt: past, endedAt: null });
    expect(await openCheck(A)).toBe(true);
    await set({ cancelAt: null, endedAt: future });
    expect(await openCheck(A)).toBe(true);
    await set({ cancelAt: future, endedAt: past });
    expect(await openCheck(A)).toBe(false);
  });

  it('readAddonStatus reads cancelAt from the database: M18 row "ending" with its date', async () => {
    await syncStripeSubscription(subscription(A), eventId(), at(NOW_S));
    await admin!.addOn.create({ data: { tenantId: A, sku: 'addon_m18', cancelAt: at(PERIOD_END_S) } });
    expect(await withTenant(A, (tx) => readAddonStatus(tx, A, 'M18'))).toEqual({
      status: 'ending',
      endsAt: at(PERIOD_END_S),
    });
  });

  it('a changed date replaces the one already on the row', async () => {
    const custom = NOW_S + 50 * DAY;
    await syncStripeSubscription(subscription(A, SCHEDULED), eventId(), at(NOW_S));
    await syncStripeSubscription(subscription(A, { cancel_at: custom }), eventId(), at(NOW_S + 10));

    expect(await rows(A)).toMatchObject([{ cancelAt: at(custom), endedAt: null }]);
  });

  it('a late "scheduled" after the end opens no new row and writes no date (NG-691)', async () => {
    await syncStripeSubscription(subscription(A), eventId(), at(NOW_S));
    await handleSubscriptionCancellation(subscription(A, { status: 'canceled' }), eventId(), at(NOW_S + 20));
    await syncStripeSubscription(subscription(A, SCHEDULED), eventId(), at(NOW_S + 10)); // late

    expect(await rows(A)).toMatchObject([{ cancelAt: null, endedAt: expect.any(Date) }]);
  });

  it('a call without an event time still writes its date', async () => {
    await syncStripeSubscription(subscription(A), eventId(), at(NOW_S + 20)); // taken back, newer
    await syncStripeSubscription(subscription(A, SCHEDULED), eventId()); // no time: nothing to order by

    expect(await rows(A)).toMatchObject([{ cancelAt: at(PERIOD_END_S), endedAt: null }]);
  });

  it('the tenant lock keeps the order: a late event that waited for the lock cannot write its date', async () => {
    await syncStripeSubscription(subscription(A), eventId(), at(NOW_S));

    // Hold the lock the handlers take, from outside them.
    let locked!: () => void;
    const lockTaken = new Promise<void>((resolve) => (locked = resolve));
    let release!: () => void;
    const released = new Promise<void>((resolve) => (release = resolve));
    const holder = admin!.$transaction(
      async (tx) => {
        await lockPilotRow(tx as unknown as TenantTx, A);
        locked();
        await released;
      },
      { timeout: 60_000, maxWait: 10_000 }
    );
    await lockTaken;

    // Waits until the database reports that many sessions blocked on an advisory lock.
    const blockedOnLock = async (count: number) => {
      const deadline = Date.now() + 15_000;
      for (;;) {
        const [row] = await admin!.$queryRaw<{ n: number }[]>`
          SELECT count(*)::int AS n FROM pg_stat_activity
          WHERE datname = current_database() AND wait_event_type = 'Lock' AND wait_event = 'advisory'`;
        const n = row?.n ?? 0;
        if (n >= count) return;
        if (Date.now() > deadline) throw new Error(`${n} of ${count} sessions waiting on the lock`);
        await new Promise((resolve) => setTimeout(resolve, 20));
      }
    };

    // The newer "taken back" queues first, so it takes the lock first; then the late "scheduled".
    const newer = syncStripeSubscription(subscription(A), eventId(), at(NOW_S + 20));
    await blockedOnLock(1);
    const late = syncStripeSubscription(subscription(A, SCHEDULED), eventId(), at(NOW_S + 10));
    await blockedOnLock(2);

    release();
    await holder;
    await Promise.all([newer, late]);

    expect(await rows(A)).toMatchObject([{ cancelAt: null, endedAt: null }]);
  });
});
