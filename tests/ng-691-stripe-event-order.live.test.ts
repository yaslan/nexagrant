import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type Stripe from 'stripe';
import type { PrismaClient } from '@prisma/client';
import { createDbClient, type TenantTx } from '@/lib/db';
import { envValue } from './helpers/dotenv';
import { assertRlsSubjectRole, requireRlsTestUrl, skipOrFailInCi } from './helpers/live-db-role';
import { requireId } from './helpers/teardown-guard';

/**
 * NG-691 — a late Stripe event must not reopen an ended subscription, and an event of a
 * subscription that is no longer the tenant's current one must not change plan, add-on, module
 * or credits.
 *
 * Every step is a signed webhook through the route handler, against the real database over the
 * RLS-subject role. Only `subscriptions.retrieve` is faked: `account` is what Stripe would answer.
 */

const SUITE = 'ng-691-stripe-event-order.live';
const ADMIN_URL = envValue('DATABASE_URL');
const RUN = `ng691-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`;

const state = vi.hoisted(() => {
  process.env.STRIPE_WEBHOOK_SECRET = 'whsec_ng691_test';
  return {
    rls: undefined as PrismaClient | undefined,
    account: new Map<string, unknown>(),
    /** Set to make every read from Stripe fail. */
    outage: null as Error | null,
    /** Limits the outage to one subscription. */
    outageOnly: null as string | null,
    reads: [] as string[],
  };
});

vi.mock('@/lib/db', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/db')>();
  return {
    ...actual,
    withTenant: (tenantId: string, cb: Parameters<typeof actual.withTenant>[1]) =>
      actual.withTenantOn(state.rls!, tenantId, cb),
  };
});

vi.mock('stripe', async (importOriginal) => {
  const actual = await importOriginal<typeof import('stripe')>();
  return {
    ...actual,
    default: class {
      webhooks = new actual.default('sk_test_mock').webhooks;
      subscriptions = {
        retrieve: async (id: string) => {
          state.reads.push(id);
          if (state.outage && (state.outageOnly ?? id) === id) throw state.outage;
          const found = state.account.get(id);
          if (!found) throw Object.assign(new Error(`No such subscription: '${id}'`), { code: 'resource_missing' });
          return structuredClone(found);
        },
      };
    },
  };
});

const { default: RealStripe } = await vi.importActual<typeof import('stripe')>('stripe');
const { POST } = await import('@/app/api/webhooks/stripe/route');
const { withTenant } = await import('@/lib/db');
const { getEntitlements } = await import('@/lib/billing');
const { lockPilotRow } = await import('@/lib/billing/pilot');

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

const T = RUN;
const CREDITS = 10;
const BIG = { plan: `plan-big-${RUN}`, price: `price-big-${RUN}` };
const SMALL = { plan: `plan-small-${RUN}`, price: `price-small-${RUN}` };
const SKU = `addon-${RUN}`;
const ADDON_PRICE = `price-addon-${RUN}`;
const OLD = `sub-old-${RUN}`;
const NEW = `sub-new-${RUN}`;

const NOW_S = Math.floor(Date.now() / 1000);
/** `created` of the two subscriptions; event times below count from NOW_S. */
const CREATED: Record<string, number> = { [OLD]: NOW_S - 1000, [NEW]: NOW_S + 100 };

interface Shape {
  price?: string;
  addon?: boolean;
  status?: Stripe.Subscription.Status;
}

function subscription(id: string, { price = BIG.price, addon = true, status = 'active' }: Shape = {}): Stripe.Subscription {
  const items = [{ id: `si-${id}`, quantity: 1, price: { id: price, unit_amount: 4900, currency: 'usd' } }];
  if (addon) items.push({ id: `si-addon-${id}`, quantity: 1, price: { id: ADDON_PRICE, unit_amount: 900, currency: 'usd' } });
  return {
    id,
    object: 'subscription',
    customer: `cus-${id}`,
    created: CREATED[id],
    status,
    metadata: { tenantId: T },
    billing_cycle_anchor: 0,
    cancel_at: null,
    cancel_at_period_end: false,
    items: { data: items },
  } as unknown as Stripe.Subscription;
}

/** What Stripe holds now, independent of which events were delivered. */
const stripeHolds = (...subs: Stripe.Subscription[]) => subs.forEach((sub) => state.account.set(sub.id, sub));

let seq = 0;
async function deliver(type: string, object: unknown, created: number, id = `evt-${RUN}-${(seq += 1)}`): Promise<number> {
  const payload = JSON.stringify({ id, object: 'event', type, created, data: { object } });
  const signature = await new RealStripe('sk_test_mock').webhooks.generateTestHeaderStringAsync({
    payload,
    secret: 'whsec_ng691_test',
  });
  const response = await POST(
    new Request('http://localhost/api/webhooks/stripe', { method: 'POST', body: payload, headers: { 'stripe-signature': signature } })
  );
  return response.status;
}
const updated = (sub: Stripe.Subscription, created: number, id?: string) =>
  deliver('customer.subscription.updated', sub, created, id);
const deleted = (sub: Stripe.Subscription, created: number) =>
  deliver('customer.subscription.deleted', { ...sub, status: 'canceled' }, created);
/** Checkout names the subscription; the handler reads it from Stripe. */
const checkout = (id: string, created: number) =>
  deliver('checkout.session.completed', { id: `cs-${id}`, object: 'checkout.session', subscription: id }, created);

/** Everything the card asks about, in one comparable value. */
async function snapshot() {
  const [sub, addOns, m7, credits] = await Promise.all([
    admin!.subscription.findUnique({ where: { tenantId: T } }),
    admin!.addOn.findMany({ where: { tenantId: T }, orderBy: { startedAt: 'asc' } }),
    admin!.moduleState.findUnique({ where: { tenantId_moduleId: { tenantId: T, moduleId: 'M7' } } }),
    admin!.creditLedger.findMany({ where: { tenantId: T } }),
  ]);
  return {
    subscription: sub && { plan: sub.planId, status: sub.status, provider: sub.provider, id: sub.providerSubId, customer: sub.providerCustomerId },
    addOns: addOns.map((row) => (row.endedAt ? 'ended' : 'live')),
    M7: m7?.status ?? null,
    grants: credits.map((row) => row.delta),
  };
}

/** `getEntitlements` reads the compiled catalogue, which has no probe plan. */
async function addonModuleOpen(): Promise<boolean> {
  const { planId } = await admin!.subscription.findUniqueOrThrow({ where: { tenantId: T } });
  await admin!.subscription.update({ where: { tenantId: T }, data: { planId: 'pro' } });
  try {
    return (await withTenant(T, (tx) => getEntitlements(T, tx))).allowedModules.includes('M18');
  } finally {
    await admin!.subscription.update({ where: { tenantId: T }, data: { planId } });
  }
}

const row = (id: string, status = 'ACTIVE', plan = BIG.plan) => ({ plan, status, provider: 'stripe', id, customer: `cus-${id}` });
const turnM7On = () =>
  admin!.moduleState.upsert({
    where: { tenantId_moduleId: { tenantId: T, moduleId: 'M7' } },
    create: { tenantId: T, moduleId: 'M7', status: 'ON' },
    update: { status: 'ON' },
  });

async function wipeRows(): Promise<void> {
  const tenantId = requireId(T, 'tenantId');
  await admin!.auditEvent.deleteMany({ where: { tenantId } });
  await admin!.creditLedger.deleteMany({ where: { tenantId } });
  await admin!.addOn.deleteMany({ where: { tenantId } });
  await admin!.moduleState.deleteMany({ where: { tenantId } });
  await admin!.stripeEventLog.deleteMany({ where: { tenantId } });
  await admin!.subscription.deleteMany({ where: { tenantId } });
}

/** Old one bought, then a second one bought while the first still runs. The tenant is on NEW. */
async function twoSubscriptions(): Promise<void> {
  stripeHolds(subscription(OLD, { price: SMALL.price, addon: false }));
  expect(await checkout(OLD, NOW_S)).toBe(200);
  stripeHolds(subscription(NEW));
  expect(await checkout(NEW, NOW_S + 100)).toBe(200);
  await turnM7On();
}

describe.skipIf(!reachable)('Stripe events out of order (live)', () => {
  beforeAll(async () => {
    const plan = { yearlyCents: 49000, currency: 'USD', seats: 3, workspaces: 1, aiCreditsMonthly: CREDITS, visibility: 'private' };
    await admin!.plan.createMany({
      data: [
        { ...plan, id: BIG.plan, name: BIG.plan, monthlyCents: 4900, modules: ['M1', 'M7'], stripePriceMonthly: BIG.price },
        { ...plan, id: SMALL.plan, name: SMALL.plan, monthlyCents: 1900, modules: ['M1'], stripePriceMonthly: SMALL.price },
      ],
    });
    await admin!.addOnCatalog.create({
      data: { sku: SKU, name: SKU, currency: 'USD', grantsModule: 'M18', stripePriceId: ADDON_PRICE },
    });
    await admin!.tenant.create({ data: { id: T, name: T, slug: T, country: 'TR' } });
  });

  beforeEach(async () => {
    state.account.clear();
    state.outage = null;
    state.outageOnly = null;
    state.reads = [];
    await wipeRows();
  });

  afterAll(async () => {
    await wipeRows();
    await admin!.tenant.deleteMany({ where: { id: requireId(T, 'id') } });
    await admin!.addOnCatalog.deleteMany({ where: { sku: SKU } });
    await admin!.plan.deleteMany({ where: { id: { in: [BIG.plan, SMALL.plan] } } });
    await Promise.all([admin?.$disconnect(), rls?.$disconnect()]);
  });

  describe('scenario 1: late event after the end', () => {
    it.each([
      ['older than the cancellation', 10],
      ['of the same second as the cancellation', 20],
      ['stamped after the cancellation', 21],
    ])('an "updated" %s does not reopen the subscription or grant credits', async (_name, offset) => {
      stripeHolds(subscription(OLD));
      await checkout(OLD, NOW_S);
      stripeHolds(subscription(OLD, { status: 'canceled' }));
      expect(await deleted(subscription(OLD), NOW_S + 20)).toBe(200);
      const ended = await snapshot();
      expect(ended).toEqual({ subscription: row(OLD, 'CANCELED'), addOns: ['ended'], M7: 'OFF', grants: [CREDITS] });

      expect(await updated(subscription(OLD), NOW_S + offset)).toBe(200);

      expect(await snapshot()).toEqual(ended);
      expect(await addonModuleOpen()).toBe(false);
    });

    it('a late "past_due" does not undo a newer "active", and the next event grants nothing', async () => {
      await updated(subscription(OLD), NOW_S);
      await updated(subscription(OLD), NOW_S + 20);
      const before = await snapshot();

      await updated(subscription(OLD, { status: 'past_due', price: SMALL.price, addon: false }), NOW_S + 10);
      expect(await snapshot()).toEqual(before);

      await updated(subscription(OLD), NOW_S + 30);
      expect((await snapshot()).grants).toEqual([CREDITS]);
    });
  });

  describe('scenario 2: event of a subscription that is not the current one', () => {
    it('its update leaves plan, add-on, module and credits alone', async () => {
      await twoSubscriptions();
      const before = await snapshot();
      expect(before).toEqual({ subscription: row(NEW), addOns: ['live'], M7: 'ON', grants: [CREDITS] });

      expect(await updated(subscription(OLD, { price: SMALL.price, addon: false }), NOW_S + 200)).toBe(200);

      expect(await snapshot()).toEqual(before);
      expect(await addonModuleOpen()).toBe(true);
    });

    it('its deletion leaves plan, add-on, module and credits alone', async () => {
      await twoSubscriptions();
      const before = await snapshot();
      const ended = subscription(OLD, { price: SMALL.price, addon: false, status: 'canceled' });
      stripeHolds(ended);

      expect(await deleted(ended, NOW_S + 200)).toBe(200);

      expect(await snapshot()).toEqual(before);
      expect(await addonModuleOpen()).toBe(true);
    });

    it('the current one is still updated and cancelled afterwards, also by an event older than the ignored one', async () => {
      await twoSubscriptions();
      await updated(subscription(OLD, { price: SMALL.price, addon: false }), NOW_S + 300);
      await updated(subscription(NEW, { addon: false }), NOW_S + 200);
      expect(await snapshot()).toMatchObject({ subscription: row(NEW), addOns: ['ended'], M7: 'ON' });

      // The older one still runs, so the tenant goes back to it and not to the free plan (NG-699).
      await deleted(subscription(NEW), NOW_S + 400);
      expect(await snapshot()).toMatchObject({ subscription: row(OLD, 'ACTIVE', SMALL.plan), M7: 'OFF' });
    });

    it('a new subscription that is not paid yet does not take the tenant from the running one', async () => {
      stripeHolds(subscription(OLD));
      await checkout(OLD, NOW_S);
      const before = await snapshot();
      stripeHolds(subscription(NEW, { status: 'incomplete', price: SMALL.price }));

      expect(await updated(subscription(NEW, { status: 'incomplete', price: SMALL.price }), NOW_S + 100)).toBe(200);
      expect(await snapshot()).toEqual(before);
    });

    it('a late event of an old, ended subscription does not reopen a cancelled tenant', async () => {
      await twoSubscriptions();
      stripeHolds(subscription(OLD, { status: 'canceled' }), subscription(NEW, { status: 'canceled' }));
      await deleted(subscription(NEW), NOW_S + 200);
      const before = await snapshot();
      expect(before).toMatchObject({ subscription: row(NEW, 'CANCELED') });

      expect(await updated(subscription(OLD), NOW_S + 50)).toBe(200);
      expect(await snapshot()).toEqual(before);
    });

    it('a row that still names the ended first subscription (written before NG-691) moves to the running one', async () => {
      stripeHolds(subscription(OLD, { status: 'canceled' }), subscription(NEW));
      await checkout(OLD, NOW_S);
      await admin!.subscription.update({ where: { tenantId: T }, data: { status: 'ACTIVE' } });

      expect(await updated(subscription(NEW), NOW_S + 100)).toBe(200);
      expect((await snapshot()).subscription).toEqual(row(NEW));
    });

    it('a subscription that takes over is written as Stripe has it now, not as its old event says', async () => {
      stripeHolds(subscription(OLD, { price: SMALL.price, addon: false }));
      await checkout(OLD, NOW_S);
      await turnM7On();
      stripeHolds(subscription(NEW));

      expect(await updated(subscription(NEW, { price: SMALL.price, addon: false }), NOW_S + 100)).toBe(200);
      expect(await snapshot()).toMatchObject({ subscription: row(NEW), addOns: ['live'], M7: 'ON' });
    });

    it('a deletion of the running subscription still ends a row that names the ended first one', async () => {
      stripeHolds(subscription(OLD));
      await checkout(OLD, NOW_S);
      stripeHolds(subscription(OLD, { status: 'canceled' }), subscription(NEW, { status: 'canceled' }));

      expect(await deleted(subscription(NEW), NOW_S + 100)).toBe(200);
      expect(await snapshot()).toMatchObject({ subscription: { status: 'CANCELED' }, addOns: ['ended'], M7: 'OFF' });
    });

    it('a Stripe deletion does not end a subscription iyzico sold', async () => {
      await admin!.subscription.create({
        data: { tenantId: T, planId: BIG.plan, status: 'ACTIVE', provider: 'iyzico', providerSubId: 'pay-1' },
      });
      const before = await snapshot();
      expect(await deleted(subscription(OLD), NOW_S)).toBe(200);
      expect(await snapshot()).toEqual(before);
      expect(state.reads).toEqual([]);
    });
  });

  describe('Stripe cannot be read', () => {
    it.each(['updated', 'deleted'] as const)('"%s" of another subscription: 500, nothing written; the redelivery works', async (kind) => {
      await twoSubscriptions();
      const before = await snapshot();
      const old = subscription(OLD, { price: SMALL.price, addon: false });
      const send = () =>
        deliver(`customer.subscription.${kind}`, old, NOW_S + 200, `evt-${RUN}-outage-${kind}`);

      state.outage = new Error('connection refused');
      expect(await send()).toBe(500);
      expect(await snapshot()).toEqual(before);
      expect(await admin!.stripeEventLog.count({ where: { stripeEventId: `evt-${RUN}-outage-${kind}` } })).toBe(0);

      state.outage = null;
      expect(await send()).toBe(200);
      expect(await snapshot()).toEqual(before);
    });

    it.each(['updated', 'deleted'] as const)('"%s": an unreadable owner is not a missing one', async (kind) => {
      await twoSubscriptions();
      const before = await snapshot();
      state.outage = new Error('connection refused');
      state.outageOnly = NEW;
      expect(await deliver(`customer.subscription.${kind}`, subscription(OLD, { price: SMALL.price }), NOW_S + 200)).toBe(500);
      expect(await snapshot()).toEqual(before);
    });

    it('an event of the current subscription does not need Stripe', async () => {
      await updated(subscription(OLD), NOW_S);
      state.outage = new Error('connection refused');
      expect(await updated(subscription(OLD, { addon: false }), NOW_S + 10)).toBe(200);
      expect(await deleted(subscription(OLD), NOW_S + 20)).toBe(200);
      expect((await snapshot()).subscription).toEqual(row(OLD, 'CANCELED'));
      expect(state.reads).toEqual([]);
    });

    it('an unknown id for both subscriptions (wrong key) is a failure, not a missing owner', async () => {
      await twoSubscriptions();
      const before = await snapshot();
      state.account.clear();
      expect(await deleted(subscription(OLD), NOW_S + 200)).toBe(500);
      expect(await snapshot()).toEqual(before);
    });
  });

  describe('ordinary flows', () => {
    it('first purchase, renewal, cancellation', async () => {
      stripeHolds(subscription(OLD));
      await checkout(OLD, NOW_S);
      await turnM7On();
      expect(await snapshot()).toEqual({ subscription: row(OLD), addOns: ['live'], M7: 'ON', grants: [CREDITS] });

      await updated(subscription(OLD), NOW_S + 50);
      expect(await snapshot()).toEqual({ subscription: row(OLD), addOns: ['live'], M7: 'ON', grants: [CREDITS] });

      await deleted(subscription(OLD), NOW_S + 60);
      expect(await snapshot()).toEqual({ subscription: row(OLD, 'CANCELED'), addOns: ['ended'], M7: 'OFF', grants: [CREDITS] });
    });

    it.each([
      ['newer than', 100],
      ['created before', 10], // bought first, the old one cancelled after; the cancellation arrives first
    ])('buying again: the purchase event is %s the cancellation; plan, add-on and credits come back', async (_name, offset) => {
      stripeHolds(subscription(OLD));
      await checkout(OLD, NOW_S);
      await deleted(subscription(OLD), NOW_S + 20);

      stripeHolds(subscription(NEW));
      expect(await checkout(NEW, NOW_S + offset)).toBe(200);
      expect(await updated(subscription(NEW), NOW_S + offset)).toBe(200);

      expect(await snapshot()).toMatchObject({ subscription: row(NEW), addOns: ['ended', 'live'], grants: [CREDITS, CREDITS] });
      expect(await addonModuleOpen()).toBe(true);
    });

    it('payment recovered: past_due, then active, on the same subscription', async () => {
      await updated(subscription(OLD), NOW_S);
      await updated(subscription(OLD, { status: 'past_due' }), NOW_S + 10);
      expect((await snapshot()).subscription).toEqual(row(OLD, 'PAST_DUE'));
      await updated(subscription(OLD), NOW_S + 20);
      expect(await snapshot()).toMatchObject({ subscription: row(OLD), grants: [CREDITS] });
    });

    it('a purchase after an internal plan was taken back belongs to Stripe, so its cancellation works', async () => {
      await admin!.subscription.create({
        data: { tenantId: T, planId: 'pro', status: 'CANCELED', provider: 'internal' },
      });
      stripeHolds(subscription(NEW));
      await checkout(NEW, NOW_S);
      expect((await snapshot()).subscription).toEqual(row(NEW));
      await deleted(subscription(NEW), NOW_S + 10);
      expect((await snapshot()).subscription).toEqual(row(NEW, 'CANCELED'));
    });
  });

  it('two events of one purchase at the same time grant the credits once', async () => {
    stripeHolds(subscription(NEW));
    let locked!: () => void;
    const lockTaken = new Promise<void>((resolve) => (locked = resolve));
    let release!: () => void;
    const released = new Promise<void>((resolve) => (release = resolve));
    const holder = admin!.$transaction(
      async (tx) => {
        await lockPilotRow(tx as unknown as TenantTx, T);
        locked();
        await released;
      },
      { timeout: 60_000, maxWait: 10_000 }
    );
    await lockTaken;

    // Both have read "no subscription yet" by the time they wait for the lock.
    const both = Promise.all([checkout(NEW, NOW_S + 100), updated(subscription(NEW), NOW_S + 100)]);
    try {
      await vi.waitFor(
        async () => {
          const [waiting] = await admin!.$queryRaw<{ n: number }[]>`
            SELECT count(*)::int AS n FROM pg_stat_activity
            WHERE datname = current_database() AND wait_event_type = 'Lock' AND wait_event = 'advisory'`;
          expect(waiting!.n).toBeGreaterThanOrEqual(2);
        },
        { timeout: 15_000, interval: 20 }
      );
    } finally {
      release();
      await holder;
    }

    expect(await both).toEqual([200, 200]);
    expect(await snapshot()).toMatchObject({ subscription: row(NEW), addOns: ['live'], grants: [CREDITS] });
  });
});
