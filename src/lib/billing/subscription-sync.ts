import Stripe from 'stripe';
import type { SubStatus } from '@prisma/client';
import { prisma, withTenant, type TenantTx } from '@/lib/db';
import { logger } from '@/lib/logger';
import { getActiveTier } from '@/lib/billing/active-tier';
import { CATALOG_CURRENCY, priceLine, UnknownSkuError } from '@/lib/billing/catalog';
import {
  clearedPriceLock,
  priceLockDefect,
  priceLockOnActivation,
  type PriceLockColumns,
} from '@/lib/billing/price-lock';
import { publishedVersionIdFor } from '@/lib/billing/plan-repository';
import { createInvoiceForPayment } from '@/lib/billing/invoice-writer';
import { lockPilotRow } from '@/lib/billing/pilot';
import { withOwnRouteCloseOnM18Exit } from '@/lib/leads/province-route';
import { stripeSyncBlocker, type StripeSyncBlock } from '@/lib/billing/subscription-owner';
import {
  hasEnded,
  isRunning,
  readFromStripe,
  rowMoved,
  runningSuccessor,
  stripeReader,
  takesOver,
  type OwnedRow,
  type ReadSubscription,
} from '@/lib/billing/stripe-current-subscription';
import {
  alertOnMissingTenant,
  assertSubscriptionTenant,
  checkoutPlanId,
  invoiceSubscriptionId,
  planItem,
  soldPriceIsGone,
  StripeTenantMissing,
  subscriptionTenantId,
} from '@/lib/billing/stripe-metadata';
import { recordAlert } from '@/lib/observability/system-alert';
import { invoiceLinePeriodFallback } from '@/lib/efatura';

const stripe = new Stripe(process.env.STRIPE_SECRET_KEY || 'sk_test_mock');

interface SubscriptionSyncResult {
  tenantId: string;
  planId: string;
  status: string;
  addedAddOns: string[];
  removedAddOns: string[];
  creditsGranted: number;
  error?: string;
  /** Why an event changed nothing (NG-691); set only with `status: 'skipped'`. */
  ignored?: IgnoredReason;
}

/**
 * `ended`: the subscription was cancelled before; Stripe never revives one. `stale`: a newer event
 * is already processed. `not_current`: the tenant is on another subscription.
 */
type IgnoredReason = 'ended' | 'stale' | 'not_current';

/**
 * Maps Stripe subscription status to internal SubStatus enum
 */
function mapStripeStatus(stripeStatus: string): SubStatus {
  switch (stripeStatus) {
    case 'trialing':
      return 'TRIALING';
    case 'active':
      return 'ACTIVE';
    case 'past_due':
      return 'PAST_DUE';
    case 'canceled':
    case 'incomplete_expired': // never paid and over for good; any other status would close checkout
      return 'CANCELED';
    case 'paused':
      return 'PAUSED';
    default:
      return 'PAUSED';
  }
}

/**
 * The Stripe price ids carried by a subscription's items, in Stripe's order.
 * Order is not meaningful: Stripe does not promise that the plan item comes first.
 */
function subscriptionPriceIds(subscription: Stripe.Subscription): string[] {
  return (subscription.items?.data ?? [])
    .map((item) => (typeof item.price === 'string' ? undefined : item.price?.id))
    .filter((id): id is string => Boolean(id));
}

/**
 * Extracts plan ID from Stripe subscription by matching any item's price id to a
 * Plan record. The plan is recognised by its price, not by its position: the plan
 * item is not assumed to be first (TASK-NG-623, item-order independence).
 * A sale made by our checkout is recognised by the plan written on it (NG-696).
 */
export async function extractPlanIdFromSubscription(
  subscription: Stripe.Subscription
): Promise<string> {
  return (await resolvePlan(subscription)).planId;
}

/** The plan, and the row whose catalogue price said so (`null`: the note of checkout, or nothing). */
async function resolvePlan(subscription: Stripe.Subscription) {
  const priceIds = subscriptionPriceIds(subscription);
  if (priceIds.length === 0) {
    return { planId: 'free', catalogued: null }; // Fallback for subscriptions without any priced item
  }

  const catalogued = await prisma.plan.findFirst({
    where: {
      OR: [
        { stripePriceMonthly: { in: priceIds } },
        { stripePriceYearly: { in: priceIds } },
      ],
    },
  });

  // A checkout sale has a price of its own, so no row matches it; checkout noted the plan. A price
  // that does match is newer than that note: the plan was changed in Stripe.
  return { planId: catalogued?.id ?? checkoutPlanId(subscription) ?? 'free', catalogued };
}

/**
 * Extracts add-ons from Stripe subscription items. An item is an add-on when its
 * price is an `AddOnCatalog.stripePriceId`, wherever it sits in Stripe's item list;
 * the plan item never matches the add-on catalogue, so it is skipped by the match
 * itself rather than by position.
 */
export async function extractAddOnsFromSubscription(
  subscription: Stripe.Subscription
): Promise<Array<{ sku: string; quantity: number; itemId: string }>> {
  const addonItems = subscription.items?.data ?? [];
  const priceIds = subscriptionPriceIds(subscription);

  if (priceIds.length === 0) {
    return [];
  }

  const addOnCatalogs = await prisma.addOnCatalog.findMany({
    where: { stripePriceId: { in: priceIds } },
  });

  type CatalogMapEntry = [key: string, value: typeof addOnCatalogs[0]];
  const catalogMap = new Map<string, typeof addOnCatalogs[0]>(
    addOnCatalogs.map(
      (c: typeof addOnCatalogs[0]): CatalogMapEntry => [
        c.stripePriceId as string,
        c,
      ]
    )
  );

  return addonItems
    .map((item) => {
      const priceId = typeof item.price === 'string' ? undefined : item.price?.id;
      if (!priceId) return null;
      const catalog = catalogMap.get(priceId);
      if (!catalog) return null;
      return {
        sku: catalog.sku as string,
        quantity: item.quantity || 1,
        itemId: item.id,
      };
    })
    .filter((a): a is NonNullable<typeof a> => a !== null);
}

/**
 * What one period of this subscription actually costs, for the price lock.
 *
 * Read off the plan's own Stripe item (`planItem`) first: that is the amount Stripe will
 * charge on every renewal, so it is the truth about what the customer joined at
 * rather than a second guess at it. Only when Stripe carries no unit amount
 * (a mocked object in a test, a legacy item) does it fall back to pricing the
 * plan through the catalogue at the campaign that is running.
 */
function chargedAmountForLock(
  item: Stripe.SubscriptionItem | undefined,
  planId: string,
  billingInterval: string
): { amountMinor: number; currency: string } {
  const price = typeof item?.price === 'string' ? null : item?.price;
  if (price && typeof price.unit_amount === 'number' && price.unit_amount >= 0) {
    return {
      amountMinor: price.unit_amount,
      currency: (price.currency ?? CATALOG_CURRENCY).toUpperCase(),
    };
  }

  try {
    const line = priceLine(
      { sku: planId, billingCycle: billingInterval === 'year' ? 'yearly' : 'monthly' },
      getActiveTier()
    );
    return { amountMinor: line.amountMinor, currency: line.currency };
  } catch (error) {
    if (error instanceof UnknownSkuError) {
      // `free` and any retired id are not sellable lines. A subscription on one
      // has no price to keep, so the lock records zero rather than refusing the
      // whole sync over an amount nobody is charged.
      return { amountMinor: 0, currency: CATALOG_CURRENCY };
    }
    throw error;
  }
}

/**
 * The price-lock columns this activation writes, or `null` to leave them alone.
 *
 * `priceLockOnActivation` holds the whole rule and is unit-tested in
 * `price-lock.test.ts`; this only supplies it with the charge and logs the
 * one thing worth hearing about — a lock already in the database that is not
 * whole, which would otherwise quietly re-price the customer at today's
 * campaign.
 */
function priceLockUpdate(
  tenantId: string,
  item: Stripe.SubscriptionItem | undefined,
  existing: ({ status?: string | null } & Partial<PriceLockColumns>) | null,
  planId: string,
  billingInterval: string
): PriceLockColumns | null {
  const defect = priceLockDefect(existing);
  if (defect) {
    // `tenantId` is passed in rather than read off the Stripe metadata again.
    // It used to be `(subscription.metadata?.tenantId as string) ?? ''`, which
    // could log an empty string — a warning naming a tenant that can never be
    // looked up, which is exactly what `assertTenantScope` rejects
    // (`pnpm rls:bypass-check` B2, TASK-MTVSBEO7VX6Y4). The caller has already
    // resolved and validated it; there is one resolution, not two.
    logger.warn('Subscription carries an unusable price lock; it will not be honoured', {
      tenantId,
      defect,
    });
  }

  const decision = priceLockOnActivation({
    existing,
    activeTier: getActiveTier(),
    charged: chargedAmountForLock(item, planId, billingInterval),
    now: new Date(),
  });
  return decision.action === 'write' ? decision.columns : null;
}

/**
 * When this subscription is set to be cancelled, or `null` when it is not (NG-681).
 *
 * `cancel_at` and `cancel_at_period_end` are fields of the subscription; Stripe has no
 * "cancel at period end" for a single item. `cancel_at` is the date itself and is read first.
 * The fallback, for a payload with only the flag, is the end of the period: on the items in the
 * API version this SDK is built for, on the subscription in the older versions a webhook
 * endpoint can still be pinned to. Items with different periods: the latest, so the date never
 * promises an end earlier than the last paid period.
 */
export function scheduledCancelAt(subscription: Stripe.Subscription): Date | null {
  if (typeof subscription.cancel_at === 'number') return new Date(subscription.cancel_at * 1000);
  if (!subscription.cancel_at_period_end) return null;

  const legacy = (subscription as { current_period_end?: unknown }).current_period_end;
  const ends = [...(subscription.items?.data ?? []).map((item) => item.current_period_end), legacy].filter(
    (end): end is number => typeof end === 'number'
  );
  if (ends.length === 0) {
    logger.warn('Subscription cancels at period end but carries no period end; no date recorded', {
      stripeSubscriptionId: subscription.id,
    });
    return null;
  }
  return new Date(Math.max(...ends) * 1000);
}

/** Which webhook wrote a `StripeEventLog` row. */
type WebhookHandler = 'subscription.sync' | 'subscription.cancel' | 'invoice.payment';

/**
 * Has this Stripe event already been handled?
 *
 * Stripe retries a webhook for up to three days, so a redelivery is ordinary
 * traffic and must be a no-op. This is the cheap fast path only: the authority
 * is the UNIQUE constraint on `StripeEventLog.stripeEventId`, claimed as the
 * first statement of the same transaction that writes the money
 * (see {@link claimStripeEvent}).
 *
 * Why it is not an `AuditEvent` lookup any more (ADR-0003, TASK-MTVSBEO7VX6Y4):
 * `AuditEvent.tenantId` is nullable, so the table carries `tenant_or_shared`
 * rather than `tenant_isolation`, and a row that HAS a tenant is neither
 * readable nor writable unless `app.tenant_id` is set to that tenant. Under the
 * BYPASSRLS role the app connects as today that is invisible; under
 * `fabrika_app` the guard read returned nothing and the guard write was refused
 * outright — measured, after the credits had already been granted.
 *
 * Reading it inside `withTenant` is therefore not a detail: it is the only
 * scope in which the row exists. A row belonging to another tenant stays
 * hidden here, which is correct rather than a miss — the claim below still
 * collides on it.
 */
async function stripeEventAlreadyHandled(tenantId: string, eventId: string): Promise<boolean> {
  const seen = await withTenant(tenantId, (tx) =>
    tx.stripeEventLog.findUnique({
      where: { stripeEventId: eventId },
      select: { id: true },
    })
  );
  return seen !== null;
}

/**
 * Claims this Stripe event inside the caller's transaction, or reports that
 * someone else already has.
 *
 * Called as the FIRST statement of the transaction that writes the money, so
 * the key and the money commit together or not at all. Before this change the
 * key was written last and outside the transaction: a crash — or, under
 * `fabrika_app`, an RLS refusal — left the money written and the key missing,
 * and the redelivery granted the monthly allowance a second time.
 *
 * The `false` return is what makes two *simultaneous* deliveries safe, not just
 * a redelivery. Both read no row (READ COMMITTED shows neither the other's
 * uncommitted insert), both try to claim, and Postgres refuses one of them —
 * the gap the old read-then-write guard could not close without a constraint.
 */
async function claimStripeEvent(
  tx: TenantTx,
  tenantId: string,
  eventId: string,
  handler: WebhookHandler,
  stripeSubscriptionId: string,
  eventCreatedAt?: Date
): Promise<boolean> {
  try {
    await tx.stripeEventLog.create({
      data: { tenantId, stripeEventId: eventId, handler, eventCreatedAt },
    });
    return true;
  } catch (error) {
    if (isUniqueViolation(error)) return false;
    // The claim is the first row written for the tenant, so this is where a deleted one shows.
    if ((error as { code?: unknown } | null)?.code === 'P2003') {
      throw new StripeTenantMissing(`Tenant not found: ${tenantId}`, stripeSubscriptionId);
    }
    throw error;
  }
}

/**
 * Has a subscription event newer than this one already been processed for the tenant (NG-681)?
 *
 * Stripe does not deliver in order, and an event carries the subscription as it was when the
 * event was created. Call it after `lockPilotRow`, which makes the tenant's handlers take turns:
 * under READ COMMITTED the event that held the lock before us is then visible here.
 * Same second is not "newer" (Stripe's clock has no finer step); see `eventsOfSameSecond`.
 */
async function newerEventProcessed(
  tx: TenantTx,
  tenantId: string,
  eventCreatedAt: Date | undefined
): Promise<boolean> {
  if (!eventCreatedAt) return false;
  const newer = await tx.stripeEventLog.findFirst({
    where: {
      tenantId,
      handler: { in: ['subscription.sync', 'subscription.cancel'] satisfies WebhookHandler[] },
      eventCreatedAt: { gt: eventCreatedAt },
    },
    select: { id: true },
  });
  return newer !== null;
}

/**
 * How many other subscription events of the same second are processed (NG-699)? With one, nothing
 * says which picture is the later, so the sync asks Stripe for the current one.
 */
async function eventsOfSameSecond(
  tx: TenantTx,
  tenantId: string,
  eventCreatedAt: Date | undefined
): Promise<number> {
  if (!eventCreatedAt) return 0;
  const others = await tx.stripeEventLog.count({
    where: {
      tenantId,
      handler: { in: ['subscription.sync', 'subscription.cancel'] satisfies WebhookHandler[] },
      eventCreatedAt,
    },
  });
  return others - 1; // our own claim is one of them
}

/** Thrown inside a sync's transaction to roll it back and read the subscription from Stripe. */
class SameSecondEvents extends Error {
  constructor(readonly seen: number) {
    super('Another Stripe event of the same second is already processed');
    this.name = 'SameSecondEvents';
  }
}

/** Thrown inside a sync's transaction to roll it back, claim included, over an event that is late. */
class StripeEventIgnored extends Error {
  constructor(readonly reason: IgnoredReason) {
    super(`Stripe event ignored (${reason}).`);
    this.name = 'StripeEventIgnored';
  }
}

/**
 * Says an event was ignored. It is not claimed: Stripe does not send it again after a 200, and a
 * manual resend is judged afresh. Not claiming also keeps another subscription's event time out of
 * the order the current one is checked against (`newerEventProcessed`).
 */
function ignoredResult(
  reason: IgnoredReason,
  context: { tenantId: string; eventId: string; stripeSubscriptionId: string },
  planId: string
): SubscriptionSyncResult {
  logger.warn('Stripe subscription event ignored', { ...context, reason });
  return {
    tenantId: context.tenantId,
    planId,
    status: 'skipped',
    addedAddOns: [],
    removedAddOns: [],
    creditsGranted: 0,
    ignored: reason,
  };
}

/** The row changed between the read the decisions were made on and the lock. */
class SubscriptionRowMoved extends Error {
  constructor() {
    super('Subscription row changed while a Stripe event was being processed');
    this.name = 'SubscriptionRowMoved';
  }
}

/**
 * Runs a handler again when the row moved under it, so plan, ownership and credits are always
 * decided on the row that is written over. After the last attempt the error reaches the webhook,
 * which answers 500, and Stripe delivers again.
 */
async function onSettledRow<T>(run: () => Promise<T>): Promise<T> {
  const attempts = 5;
  for (let attempt = 1; ; attempt += 1) {
    try {
      return await run();
    } catch (error) {
      if (!(error instanceof SubscriptionRowMoved) || attempt === attempts) throw error;
    }
  }
}

/** The columns `rowMoved` and `stripeSyncBlocker` compare, read under the lock. */
const ROW_SELECT = { planId: true, status: true, provider: true, providerSubId: true, trialEndsAt: true } as const;

/**
 * Tells an operator that a tenant pays for two subscriptions (NG-699). Which one should end is a
 * person's decision. One open alert per pair, with the Stripe ids only.
 */
async function reportTwoSubscriptions(a: Stripe.Subscription, b: Stripe.Subscription): Promise<void> {
  const ids = [a.id, b.id].sort();
  await recordAlert({
    level: 'error',
    source: 'stripe-webhook',
    message: 'A tenant has two running Stripe subscriptions and is charged for both',
    meta: { code: 'TWO_SUBSCRIPTIONS', stripeSubscriptionIds: ids },
    dedupeKey: `stripe-two-subscriptions:${ids.join(':')}`,
  });
}

const OVERLAP_EVENT = 'subscription.overlap';

/**
 * Remembers a running subscription that is not the tenant's current one. Its events change
 * nothing, so without this line nobody could find it when the current one ends.
 */
async function rememberOverlap(tenantId: string, stripeSubscriptionId: string): Promise<void> {
  await withTenant(tenantId, async (tx) => {
    const line = { tenantId, type: OVERLAP_EVENT, target: stripeSubscriptionId };
    if (await tx.auditEvent.findFirst({ where: line, select: { id: true } })) return;
    await tx.auditEvent.create({ data: line });
  });
}

/** The tenant's other Stripe subscriptions we have heard of, latest first. */
async function otherSubscriptionIds(tenantId: string, endedId: string): Promise<string[]> {
  const lines = await withTenant(tenantId, (tx) =>
    tx.auditEvent.groupBy({
      by: ['target'],
      where: { tenantId, type: { in: ['subscription.updated', OVERLAP_EVENT] }, target: { not: endedId } },
      _max: { createdAt: true },
      orderBy: { _max: { createdAt: 'desc' } },
      take: 10, // each one is a read from Stripe
    })
  );
  return lines.flatMap((line) => line.target ?? []);
}

/**
 * Was this subscription active here before? Then its first credits are given: a payment that
 * recovers is not a new purchase, and `credits-monthly-grant` gives the months after (NG-699).
 * The audit line covers a subscription that took over an active row and so has no grant.
 */
async function wasActiveBefore(tx: TenantTx, tenantId: string, stripeSubscriptionId: string): Promise<boolean> {
  const granted = await tx.creditLedger.findFirst({
    where: { tenantId, reason: 'monthly_grant', refId: stripeSubscriptionId },
    select: { id: true },
  });
  if (granted) return true;
  const active = await tx.auditEvent.findFirst({
    where: {
      tenantId,
      type: 'subscription.updated',
      target: stripeSubscriptionId,
      data: { path: ['status'], equals: 'ACTIVE' },
    },
    select: { id: true },
  });
  return active !== null;
}

/** Prisma's unique-constraint violation. */
function isUniqueViolation(error: unknown): boolean {
  return (
    typeof error === 'object' &&
    error !== null &&
    (error as { code?: unknown }).code === 'P2002'
  );
}

/**
 * Thrown inside a sync's transaction to roll it back over a row Stripe does not
 * own — a free pilot or an internal plan (`stripeSyncBlocker`).
 */
class SubscriptionProtected extends Error {
  constructor(readonly block: StripeSyncBlock, readonly planId: string) {
    super(`Subscription row is not Stripe's to write (${block}).`);
    this.name = 'SubscriptionProtected';
  }
}

/** The log line for a skipped event, per owner, so an operator knows whose row it was. */
const PROTECTED_LOG: Record<StripeSyncBlock, string> = {
  PILOT_PROTECTED: 'Stripe subscription names a tenant on the free pilot; not synced',
  INTERNAL_PLAN_PROTECTED: 'Stripe subscription names a tenant on an internal plan; not synced',
};

/**
 * Says a Stripe event was skipped over a row Stripe does not own. Nothing
 * replays it: the event is not claimed, but the webhook answers 200, so Stripe
 * does not retry, and a re-delivery is only ever a manual "resend" from the
 * Stripe Dashboard. The defence is upstream — checkout refuses a pilot and an
 * internal-plan tenant — and this is the trace when something got past it.
 *
 * An internal plan also raises a `SystemAlert`: unlike the pilot, it is an
 * ordinary admin action, so a payment arriving over it is the one case an
 * operator must see without reading logs. The alert carries Stripe ids only —
 * `SystemAlert` is outside tenant isolation (system-alert.ts), and the Stripe
 * subscription leads back to the tenant.
 */
async function reportProtected(
  block: StripeSyncBlock,
  context: { tenantId: string; eventId: string; stripeSubscriptionId: string }
): Promise<void> {
  logger.error(PROTECTED_LOG[block], context);
  if (block !== 'INTERNAL_PLAN_PROTECTED') return;
  await recordAlert({
    level: 'error',
    source: 'stripe-webhook',
    message: PROTECTED_LOG[block],
    meta: { code: block, eventId: context.eventId, stripeSubscriptionId: context.stripeSubscriptionId },
  });
}

/**
 * Thrown inside a `withTenant` callback to roll the transaction back when the
 * claim above lost the race. Not an error the caller reports: the outcome is
 * "already processed", which is a successful no-op.
 */
class StripeEventAlreadyClaimed extends Error {
  constructor() {
    super('stripe event already claimed');
    this.name = 'StripeEventAlreadyClaimed';
  }
}

/**
 * Syncs a Stripe subscription to the database, updating Subscription and AddOn records.
 * Handles plan changes, add-on changes, and credit grants.
 * Logs audit events for all changes.
 * Idempotent: using event.id as idempotency key.
 *
 * `eventCreatedAt` is Stripe's `event.created`: an event older than one already processed changes
 * nothing (NG-691). Without it nothing is ordered. Which subscription may write the row is
 * decided in stripe-current-subscription.ts.
 */
export async function syncStripeSubscription(
  subscription: Stripe.Subscription,
  eventId: string,
  eventCreatedAt?: Date,
  read: ReadSubscription = stripeReader(stripe)
): Promise<SubscriptionSyncResult> {
  return alertOnMissingTenant(() => onSettledRow(() => syncOnce(subscription, eventId, eventCreatedAt, { read })));
}

interface SyncRun {
  read: ReadSubscription;
  /** The subscription was read from Stripe after this many other events of the same second. */
  sameSecondSeen?: number;
  /** The current subscription ended and this one carries on. `row` is what that was decided on. */
  successorOf?: { endedId: string; row: OwnedRow };
}

async function syncOnce(
  eventSubscription: Stripe.Subscription,
  eventId: string,
  eventCreatedAt: Date | undefined,
  { read, sameSecondSeen = 0, successorOf }: SyncRun
): Promise<SubscriptionSyncResult> {
  let subscription = eventSubscription;
  // The tenant is resolved before the idempotency check, not after it.
  //
  // It used to be the other way round, because the key was a tenant-less
  // `AuditEvent` lookup. The key now lives in a tenant-scoped table, so the
  // guard needs a tenant to read in — and resolving it first costs nothing:
  // this is pure string handling on the Stripe object, no query (ADR-0003).
  const tenantId = subscriptionTenantId(subscription);

  // Fast path for a redelivery. Not the authority — `claimStripeEvent` in the
  // write transaction below is — just a way to skip the platform reads.
  if (await stripeEventAlreadyHandled(tenantId, eventId)) {
    console.log(`Event ${eventId} already processed; skipping`);
    return {
      tenantId,
      planId: '',
      status: 'skipped',
      addedAddOns: [],
      removedAddOns: [],
      creditsGranted: 0,
    };
  }

  // Verify tenant exists
  const tenant = await prisma.tenant.findUnique({
    where: { id: tenantId },
  });

  if (!tenant) {
    throw new StripeTenantMissing(`Tenant not found: ${tenantId}`, subscription.id);
  }

  // Fetch existing subscription to detect changes.
  //
  // Its own wrapper, not the write transaction below: the version lookup
  // between the two goes through the bare singleton, and holding a transaction
  // across it would take a second pool connection while the first is still
  // held. This read already stood in its own autocommit before this change, so
  // the window between reading it and writing over it is exactly the one that
  // was there yesterday — see the transaction-boundary measurement in
  // docs/agent-results/TASK-MTVRACMDFRGKV-customer-support.md.
  const existingSubscription = await withTenant(tenantId, (tx) =>
    tx.subscription.findUnique({ where: { tenantId } })
  );

  // A free pilot is not Stripe's to overwrite (TASK-MUMABL78X5JLX). Checkout is
  // closed for a pilot tenant, so a Stripe subscription naming one is either a
  // sale that got past that gate or a forged `metadata.tenantId`; both need a
  // person, not an upsert that would turn 90 free days into whatever Stripe
  // says. An internal plan (TASK-MVCH26OXNVLKR) is protected the same way, and
  // checkout is closed for it too. There is no replay: see `reportProtected`.
  const fastBlock = stripeSyncBlocker(existingSubscription);
  if (fastBlock) {
    await reportProtected(fastBlock, {
      tenantId,
      eventId,
      stripeSubscriptionId: subscription.id,
    });
    return {
      tenantId,
      planId: existingSubscription!.planId,
      status: 'skipped',
      addedAddOns: [],
      removedAddOns: [],
      creditsGranted: 0,
      error: fastBlock,
    };
  }

  // NG-691: does this subscription speak for the tenant? Asked before the transaction, because the
  // answer may need Stripe; `rowMoved` below makes sure it still holds under the lock.
  const ownsRow = existingSubscription?.providerSubId === subscription.id;
  const context = { tenantId, eventId, stripeSubscriptionId: subscription.id };
  if (existingSubscription && ownsRow && existingSubscription.status === 'CANCELED') {
    return ignoredResult('ended', context, existingSubscription.planId);
  }
  if (successorOf) {
    if (rowMoved(successorOf.row, existingSubscription)) throw new SubscriptionRowMoved();
  } else if (existingSubscription && !ownsRow) {
    const { incoming, owner } = await readFromStripe(read, subscription.id, existingSubscription);
    const overlaps = isRunning(incoming) && isRunning(owner) && incoming.metadata?.tenantId === tenantId;
    if (overlaps) await reportTwoSubscriptions(incoming, owner);
    if (!takesOver(incoming, owner)) {
      if (overlaps) await rememberOverlap(tenantId, incoming.id);
      return ignoredResult('not_current', context, existingSubscription.planId);
    }
    // Synced as it is now: its earlier events were ignored, so this one may be an old picture.
    await assertSubscriptionTenant(incoming, tenantId);
    subscription = incoming;
  }

  // Extract plan from subscription
  const { planId, catalogued } = await resolvePlan(subscription);

  // Verify plan exists
  const plan = await prisma.plan.findUnique({
    where: { id: planId },
  });

  if (!plan) {
    throw new Error(`Plan not found: ${planId}`);
  }

  // Extract add-ons from subscription
  const incomingAddOns = await extractAddOnsFromSubscription(subscription);

  // The plan's own item says how long the paid period is and what it costs. In the API version this
  // SDK is built for the period is on the item; an endpoint pinned to an older one has it on the
  // subscription.
  const item = planItem(
    subscription,
    [catalogued?.stripePriceMonthly, catalogued?.stripePriceYearly],
    incomingAddOns.map((addOn) => addOn.itemId)
  );
  const periodEnd =
    item?.current_period_end ?? (subscription as { current_period_end?: number }).current_period_end;
  const currentPeriodEnd = typeof periodEnd === 'number' && periodEnd > 0 ? new Date(periodEnd * 1000) : null;

  const cancelAt = scheduledCancelAt(subscription);

  const billingInterval = item?.price?.recurring?.interval === 'year' ? 'year' : 'month';

  // The price the tenant joined at, kept — see src/lib/billing/price-lock.ts.
  // `null` means "leave whatever is there alone", which is what a duplicate
  // event, a renewal and a plan change all get.
  const lockColumns = priceLockUpdate(
    tenantId,
    item,
    existingSubscription,
    planId,
    billingInterval
  );

  // The terms this subscription is entitled from — the version the plan sells
  // right now (TASK-MTSJH8NMAXPRM). `Subscription.planVersionId` had sat unused
  // since the studio's first phase, so `getEntitlements` had nothing to read
  // and fell back to the compiled catalogue for every subscription ever sold.
  //
  // Written on a first sale and on a plan change only. A renewal leaves it
  // alone: moving a tenant between versions is the publish's job, and doing it
  // on renewal would quietly re-term whoever happened to pay that day. `null`
  // (a plan with no published version) also leaves it alone, so a purchase is
  // never lost to an unpublished plan — the catalogue answers as before.
  const planChanged = !existingSubscription || existingSubscription.planId !== planId;
  const versionId = planChanged ? await publishedVersionIdFor(planId) : null;
  const versionColumn = versionId ? { planVersionId: versionId } : {};

  // Which modules the new plan no longer carries.
  //
  // Read here rather than inside the transaction below: `Plan` is a platform
  // table reached through the bare singleton, and asking for it while a tenant
  // transaction holds a pool connection needs a second one. At the pool size
  // this app runs (pg default, max=10) that is how a burst of webhooks
  // deadlocks itself rather than merely queueing.
  const modulesToTurnOff: string[] = [];
  if (existingSubscription && existingSubscription.planId !== planId) {
    const oldPlan = await prisma.plan.findUnique({
      where: { id: existingSubscription.planId },
    });

    if (oldPlan) {
      const oldModules = new Set(oldPlan.modules);
      const newModules = new Set(plan.modules);

      for (const moduleId of oldModules) {
        const moduleIdStr = moduleId as string;
        if (!newModules.has(moduleIdStr)) {
          modulesToTurnOff.push(moduleIdStr);
        }
      }
    }
  }

  // Every tenant-scoped write this handler makes, in one wrapper.
  //
  // `withTenant` sets `app.tenant_id` for the transaction it opens, which is
  // what the RLS policies read; before this change these queries ran on the
  // bare client and were tenant-safe only because each `where` happened to
  // carry `tenantId` by hand (TASK-MTSZ0AL4QP2CT §3.3).
  //
  // One wrapper rather than eleven: eleven would mean eleven `set_config`
  // round-trips for one webhook, and it would leave the subscription row, the
  // add-on rows and the credit grant able to land separately — the state a
  // half-applied plan change leaves behind. Nothing inside reaches the bare
  // singleton, so the transaction never waits on a second connection.
  //
  // The idempotency key is claimed as the FIRST statement in here and the audit
  // row is written as the last, both inside this transaction (ADR-0003). Before
  // this change the key was written after the transaction had committed, on the
  // bare client: a crash — or, under `fabrika_app`, an RLS refusal on a table
  // whose policy the bare client cannot satisfy — left the money written and
  // the key missing, and Stripe's redelivery then granted the monthly allowance
  // again. There is no longer an order of events that produces that state.
  const outcome = await withTenant(tenantId, async (tx) => {
    if (!(await claimStripeEvent(tx, tenantId, eventId, 'subscription.sync', subscription.id, eventCreatedAt))) {
      // A concurrent delivery of the same event committed the claim while this
      // one was in flight. Roll back rather than write over its work.
      throw new StripeEventAlreadyClaimed();
    }

    // The pilot guard above is a fast path read in its own autocommit; this is
    // the authority (review Ö-4). Under the pilot lock and in the transaction
    // that writes, so a grant cannot land between the check and the upsert.
    // Throwing rolls the claim back too, as on the cancellation path.
    await lockPilotRow(tx, tenantId);
    const current = await tx.subscription.findUnique({ where: { tenantId }, select: ROW_SELECT });
    const block = stripeSyncBlocker(current);
    if (block) throw new SubscriptionProtected(block, current!.planId);
    if (rowMoved(existingSubscription, current)) throw new SubscriptionRowMoved();

    // A subscription that just took the row over was read from Stripe a moment ago, so it is newer
    // than anything processed, whatever its event says.
    if (ownsRow) {
      if (await newerEventProcessed(tx, tenantId, eventCreatedAt)) throw new StripeEventIgnored('stale');
      const sameSecond = await eventsOfSameSecond(tx, tenantId, eventCreatedAt);
      if (sameSecond > sameSecondSeen) throw new SameSecondEvents(sameSecond);
    }

    await tx.subscription.upsert({
      where: { tenantId },
      create: {
        tenantId,
        planId,
        status: mapStripeStatus(subscription.status),
        billingInterval,
        provider: 'stripe',
        providerCustomerId: subscription.customer as string,
        providerSubId: subscription.id,
        currentPeriodEnd,
        ...versionColumn,
        ...(lockColumns ?? {}),
      },
      update: {
        planId,
        status: mapStripeStatus(subscription.status),
        billingInterval,
        provider: 'stripe',
        providerCustomerId: subscription.customer as string,
        providerSubId: subscription.id,
        currentPeriodEnd,
        ...versionColumn,
        ...(lockColumns ?? {}),
      },
    });

    // Sync add-ons
    const added: string[] = [];
    const removed: string[] = [];

    // Get current active add-ons
    const currentAddOns = await tx.addOn.findMany({
      where: { tenantId, endedAt: null },
    });

    const currentAddOnSkus = new Set(
      currentAddOns.map((a: typeof currentAddOns[0]) => a.sku)
    );
    const incomingAddOnSkus = new Set(incomingAddOns.map((a) => a.sku));

    // Find removed add-ons
    for (const sku of currentAddOnSkus) {
      const skuStr = sku as string;
      if (!incomingAddOnSkus.has(skuStr)) {
        removed.push(skuStr);
        // Mark as ended
        await tx.addOn.updateMany({
          where: { tenantId, sku: skuStr, endedAt: null },
          data: { endedAt: new Date() },
        });
      }
    }

    // Add new add-ons or update existing ones
    for (const addon of incomingAddOns) {
      const existing = await tx.addOn.findFirst({
        where: { tenantId, sku: addon.sku, endedAt: null },
      });

      if (!existing) {
        added.push(addon.sku);
        await tx.addOn.create({
          data: {
            tenantId,
            sku: addon.sku,
            quantity: addon.quantity,
            providerItemId: addon.itemId,
          },
        });
      } else if (existing.quantity !== addon.quantity) {
        // Update quantity if changed.
        //
        // `updateMany` with the tenant in the predicate rather than
        // `update({ where: { id } })`: the id came from the `findFirst`
        // three lines up, inside this same transaction and already filtered
        // by `tenantId`, so the row count is always 1 and nothing observable
        // changes — but the tenant now travels with the write as well as
        // with the read, which is what the rest of this file already does.
        await tx.addOn.updateMany({
          where: { id: existing.id, tenantId },
          data: { quantity: addon.quantity },
        });
      }
    }

    // NG-681: the scheduled cancellation, on every live row, because Stripe schedules it on the
    // whole subscription. `null` clears a cancellation that was taken back. Information only:
    // `endedAt` is not touched, so access lasts until Stripe ends the subscription.
    await tx.addOn.updateMany({
      where: { tenantId, endedAt: null },
      data: { cancelAt },
    });

    // The first credits: on a first purchase, and on buying again after the last one ended. The
    // months after are given by `credits-monthly-grant`, so a subscription gets this once.
    let granted = 0;
    if (
      subscription.status === 'active' &&
      !successorOf &&
      existingSubscription?.status !== 'ACTIVE' &&
      !(existingSubscription && (await wasActiveBefore(tx, tenantId, subscription.id)))
    ) {
      granted = plan.aiCreditsMonthly;
      await tx.creditLedger.create({
        data: {
          tenantId,
          delta: granted,
          reason: 'monthly_grant',
          refId: subscription.id,
        },
      });
    }

    // Handle downgrade: modules the new plan no longer carries are turned off.
    // NG-222: M18 among them closes the tenant's province routes in this transaction.
    await withOwnRouteCloseOnM18Exit(tx, modulesToTurnOff, { kind: 'billing' }, async () => {
      for (const moduleId of modulesToTurnOff) {
        await tx.moduleState.upsert({
          where: { tenantId_moduleId: { tenantId, moduleId } },
          create: { tenantId, moduleId, status: 'OFF' },
          update: { status: 'OFF' },
        });
      }
    });

    // The audit trail, written here rather than after the commit. It is no
    // longer the idempotency key — `StripeEventLog` is — but it still has to
    // land under the tenant it belongs to, which is the only scope in which
    // `AuditEvent`'s `tenant_or_shared` policy will accept it.
    await tx.auditEvent.create({
      data: {
        tenantId,
        type: 'subscription.updated',
        target: subscription.id,
        data: {
          stripeEventId: eventId,
          planId,
          status: mapStripeStatus(subscription.status),
          addedAddOns: added,
          removedAddOns: removed,
          creditsGranted: granted,
          cancelAt: cancelAt?.toISOString() ?? null,
          planChanged: existingSubscription?.planId !== planId,
          ...(successorOf ? { successorOf: successorOf.endedId } : {}),
          // The lock is a column, not a table, so this is where its history lives:
          // "what rate did we lock, and when" stays answerable after an upgrade or
          // a cancellation has overwritten the column.
          priceLock: lockColumns
            ? {
                tierCode: lockColumns.lockedTierCode,
                percentOff: lockColumns.lockedPercentOff,
                amountMinor: lockColumns.lockedAmountMinor,
                currency: lockColumns.lockedCurrency,
                lockedAt: lockColumns.priceLockedAt?.toISOString() ?? null,
              }
            : 'unchanged',
        },
      },
    });

    return { addedAddOns: added, removedAddOns: removed, creditsGranted: granted };
  }).catch((error: unknown) => {
    if (error instanceof StripeEventAlreadyClaimed) return null;
    if (error instanceof SameSecondEvents) return error;
    if (error instanceof StripeEventIgnored) {
      return ignoredResult(error.reason, context, existingSubscription!.planId);
    }
    if (error instanceof SubscriptionProtected) return { block: error.block, planId: error.planId };
    throw error;
  });

  if (outcome instanceof SameSecondEvents) {
    const now = await read(subscription.id);
    await assertSubscriptionTenant(now, tenantId);
    // Its deletion event is on the way, and that one closes the row.
    if (hasEnded(now)) return ignoredResult('ended', context, existingSubscription!.planId);
    return syncOnce(now, eventId, eventCreatedAt, { read, sameSecondSeen: outcome.seen });
  }

  if (outcome !== null && typeof outcome === 'object' && 'block' in outcome) {
    await reportProtected(outcome.block, {
      tenantId,
      eventId,
      stripeSubscriptionId: subscription.id,
    });
    return {
      tenantId,
      planId: outcome.planId,
      status: 'skipped',
      addedAddOns: [],
      removedAddOns: [],
      creditsGranted: 0,
      error: outcome.block,
    };
  }

  if (outcome !== null && 'status' in outcome) return outcome;

  // `null` means the claim lost the race; the delivery that won it did the work.
  if (outcome === null) {
    console.log(`Event ${eventId} claimed concurrently; skipping`);
    return {
      tenantId,
      planId: '',
      status: 'skipped',
      addedAddOns: [],
      removedAddOns: [],
      creditsGranted: 0,
    };
  }

  if (!catalogued && soldPriceIsGone(subscription)) {
    await recordAlert({
      level: 'error',
      source: 'stripe-webhook',
      message: 'A Stripe subscription has a price that is not in the plan catalogue; the plan sold at checkout is kept',
      meta: { code: 'PLAN_PRICE_UNKNOWN', stripeSubscriptionId: subscription.id },
      dedupeKey: `stripe-plan-price-unknown:${subscription.id}`,
    });
  }

  return {
    tenantId,
    planId,
    status: mapStripeStatus(subscription.status),
    addedAddOns: outcome.addedAddOns,
    removedAddOns: outcome.removedAddOns,
    creditsGranted: outcome.creditsGranted,
  };
}

/**
 * Handles subscription deletion by downgrading to free plan.
 *
 * The end of a subscription is final, so it is not checked for being late. It counts only when the
 * tenant has no other running subscription on its row (NG-691). When an older one is still paid,
 * the tenant moves to that one instead of the free plan (NG-699).
 */
export async function handleSubscriptionCancellation(
  subscription: Stripe.Subscription,
  eventId: string,
  eventCreatedAt?: Date
): Promise<SubscriptionSyncResult> {
  const read = stripeReader(stripe);
  return alertOnMissingTenant(() => onSettledRow(() => cancelOnce(subscription, eventId, eventCreatedAt, read)));
}

async function cancelOnce(
  subscription: Stripe.Subscription,
  eventId: string,
  eventCreatedAt: Date | undefined,
  read: ReadSubscription
): Promise<SubscriptionSyncResult> {
  const tenantId = subscriptionTenantId(subscription);

  // Check idempotency — fast path only; the claim inside the transaction below
  // is the authority (ADR-0003).
  if (await stripeEventAlreadyHandled(tenantId, eventId)) {
    return {
      tenantId,
      planId: 'free',
      status: 'skipped',
      addedAddOns: [],
      removedAddOns: [],
      creditsGranted: 0,
    };
  }

  const existing = await withTenant(tenantId, (tx) =>
    tx.subscription.findUnique({ where: { tenantId }, select: ROW_SELECT })
  );
  if (existing && !stripeSyncBlocker(existing)) {
    if (await runsOnAnother(read, subscription.id, existing)) {
      return ignoredResult(
        'not_current',
        { tenantId, eventId, stripeSubscriptionId: subscription.id },
        existing.planId
      );
    }
    const candidates = await otherSubscriptionIds(tenantId, subscription.id);
    const successor = await runningSuccessor(read, tenantId, candidates);
    if (successor) {
      return syncOnce(successor, eventId, eventCreatedAt, {
        read,
        successorOf: { endedId: subscription.id, row: existing },
      });
    }
  }

  // The free plan and the module catalogue are platform tables — no tenant
  // column, no RLS policy — and they are read here, before the wrapper, so the
  // tenant transaction below never has to reach for a second pool connection
  // while holding one. They were read after the subscription update before this
  // change; a lookup that throws still throws, and these two reads write
  // nothing, so the only difference is that a cancellation which fails on a
  // missing subscription row now costs two harmless SELECTs first.
  const freePlan = await prisma.plan.findUnique({
    where: { id: 'free' },
  });

  const modulesToTurnOff: string[] = [];
  if (freePlan) {
    const freeModules = new Set(freePlan.modules);
    const allModules = await prisma.moduleCatalog.findMany();

    for (const moduleCatalog of allModules) {
      if (!freeModules.has(moduleCatalog.id)) {
        modulesToTurnOff.push(moduleCatalog.id);
      }
    }
  }

  // Every tenant-scoped write of a cancellation, in one wrapper — see the note
  // on the same wrapper in `syncStripeSubscription`. The idempotency claim and
  // the audit row are inside it now, so a cancellation that lands leaves its
  // key behind and a cancellation that fails leaves nothing at all.
  const claimed = await withTenant(tenantId, async (tx) => {
    if (!(await claimStripeEvent(tx, tenantId, eventId, 'subscription.cancel', subscription.id, eventCreatedAt))) {
      throw new StripeEventAlreadyClaimed();
    }

    // The same guard as in `syncStripeSubscription`: a Stripe cancellation must
    // not cancel a free pilot it never sold. Read in this transaction under the
    // pilot lock, so no grant can land between the check and the update;
    // throwing rolls the claim back too, so nothing is recorded as processed
    // (there is still no replay — see `reportProtected`).
    await lockPilotRow(tx, tenantId);
    const current = await tx.subscription.findUnique({ where: { tenantId }, select: ROW_SELECT });
    const block = stripeSyncBlocker(current);
    if (block) throw new SubscriptionProtected(block, current!.planId);
    if (rowMoved(existing, current)) throw new SubscriptionRowMoved();

    // Update subscription status, and drop the price lock with it: the locked
    // rate belongs to the subscription that just ended, not to the tenant. Coming
    // back means joining again, at whatever campaign is running then — which is
    // what `priceLockOnActivation` does with a CANCELED row.
    await tx.subscription.update({
      where: { tenantId },
      data: { status: 'CANCELED', ...clearedPriceLock() },
    });

    // End all add-ons
    await tx.addOn.updateMany({
      where: { tenantId, endedAt: null },
      data: { endedAt: new Date() },
    });

    // Turn off non-free modules.
    // NG-222: M18 among them closes the tenant's province routes in this transaction.
    await withOwnRouteCloseOnM18Exit(tx, modulesToTurnOff, { kind: 'billing' }, async () => {
      for (const moduleId of modulesToTurnOff) {
        await tx.moduleState.upsert({
          where: { tenantId_moduleId: { tenantId, moduleId } },
          create: { tenantId, moduleId, status: 'OFF' },
          update: { status: 'OFF' },
        });
      }
    });

    await tx.auditEvent.create({
      data: {
        tenantId,
        type: 'subscription.canceled',
        target: subscription.id,
        data: {
          stripeEventId: eventId,
          reason: subscription.cancellation_details?.reason || 'user_requested',
          priceLock: 'cleared',
        },
      },
    });

    return true;
  }).catch((error: unknown) => {
    if (error instanceof StripeEventAlreadyClaimed) return false;
    if (error instanceof SubscriptionProtected) return { block: error.block, planId: error.planId };
    throw error;
  });

  if (claimed !== null && typeof claimed === 'object' && 'block' in claimed) {
    await reportProtected(claimed.block, {
      tenantId,
      eventId,
      stripeSubscriptionId: subscription.id,
    });
    return {
      tenantId,
      planId: claimed.planId,
      status: 'skipped',
      addedAddOns: [],
      removedAddOns: [],
      creditsGranted: 0,
      error: claimed.block,
    };
  }

  if (!claimed) {
    return {
      tenantId,
      planId: 'free',
      status: 'skipped',
      addedAddOns: [],
      removedAddOns: [],
      creditsGranted: 0,
    };
  }

  return {
    tenantId,
    planId: 'free',
    status: 'CANCELED',
    addedAddOns: [],
    removedAddOns: [],
    creditsGranted: 0,
  };
}

/**
 * Is the tenant's live row held by a subscription other than the one that ended? A row without a
 * provider id says nothing, so the deletion applies to it, as it always did.
 */
async function runsOnAnother(read: ReadSubscription, endedId: string, row: OwnedRow): Promise<boolean> {
  if (!row.providerSubId || row.providerSubId === endedId || row.status === 'CANCELED') return false;
  if (row.provider !== 'stripe') return true; // sold by iyzico: no Stripe event ends it
  return isRunning((await readFromStripe(read, endedId, row)).owner);
}

/**
 * Logs successful invoice payment to audit trail
 */
export async function logInvoicePayment(
  invoice: Stripe.Invoice,
  eventId: string
): Promise<void> {
  const subscriptionId = invoiceSubscriptionId(invoice);
  if (!subscriptionId) {
    return;
  }

  const subscription = await stripeReader(stripe)(subscriptionId);
  await alertOnMissingTenant(() => recordInvoicePayment(invoice, eventId, subscription));
}

async function recordInvoicePayment(
  invoice: Stripe.Invoice,
  eventId: string,
  subscription: Stripe.Subscription
): Promise<void> {
  const tenantId = subscriptionTenantId(subscription);

  // Check idempotency — fast path; the claim inside the transaction is the
  // authority (ADR-0003).
  if (await stripeEventAlreadyHandled(tenantId, eventId)) {
    return;
  }

  // The claim and the audit row, together or not at all.
  //
  // The invoice document is deliberately NOT in here — see the comment on
  // `createInvoiceForPayment` below. It carries its own idempotency
  // (`Invoice.paymentRef` is unique per tenant), so it does not need this
  // transaction to be safe, and putting it inside would take a second pool
  // connection while this one is held (it fetches a TCMB rate over the network
  // and writes SystemAlert rows through the bare singleton).
  const claimed = await withTenant(tenantId, async (tx) => {
    if (!(await claimStripeEvent(tx, tenantId, eventId, 'invoice.payment', subscription.id))) {
      throw new StripeEventAlreadyClaimed();
    }

    await tx.auditEvent.create({
      data: {
        tenantId,
        type: 'invoice.payment_succeeded',
        target: invoice.id,
        data: {
          stripeEventId: eventId,
          amountCents: invoice.amount_paid,
          currency: invoice.currency,
          url: invoice.hosted_invoice_url,
        },
      },
    });

    return true;
  }).catch((error: unknown) => {
    if (error instanceof StripeEventAlreadyClaimed) return false;
    throw error;
  });

  if (!claimed) {
    return;
  }

  // The invoice document FonBridge issues for this payment, shared with the
  // iyzico path (TASK-MTSWL8ADKZKDM). Stripe's own hosted invoice is a receipt
  // from Stripe; it is not a Turkish e-Fatura and cannot be filed with GİB.
  //
  // Deliberately outside the audit write and never allowed to throw upward: a
  // payment that succeeded must stay recorded even if no invoice can be issued
  // for it. `createInvoiceForPayment` reports that case as `skipped` with a
  // SystemAlert; a genuine database failure is caught here so a webhook Stripe
  // will retry does not replay the whole subscription sync for it.
  //
  // Idempotency here rests on `Invoice.paymentRef` being unique per tenant as
  // well as on the `StripeEventLog` claim above: the claim stops a redelivery
  // before this line, and the constraint stops a payment reaching the writer
  // twice by any other route.
  //
  // Unchanged by ADR-0003 and worth stating plainly: because the claim commits
  // first, an invoice that cannot be issued is not retried by the redelivery.
  // That was already true when the audit row played the key's part, and the
  // `catch` below plus the writer's own SystemAlert are what make it visible.
  try {
    // The language the fallback line is written in, when Stripe sends no
    // description of its own. `Tenant.locale` is the only place this is recorded:
    // a Stripe webhook carries no user and no request, so there is no
    // Accept-Language and no next-intl context to inherit here.
    //
    // Read inside the `try` on purpose: this is a second database round-trip on a
    // path whose whole point is that a database failure must not fail a payment
    // that already succeeded. Outside it, a tenant lookup that threw would replay
    // the webhook Stripe retries — the exact thing the catch below exists to stop.
    // Read after the idempotency guard, so a redelivered event does not pay for it.
    // Invoice is issued inside a transaction to ensure the advisory lock on
    // the invoice number remains held until commit. Outside a transaction,
    // pg_advisory_xact_lock releases when the query ends, allowing concurrent
    // payments for the same tenant to collide on invoice numbers.
    await prisma.$transaction(async (tx) => {
      const tenant = await tx.tenant.findUnique({
        where: { id: tenantId },
        select: { locale: true },
      });

      await createInvoiceForPayment(
        tx,
        {
          tenantId,
          paymentRef: invoice.id ?? eventId,
          amountMinor: invoice.amount_paid,
          currency: invoice.currency.toUpperCase(),
          description: invoiceLineDescription(invoice, tenant?.locale ?? null),
          paidAt: new Date(),
          provider: 'stripe',
        }
        // No third argument: the VAT rate is no longer a server setting. It comes
        // from the buyer's country inside the writer (boss decision 2026-09-08).
      );
    });
  } catch (error) {
    console.error(
      `[logInvoicePayment] invoice not issued for ${invoice.id}: ${
        error instanceof Error ? error.message : 'unknown error'
      }`
    );
  }
}

/**
 * What the invoice line should say this payment bought.
 *
 * Taken from the description Stripe already carries on the dearest line, because
 * that is the wording the customer saw at checkout. The dearest, not the first: the
 * VAT is a line of its own and Stripe promises no order (NG-699). When Stripe sends no
 * description the line falls back to naming the period rather than inventing a
 * plan name — the invoice may be vague about the product, never wrong about it.
 *
 * That fallback is printed onto a document the customer downloads, so it is
 * catalogued in both languages like any other user-visible sentence (CLAUDE.md
 * rule 8) and carries `{brand}` rather than the product name as a literal.
 *
 * The description Stripe itself sends is passed through untranslated on purpose:
 * it is the wording the buyer accepted at checkout, and restating a line the
 * customer agreed to in words we chose would make the invoice disagree with the
 * sale. Only the sentence we author is ours to translate.
 */
function invoiceLineDescription(invoice: Stripe.Invoice, locale: string | null): string {
  const lines = invoice.lines?.data ?? [];
  const dearest = lines.reduce((best, line) => ((line.amount ?? 0) > (best?.amount ?? 0) ? line : best), lines[0]);
  return dearest?.description?.trim() || invoiceLinePeriodFallback(locale);
}
