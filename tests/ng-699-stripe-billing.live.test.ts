import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type Stripe from 'stripe';
import type { PrismaClient } from '@prisma/client';
import { createDbClient } from '@/lib/db';
import { completeCheckout, paidInvoice, type CheckoutParams, type CompletedCheckout } from './helpers/fake-stripe-checkout';
import { envValue } from './helpers/dotenv';
import { assertRlsSubjectRole, requireRlsTestUrl, skipOrFailInCi } from './helpers/live-db-role';
import { requireId } from './helpers/teardown-guard';

/**
 * NG-699 — what the Stripe webhook writes over the life of a subscription: credits once, the plan
 * item's own period and price, and a person told when a tenant pays twice.
 *
 * Purchases go through the real checkout route and signed webhooks through the real webhook route,
 * to the real database over the RLS-subject role. `state.account` is what Stripe would answer.
 */

const SUITE = 'ng-699-stripe-billing.live';
const ADMIN_URL = envValue('DATABASE_URL');
const RUN = `ng699-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`;
const BUYER = `${RUN}-buyer`;
const OTHER = `${RUN}-other`;

const state = vi.hoisted(() => {
  process.env.STRIPE_WEBHOOK_SECRET = 'whsec_ng699_test';
  // Shaped like a live key so checkout builds its Stripe client; the client below is a fake.
  process.env.STRIPE_SECRET_KEY = 'sk_test_unit_ng699';
  return {
    rls: undefined as PrismaClient | undefined,
    tenantId: '',
    sent: [] as unknown[],
    account: new Map<string, unknown>(),
    /** Every read from Stripe, with the limits it was given. */
    reads: [] as { id: string; timeout?: number; maxNetworkRetries?: number }[],
    onRead: null as ((id: string, timeout: number) => Promise<void>) | null,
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

vi.mock('@/lib/auth', () => ({
  auth: async () => ({
    user: { id: 'ng699-user', email: 'owner@example.com' },
    tenantId: state.tenantId,
    role: 'TENANT_OWNER',
    workspaceIds: [],
    isPlatformAdmin: false,
  }),
}));

/** The exchange rate comes from a public server; the invoice row is the subject, not the rate. */
vi.mock('@/lib/fx/tcmb', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/fx/tcmb')>()),
  fetchTcmbBuyingRate: async (currency: string) => ({
    ok: true,
    rate: { currency, rate: 40, rateDate: '2026-12-30', source: 'TCMB' },
  }),
}));

vi.mock('stripe', async (importOriginal) => {
  const actual = await importOriginal<typeof import('stripe')>();
  return {
    ...actual,
    default: class {
      webhooks = new actual.default('sk_test_mock').webhooks;
      checkout = {
        sessions: {
          create: async (params: unknown) => {
            state.sent.push(params);
            return { url: 'https://checkout.example.test/session' };
          },
        },
      };
      subscriptions = {
        retrieve: async (id: string, _params?: unknown, options?: { timeout?: number; maxNetworkRetries?: number }) => {
          state.reads.push({ id, ...options });
          await state.onRead?.(id, options?.timeout ?? 80_000); // 80 s: the SDK's own limit
          const found = state.account.get(id);
          if (!found) throw Object.assign(new Error(`No such subscription: '${id}'`), { code: 'resource_missing' });
          return structuredClone(found);
        },
      };
    },
  };
});

const { default: RealStripe } = await vi.importActual<typeof import('stripe')>('stripe');
const { POST: checkoutPost } = await import('@/app/api/billing/checkout/route');
const { POST: webhookPost } = await import('@/app/api/webhooks/stripe/route');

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

const NOW_S = Math.floor(Date.now() / 1000);

type Item = { sku: string; billingCycle?: 'monthly' | 'yearly'; quantity?: number };

function order(tenantId: string, items: Item[]): Promise<Response> {
  state.tenantId = tenantId;
  return checkoutPost(
    new Request('http://localhost:3000/api/billing/checkout', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ items }),
    })
  );
}

/**
 * Goes through the real checkout and returns what Stripe then holds. Two subscriptions at once need
 * both payment pages opened before the first payment is known here: checkout refuses after that.
 */
async function buy(tenantId: string, item: Item = { sku: 'plan-pro', billingCycle: 'monthly' }, createdS = NOW_S): Promise<CompletedCheckout> {
  const response = await order(tenantId, [item]);
  expect(response.status).toBe(200);
  const done = completeCheckout(state.sent.at(-1) as CheckoutParams, createdS);
  state.account.set(done.subscription.id, done.subscription);
  return done;
}

let seq = 0;
async function deliver(type: string, object: unknown, created: number, id = `evt-${RUN}-${(seq += 1)}`): Promise<number> {
  const payload = JSON.stringify({ id, object: 'event', type, created, data: { object } });
  const signature = await new RealStripe('sk_test_mock').webhooks.generateTestHeaderStringAsync({
    payload,
    secret: 'whsec_ng699_test',
  });
  const response = await webhookPost(
    new Request('http://localhost/api/webhooks/stripe', { method: 'POST', body: payload, headers: { 'stripe-signature': signature } })
  );
  return response.status;
}
const completed = (session: Stripe.Checkout.Session, at = 0) => deliver('checkout.session.completed', session, NOW_S + at);
const updated = (sub: Stripe.Subscription, at: number) => deliver('customer.subscription.updated', sub, NOW_S + at);
const paid = (invoice: Stripe.Invoice, at: number) => deliver('invoice.payment_succeeded', invoice, NOW_S + at);

/** Every row a payment may write. */
async function written(tenantId = BUYER) {
  const [sub, credits, invoices, payments] = await Promise.all([
    admin!.subscription.findUnique({ where: { tenantId } }),
    admin!.creditLedger.findMany({ where: { tenantId } }),
    admin!.invoice.findMany({ where: { tenantId }, orderBy: { number: 'asc' } }),
    admin!.auditEvent.findMany({ where: { tenantId, type: 'invoice.payment_succeeded' } }),
  ]);
  return {
    subscription: sub && { plan: sub.planId, status: sub.status, id: sub.providerSubId },
    grants: credits.map((row) => row.delta),
    invoices: invoices.map((row) => row.paymentRef),
    payments: payments.map((row) => row.target),
  };
}
const row = () => admin!.subscription.findUniqueOrThrow({ where: { tenantId: BUYER } });
const creditsOf = async (planId: string) =>
  (await admin!.plan.findUniqueOrThrow({ where: { id: planId } })).aiCreditsMonthly;

/** The alerts that name one of the subscriptions this test made. */
async function alerts() {
  const found = await admin!.systemAlert.findMany({ where: { source: 'stripe-webhook' } });
  return found.filter((alert) => [...state.account.keys()].some((id) => JSON.stringify(alert.meta).includes(id)));
}
async function alertCodes(): Promise<unknown[]> {
  return (await alerts()).map((alert) => (alert.meta as { code?: unknown }).code);
}

const canceled = (sub: Stripe.Subscription): Stripe.Subscription => {
  const ended = { ...sub, status: 'canceled' as const };
  state.account.set(sub.id, ended);
  return ended;
};
const deleted = (sub: Stripe.Subscription, at: number, id?: string) =>
  deliver('customer.subscription.deleted', canceled(sub), NOW_S + at, id);

async function wipe(): Promise<void> {
  for (const { id } of await alerts()) await admin!.systemAlert.delete({ where: { id: requireId(id, 'alertId') } });
  for (const id of [BUYER, OTHER]) {
    const tenantId = requireId(id, 'tenantId');
    await admin!.invoice.deleteMany({ where: { tenantId } });
    await admin!.auditEvent.deleteMany({ where: { tenantId } });
    await admin!.creditLedger.deleteMany({ where: { tenantId } });
    await admin!.moduleState.deleteMany({ where: { tenantId } });
    await admin!.stripeEventLog.deleteMany({ where: { tenantId } });
    await admin!.subscription.deleteMany({ where: { tenantId } });
  }
}

describe.skipIf(!reachable)('Stripe billing over the life of a subscription (live, NG-699)', () => {
  beforeAll(async () => {
    for (const id of [BUYER, OTHER]) {
      await admin!.tenant.create({ data: { id, name: id, slug: id, country: 'TR' } });
    }
    await admin!.tenantBillingIdentity.create({
      data: {
        tenantId: BUYER,
        buyerName: 'NG-699 Test A.Ş.',
        buyerVknTckn: '2840958172',
        buyerTaxOffice: 'Test V.D.',
        buyerAddress: 'Test Sokak 1',
        buyerCity: 'Ankara',
        buyerCountry: 'Türkiye',
      },
    });
  });

  beforeEach(async () => {
    await wipe();
    state.account.clear();
    state.sent = [];
    state.reads = [];
    state.onRead = null;
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  afterAll(async () => {
    await wipe();
    await admin!.tenant.deleteMany({ where: { id: { in: [requireId(BUYER, 'id'), requireId(OTHER, 'id')] } } });
    await Promise.all([admin?.$disconnect(), rls?.$disconnect()]);
  });

  describe('1: the first credits of a subscription are granted once', () => {
    it('a recovered payment (past_due, then active) grants nothing', async () => {
      const { session, subscription } = await buy(BUYER);
      await completed(session);
      await updated({ ...subscription, status: 'past_due' }, 10);
      expect((await row()).status).toBe('PAST_DUE');
      await updated(subscription, 20);
      expect(await written()).toMatchObject({ subscription: { status: 'ACTIVE' }, grants: [await creditsOf('pro')] });
    });

    it('nor on a subscription that was active here without a grant of its own', async () => {
      const first = await buy(BUYER, { sku: 'plan-basic' });
      const second = await buy(BUYER, { sku: 'plan-pro' }, NOW_S + 5);
      await completed(first.session);
      await completed(second.session, 5); // takes over an active row: no second grant
      await updated({ ...second.subscription, status: 'past_due' }, 10);
      await updated(second.subscription, 20);
      expect((await written()).grants).toEqual([await creditsOf('basic')]);
    });

    it('a trial that becomes paid gets its credits', async () => {
      const { subscription } = await buy(BUYER);
      await updated({ ...subscription, status: 'trialing' }, 0);
      expect((await written()).grants).toEqual([]);
      await updated(subscription, 10);
      expect((await written()).grants).toEqual([await creditsOf('pro')]);
    });
  });

  describe('2: two running subscriptions are reported', () => {
    it.each([
      ['the second purchase takes over', false],
      ['the older one speaks after the newer', true],
    ])('%s: one alert, with the Stripe ids only', async (_name, newerFirst) => {
      const first = await buy(BUYER, { sku: 'plan-basic' });
      const second = await buy(BUYER, { sku: 'plan-ultra' }, NOW_S + 50);
      const [one, two] = newerFirst ? [second, first] : [first, second];
      expect(await completed(one.session, 50)).toBe(200);
      expect(await alerts()).toEqual([]);
      expect(await completed(two.session, 51)).toBe(200);
      await updated(first.subscription, 60);
      await updated(first.subscription, 61);

      expect((await written()).subscription).toMatchObject({ plan: 'ultra', id: second.subscription.id });
      const found = await alerts();
      expect(await alertCodes()).toEqual(['TWO_SUBSCRIPTIONS']);
      const text = JSON.stringify(found);
      for (const { subscription } of [first, second]) expect(text).toContain(subscription.id);
      expect(text).not.toContain(BUYER);
    });

    it('buying again after the first one ended is not reported', async () => {
      const first = await buy(BUYER);
      await completed(first.session);
      await deleted(first.subscription, 10);
      await completed((await buy(BUYER, { sku: 'plan-ultra' }, NOW_S + 50)).session, 50);
      expect((await written()).subscription).toMatchObject({ plan: 'ultra', status: 'ACTIVE' });
      expect(await alerts()).toEqual([]);
    });
  });

  describe('a second plan is not sold while a subscription has not ended (review B-1)', () => {
    const ultra: Item[] = [{ sku: 'plan-ultra' }];

    async function refused() {
      const before = state.sent.length;
      const response = await order(BUYER, ultra);
      expect(response.status).toBe(403);
      expect(await response.json()).toMatchObject({ code: 'SUBSCRIPTION_RUNNING' });
      expect(state.sent).toHaveLength(before);
    }

    it('active, late, paused and set to end: refused; ended: sold', async () => {
      const { session, subscription } = await buy(BUYER);
      await completed(session);
      await refused();
      for (const [at, change, status] of [
        [10, { status: 'past_due' }, 'PAST_DUE'],
        [20, { status: 'paused' }, 'PAUSED'],
        [30, { status: 'trialing' }, 'TRIALING'],
        [40, { cancel_at_period_end: true }, 'ACTIVE'],
      ] as const) {
        expect(await updated({ ...subscription, ...change }, at)).toBe(200);
        expect((await row()).status).toBe(status);
        await refused();
      }
      await deleted(subscription, 50);
      expect((await order(BUYER, ultra)).status).toBe(200);
    });

    it('another tenant is not affected', async () => {
      await completed((await buy(BUYER)).session);
      expect((await order(OTHER, ultra)).status).toBe(200);
    });

    it('a first payment that was never made closes nothing once it has expired', async () => {
      const { subscription } = await buy(BUYER);
      await updated({ ...subscription, status: 'incomplete' }, 0);
      await updated({ ...subscription, status: 'incomplete_expired' }, 10);
      expect((await row()).status).toBe('CANCELED');
      expect((await order(BUYER, ultra)).status).toBe(200);
    });

    it('two payment pages opened before the first payment: both are paid, and a person is told', async () => {
      const first = await buy(BUYER, { sku: 'plan-basic' });
      const second = await buy(BUYER, { sku: 'plan-ultra' }, NOW_S + 5);
      await completed(first.session);
      await refused(); // a third page is not opened any more
      expect(await completed(second.session, 5)).toBe(200);
      expect(await alertCodes()).toEqual(['TWO_SUBSCRIPTIONS']);
    });
  });

  describe('3, 4, 12: the plan item is found by what was sold, not by its place', () => {
    it.each([
      ['monthly', 'month', 30],
      ['yearly', 'year', 365],
    ] as const)('%s: interval, period end and locked price, with the VAT item first', async (billingCycle, interval, days) => {
      const { session, subscription } = await buy(BUYER, { sku: 'plan-pro', billingCycle });
      const [plan, vat] = subscription.items.data;
      expect(vat!.price.unit_amount!).toBeLessThan(plan!.price.unit_amount!);
      vat!.current_period_end += 5;
      subscription.items.data.reverse();
      expect(await completed(session)).toBe(200);

      const saved = await row();
      expect(saved.billingInterval).toBe(interval);
      expect(saved.currentPeriodEnd).toEqual(new Date((NOW_S + days * 86_400) * 1000));
      expect(saved.lockedAmountMinor).toBe(plan!.price.unit_amount);
    });

    it('a change of the billing interval is written on the existing row', async () => {
      const first = await buy(BUYER, { sku: 'plan-pro', billingCycle: 'yearly' });
      const second = await buy(BUYER, { sku: 'plan-pro', billingCycle: 'monthly' }, NOW_S + 5);
      await completed(first.session);
      await completed(second.session, 5);
      expect((await row()).billingInterval).toBe('month');
    });

    it('the invoice names the plan, not the VAT line', async () => {
      const { session, subscription } = await buy(BUYER);
      await completed(session);
      const invoice = paidInvoice(subscription);
      invoice.lines.data.reverse();
      expect(await paid(invoice, 1)).toBe(200);
      const [document] = await admin!.invoice.findMany({ where: { tenantId: BUYER } });
      expect(JSON.stringify(document!.lines)).toContain('Pro');
      expect(JSON.stringify(document!.lines)).not.toContain('KDV / VAT');
    });
  });

  describe('5: two events of one second', () => {
    it('the older picture, delivered last, does not win', async () => {
      const { session, subscription } = await buy(BUYER);
      await completed(session);
      await updated(subscription, 10);
      expect(await updated({ ...subscription, status: 'past_due' }, 10)).toBe(200);
      expect(await written()).toMatchObject({ subscription: { status: 'ACTIVE' }, grants: [await creditsOf('pro')] });
    });

    it('the newer picture, delivered last, does', async () => {
      const { session, subscription } = await buy(BUYER);
      await completed(session);
      const late = { ...subscription, status: 'past_due' as const };
      state.account.set(subscription.id, late);
      await updated(subscription, 10);
      expect(await updated(late, 10)).toBe(200);
      expect((await row()).status).toBe('PAST_DUE');
    });

    it('a subscription that ended meanwhile waits for its deletion event', async () => {
      const { session, subscription } = await buy(BUYER);
      await completed(session);
      canceled(subscription);
      expect(await updated(subscription, 0)).toBe(200);
      expect((await row()).status).toBe('ACTIVE');
      expect(await deleted(subscription, 1)).toBe(200);
      expect((await row()).status).toBe('CANCELED');
    });

    it('Stripe cannot be read: 500 and nothing written; the redelivery works', async () => {
      const { session, subscription } = await buy(BUYER);
      await completed(session);
      const send = () => deliver('customer.subscription.updated', { ...subscription, status: 'past_due' }, NOW_S, `evt-${RUN}-same`);
      state.onRead = async () => {
        throw new Error('connection refused');
      };
      expect(await send()).toBe(500);
      expect((await row()).status).toBe('ACTIVE');
      state.onRead = null;
      expect(await send()).toBe(200);
      expect((await row()).status).toBe('ACTIVE');
    });
  });

  describe('6: the current subscription ends while an older one is still paid', () => {
    async function two(newerFirst = false) {
      const old = await buy(BUYER, { sku: 'plan-basic' });
      const current = await buy(BUYER, { sku: 'plan-ultra' }, NOW_S + 50);
      for (const done of newerFirst ? [current, old] : [old, current]) expect(await completed(done.session, 50)).toBe(200);
      expect((await row()).providerSubId).toBe(current.subscription.id);
      return { old: old.subscription, current: current.subscription };
    }

    it.each([
      ['was on the row before', false],
      ['never was on the row', true],
    ])('the older one %s: it takes over at once, without credits', async (_name, newerFirst) => {
      const { old, current } = await two(newerFirst);
      const { grants } = await written();
      const [basic, ultra] = await Promise.all(
        ['basic', 'ultra'].map((id) => admin!.plan.findUniqueOrThrow({ where: { id } }))
      );
      const lost = ultra!.modules.find((id) => !basic!.modules.includes(id))!;
      const kept = basic!.modules[0]!;
      for (const moduleId of [lost, kept]) {
        await admin!.moduleState.upsert({
          where: { tenantId_moduleId: { tenantId: BUYER, moduleId } },
          create: { tenantId: BUYER, moduleId, status: 'ON' },
          update: { status: 'ON' },
        });
      }

      expect(await deleted(current, 100)).toBe(200);

      expect(await written()).toMatchObject({ subscription: { plan: 'basic', status: 'ACTIVE', id: old.id }, grants });
      const modules = await admin!.moduleState.findMany({ where: { tenantId: BUYER, moduleId: { in: [lost, kept] } } });
      expect(Object.fromEntries(modules.map((m) => [m.moduleId, m.status]))).toEqual({ [lost]: 'OFF', [kept]: 'ON' });

      expect(await deleted(old, 200)).toBe(200);
      expect((await written()).subscription).toMatchObject({ status: 'CANCELED', id: old.id });
    });

    it.each([
      ['ended too', (old: Stripe.Subscription) => void canceled(old)],
      ['belongs to another tenant now', (old: Stripe.Subscription) => void (old.metadata.tenantId = OTHER)],
      ['is unknown to Stripe', (old: Stripe.Subscription) => void state.account.delete(old.id)],
    ])('the older one %s: the tenant is cancelled as before', async (_name, change) => {
      const { old, current } = await two();
      change(old);
      expect(await deleted(current, 100)).toBe(200);
      expect((await written()).subscription).toMatchObject({ status: 'CANCELED', id: current.id });
      expect(await written(OTHER)).toMatchObject({ subscription: null });
    });

    it('the older one cannot be read: 500, nothing written; the redelivery moves the tenant', async () => {
      const { old, current } = await two();
      const before = await written();
      state.onRead = async () => {
        throw new Error('connection refused');
      };
      expect(await deleted(current, 100, `evt-${RUN}-successor`)).toBe(500);
      expect(await written()).toEqual(before);
      state.onRead = null;
      expect(await deleted(current, 100, `evt-${RUN}-successor`)).toBe(200);
      expect((await row()).providerSubId).toBe(old.id);
    });
  });

  describe('7: time spent waiting for Stripe', () => {
    it('is limited for one delivery, however often the row moves', async () => {
      const first = await buy(BUYER, { sku: 'plan-basic' });
      const second = await buy(BUYER, { sku: 'plan-ultra' }, NOW_S + 50);
      await completed(first.session);

      const realNow = Date.now.bind(Date);
      let waited = 0;
      vi.spyOn(Date, 'now').mockImplementation(() => realNow() + waited);
      // Stripe answers at the last moment, and the row changes meanwhile.
      state.onRead = async (id, timeout) => {
        if (id !== second.subscription.id) return;
        waited += timeout;
        const { status } = await row();
        await admin!.subscription.update({
          where: { tenantId: BUYER },
          data: { status: status === 'ACTIVE' ? 'PAST_DUE' : 'ACTIVE' },
        });
      };
      expect(await updated(second.subscription, 60)).toBe(500);
      expect(waited).toBeLessThanOrEqual(10_000);
      expect((await row()).providerSubId).toBe(first.subscription.id);
    });

    it('every read has a limit and no retry of its own', async () => {
      const { session, subscription } = await buy(BUYER);
      await completed(session);
      await paid(paidInvoice(subscription), 1);
      expect(state.reads).toHaveLength(2);
      for (const read of state.reads) {
        expect(read.timeout).toBeLessThanOrEqual(8_000);
        expect(read.maxNetworkRetries).toBe(0);
      }
    });
  });

  describe('10: a price nobody knows', () => {
    it('keeps the plan that was sold and raises one alert', async () => {
      const { session, subscription } = await buy(BUYER);
      await completed(session);
      await updated(subscription, 5);
      expect(await alerts()).toEqual([]);

      const changed = structuredClone(subscription);
      changed.items.data[0]!.price.id = `price-${RUN}`;
      changed.items.data[0]!.price.unit_amount! += 100;
      state.account.set(changed.id, changed);
      expect(await updated(changed, 10)).toBe(200);
      expect(await updated(changed, 20)).toBe(200);

      expect((await written()).subscription).toMatchObject({ plan: 'pro', status: 'ACTIVE' });
      expect(await alertCodes()).toEqual(['PLAN_PRICE_UNKNOWN']);
      expect(JSON.stringify(await alerts())).not.toContain(BUYER);
    });
  });

  describe('11: a payment without a tenant', () => {
    it.each([
      ['names no tenant', ''],
      ['names a tenant that does not exist', `${RUN}-gone`],
    ])('the subscription %s: 500 for every event, one alert for all of them', async (_name, tenantId) => {
      const { subscription } = await buy(BUYER);
      subscription.metadata.tenantId = tenantId;
      expect(await deliver('customer.subscription.deleted', subscription, NOW_S)).toBe(500);
      expect(await alertCodes()).toEqual(['TENANT_MISSING']);
      expect(await paid(paidInvoice(subscription), 0)).toBe(500);
      expect(await updated(subscription, 0)).toBe(500);
      expect(await updated(subscription, 1)).toBe(500);

      const found = await alerts();
      expect(await alertCodes()).toEqual(['TENANT_MISSING']);
      expect(JSON.stringify(found)).not.toContain(RUN);
    });
  });

  describe('14: Stripe delivers the same event again', () => {
    it.each([
      ['one after the other', false],
      ['at the same time', true],
    ])('purchase and invoice, %s: one grant, one invoice, one payment', async (_name, together) => {
      const { session, subscription } = await buy(BUYER);
      const invoice = paidInvoice(subscription);
      for (const [type, object] of [
        ['checkout.session.completed', session],
        ['invoice.payment_succeeded', invoice],
      ] as const) {
        const send = () => deliver(type, object, NOW_S, `evt-${RUN}-${type}-${together}`);
        const statuses = together ? await Promise.all([send(), send(), send()]) : [await send(), await send(), await send()];
        expect(statuses).toEqual([200, 200, 200]);
      }
      expect(await written()).toEqual({
        subscription: { plan: 'pro', status: 'ACTIVE', id: subscription.id },
        grants: [await creditsOf('pro')],
        invoices: [invoice.id],
        payments: [invoice.id],
      });
    });
  });
});
