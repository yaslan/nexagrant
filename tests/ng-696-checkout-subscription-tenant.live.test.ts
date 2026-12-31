import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type Stripe from 'stripe';
import type { PrismaClient } from '@prisma/client';
import { createDbClient } from '@/lib/db';
import { completeCheckout, paidInvoice, type CheckoutParams, type CompletedCheckout } from './helpers/fake-stripe-checkout';
import { envValue } from './helpers/dotenv';
import { assertRlsSubjectRole, requireRlsTestUrl, skipOrFailInCi } from './helpers/live-db-role';
import { requireId } from './helpers/teardown-guard';

/**
 * NG-696 — what checkout sends to Stripe must be enough for the webhook to give the plan, the
 * credits and the invoice to the tenant that paid.
 *
 * The contract is tested end to end: the real checkout route makes the parameters, the fake turns
 * them into Stripe objects (`helpers/fake-stripe-checkout.ts`), and signed webhooks carry those
 * back through the real route to the real database. No test writes a tenant or a plan on a
 * subscription by hand unless the wrong value is the point.
 */

const SUITE = 'ng-696-checkout-subscription-tenant.live';
const ADMIN_URL = envValue('DATABASE_URL');
const RUN = `ng696-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`;
const BUYER = `${RUN}-buyer`;
const OTHER = `${RUN}-other`;

const state = vi.hoisted(() => {
  process.env.STRIPE_WEBHOOK_SECRET = 'whsec_ng696_test';
  // Shaped like a live key so checkout builds its Stripe client; the client below is a fake.
  process.env.STRIPE_SECRET_KEY = 'sk_test_unit_ng696';
  return {
    rls: undefined as PrismaClient | undefined,
    tenantId: '',
    sent: [] as unknown[],
    account: new Map<string, unknown>(),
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
    user: { id: 'ng696-user', email: 'owner@example.com' },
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
        retrieve: async (id: string) => {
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

/** Goes through the real checkout and returns what Stripe then holds. */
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
    secret: 'whsec_ng696_test',
  });
  const response = await webhookPost(
    new Request('http://localhost/api/webhooks/stripe', { method: 'POST', body: payload, headers: { 'stripe-signature': signature } })
  );
  return response.status;
}
const completed = (session: Stripe.Checkout.Session, at = 0) => deliver('checkout.session.completed', session, NOW_S + at);
const updated = (sub: Stripe.Subscription, at: number) => deliver('customer.subscription.updated', sub, NOW_S + at);
const paid = (invoice: Stripe.Invoice, at: number) => deliver('invoice.payment_succeeded', invoice, NOW_S + at);

/** Every row a payment may write for one tenant. */
async function written(tenantId: string) {
  const [sub, credits, invoices, payments] = await Promise.all([
    admin!.subscription.findUnique({ where: { tenantId } }),
    admin!.creditLedger.findMany({ where: { tenantId } }),
    admin!.invoice.findMany({ where: { tenantId }, orderBy: { number: 'asc' } }),
    admin!.auditEvent.findMany({ where: { tenantId, type: 'invoice.payment_succeeded' }, orderBy: { createdAt: 'asc' } }),
  ]);
  return {
    subscription: sub && { plan: sub.planId, status: sub.status, id: sub.providerSubId },
    grants: credits.map((row) => row.delta),
    invoices: invoices.map((row) => row.paymentRef),
    payments: payments.map((row) => row.target),
  };
}
const NOTHING = { subscription: null, grants: [], invoices: [], payments: [] };

const alertsFor = (subscriptionId: string) =>
  admin!.systemAlert.findMany({ where: { source: 'stripe-webhook', meta: { path: ['stripeSubscriptionId'], equals: subscriptionId } } });

async function wipeRows(): Promise<void> {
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
async function wipeAlerts(): Promise<void> {
  for (const id of state.account.keys()) {
    await admin!.systemAlert.deleteMany({
      where: { source: 'stripe-webhook', meta: { path: ['stripeSubscriptionId'], equals: requireId(id, 'subscriptionId') } },
    });
  }
}

describe.skipIf(!reachable)('checkout to webhook (live, NG-696)', () => {
  beforeAll(async () => {
    for (const id of [BUYER, OTHER]) {
      await admin!.tenant.create({ data: { id, name: id, slug: id, country: 'TR' } });
    }
    await admin!.tenantBillingIdentity.create({
      data: {
        tenantId: BUYER,
        buyerName: 'NG-696 Test A.Ş.',
        buyerVknTckn: '2840958172',
        buyerTaxOffice: 'Test V.D.',
        buyerAddress: 'Test Sokak 1',
        buyerCity: 'Ankara',
        buyerCountry: 'Türkiye',
      },
    });
  });

  beforeEach(async () => {
    await wipeRows();
    await wipeAlerts();
    state.account.clear();
    state.sent = [];
  });

  afterAll(async () => {
    await wipeRows();
    await wipeAlerts();
    await admin!.tenant.deleteMany({ where: { id: { in: [requireId(BUYER, 'id'), requireId(OTHER, 'id')] } } });
    await Promise.all([admin?.$disconnect(), rls?.$disconnect()]);
  });

  describe('the buyer gets what was paid for', () => {
    it.each([
      ['basic', 'monthly'],
      ['pro', 'monthly'],
      ['pro', 'yearly'],
      ['ultra', 'monthly'],
    ] as const)('%s, %s: plan and credits', async (planId, billingCycle) => {
      const { aiCreditsMonthly } = await admin!.plan.findUniqueOrThrow({ where: { id: planId } });
      const { session, subscription } = await buy(BUYER, { sku: `plan-${planId}`, billingCycle });

      expect(await completed(session)).toBe(200);

      expect(await written(BUYER)).toEqual({
        ...NOTHING,
        subscription: { plan: planId, status: 'ACTIVE', id: subscription.id },
        grants: [aiCreditsMonthly],
      });
      expect(await written(OTHER)).toEqual(NOTHING);
    });

    it('purchase, renewal and cancellation, with an invoice for each payment', async () => {
      const { session, subscription } = await buy(BUYER);
      const [first, second] = [paidInvoice(subscription), paidInvoice(subscription)];

      // Stripe does not promise an order: the first invoice may arrive before the session.
      expect(await paid(first, 0)).toBe(200);
      expect(await completed(session, 1)).toBe(200);
      expect(await updated(subscription, 100)).toBe(200);
      expect(await paid(second, 101)).toBe(200);
      expect(await written(BUYER)).toMatchObject({
        subscription: { plan: 'pro', status: 'ACTIVE', id: subscription.id },
        invoices: [first.id, second.id],
        payments: [first.id, second.id],
      });

      const canceled = { ...subscription, status: 'canceled' as const };
      state.account.set(subscription.id, canceled);
      expect(await deliver('customer.subscription.deleted', canceled, NOW_S + 200)).toBe(200);
      expect((await written(BUYER)).subscription).toMatchObject({ status: 'CANCELED' });
      expect(await written(OTHER)).toEqual(NOTHING);
    });

    it('an invoice in the older shape, with `subscription` at the top, is recorded too', async () => {
      const { subscription } = await buy(BUYER);
      const invoice = { ...paidInvoice(subscription), parent: null, subscription: subscription.id };
      expect(await paid(invoice as unknown as Stripe.Invoice, 0)).toBe(200);
      expect((await written(BUYER)).payments).toEqual([invoice.id]);
    });

    it('a plan changed in Stripe to a catalogue price wins over the plan noted at checkout', async () => {
      const price = `price-${RUN}`;
      const planId = `plan-${RUN}`;
      await admin!.plan.create({
        data: { id: planId, name: planId, monthlyCents: 100, yearlyCents: 1000, currency: 'USD', seats: 1, workspaces: 1, aiCreditsMonthly: 1, modules: [], visibility: 'private', stripePriceMonthly: price },
      });
      try {
        const { session, subscription } = await buy(BUYER);
        await completed(session);
        const changed = structuredClone(subscription);
        changed.items.data[0]!.price.id = price;
        expect(await updated(changed, 100)).toBe(200);
        expect((await written(BUYER)).subscription).toMatchObject({ plan: planId });
      } finally {
        await admin!.subscription.deleteMany({ where: { tenantId: BUYER } });
        await admin!.plan.deleteMany({ where: { id: requireId(planId, 'planId') } });
      }
    });
  });

  describe('a payment that does not say clearly who paid is refused', () => {
    /** Nothing written, an error answer so Stripe delivers again, and one alert however often it does. */
    async function expectRefused(done: CompletedCheckout) {
      expect(await completed(done.session)).toBe(500);
      expect(await completed(done.session)).toBe(500);
      expect(await written(BUYER)).toEqual(NOTHING);
      expect(await written(OTHER)).toEqual(NOTHING);
      const alerts = await alertsFor(done.subscription.id);
      expect(alerts).toHaveLength(1);
      expect(JSON.stringify(alerts)).not.toContain(BUYER);
      expect(JSON.stringify(alerts)).not.toContain(OTHER);
    }

    it('the subscription names another tenant than the session', async () => {
      const done = await buy(BUYER);
      done.subscription.metadata.tenantId = OTHER;
      await expectRefused(done);
    });

    it('the two ids of the session differ', async () => {
      const done = await buy(BUYER);
      done.session.client_reference_id = OTHER;
      await expectRefused(done);
    });

    it('the subscription names no tenant; it is taken once the tenant is added in Stripe', async () => {
      const done = await buy(BUYER);
      done.subscription.metadata = { planId: 'pro' };
      await expectRefused(done);

      done.subscription.metadata.tenantId = BUYER;
      expect(await completed(done.session)).toBe(200);
      expect((await written(BUYER)).subscription).toMatchObject({ plan: 'pro', status: 'ACTIVE' });
    });

    it('a free-text description is not a tenant', async () => {
      const done = await buy(BUYER);
      done.subscription.metadata = {};
      done.subscription.description = BUYER;
      expect(await updated(done.subscription, 0)).toBe(500);
      expect(await deliver('customer.subscription.deleted', done.subscription, NOW_S)).toBe(500);
      expect(await paid(paidInvoice(done.subscription), 0)).toBe(500);
      expect(await written(BUYER)).toEqual(NOTHING);
    });

    it('a second subscription whose tenant was changed in Stripe does not take the row over', async () => {
      // Both payment pages were opened before the first was paid (NG-699: checkout refuses later).
      const first = await buy(BUYER);
      const second = await buy(BUYER, { sku: 'plan-ultra' }, NOW_S + 50);
      await completed(first.session);
      const before = await written(BUYER);
      const atEvent = structuredClone(second.subscription);
      second.subscription.metadata.tenantId = OTHER;

      expect(await updated(atEvent, 60)).toBe(500);
      expect(await written(BUYER)).toEqual(before);
      expect(await written(OTHER)).toEqual(NOTHING);
    });
  });

  describe('what checkout sends', () => {
    it('names the tenant and the plan on the subscription, not only on the session', async () => {
      await buy(BUYER, { sku: 'plan-ultra', billingCycle: 'yearly' });
      const params = state.sent[0] as CheckoutParams;
      const { unit_amount, currency } = params.line_items![0]!.price_data!;
      expect(params.subscription_data).toEqual({
        metadata: {
          tenantId: BUYER,
          planId: 'ultra',
          planAmountMinor: String(unit_amount),
          planCurrency: currency.toUpperCase(),
        },
      });
      expect(params.metadata).toMatchObject({ tenantId: BUYER });
      expect(params.client_reference_id).toBe(BUYER);
    });

    it('sends no subscription data with a one-time licence, which Stripe would refuse', async () => {
      expect((await order(BUYER, [{ sku: 'lifetime-ultra' }])).status).toBe(200);
      const params = state.sent[0] as CheckoutParams;
      expect(params.mode).toBe('payment');
      expect(params).not.toHaveProperty('subscription_data');
    });

    it.each([
      ['two plans', [{ sku: 'plan-basic' }, { sku: 'plan-pro' }]],
      ['a plan and a lifetime licence', [{ sku: 'plan-pro' }, { sku: 'lifetime-ultra' }]],
    ])('refuses %s in one payment: only one of them could be delivered', async (_name, items) => {
      expect((await order(BUYER, items)).status).toBe(400);
      expect(state.sent).toEqual([]);
    });
  });
});
