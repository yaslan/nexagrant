/**
 * What checkout writes on a Stripe subscription, and how the webhook reads it back (NG-696).
 *
 * Both sides live in this file because they are one contract. Checkout used to put the tenant on
 * the Checkout Session only; Stripe does not copy a Session's `metadata` to the subscription it
 * makes, and the webhook looks at the subscription. A payment was taken and nobody got the plan.
 *
 * The plan is written for the same reason: a `price_data` line makes a new Stripe price on every
 * sale, so the price id of the subscription is in no `Plan` row.
 */
import type Stripe from 'stripe';
import { recordAlert } from '@/lib/observability/system-alert';

/**
 * `subscription_data` of a Checkout Session in subscription mode; Stripe refuses it in others.
 * The price of one unit is noted too, so the plan is told from the VAT line next to it, and a
 * price somebody changed in Stripe is noticed (NG-699).
 */
export function checkoutSubscriptionData(
  tenantId: string,
  planId: string,
  price: { amountMinor: number; currency: string }
) {
  return {
    metadata: {
      tenantId,
      planId,
      planAmountMinor: String(price.amountMinor),
      planCurrency: price.currency.toUpperCase(),
    },
  } satisfies Stripe.Checkout.SessionCreateParams.SubscriptionData;
}

/**
 * The tenant a subscription belongs to. Throws when it names none: the webhook then answers 500
 * and Stripe delivers again, so adding the tenant in Stripe is enough to recover the payment.
 *
 * `description` is not read. It is free text for the customer, and nothing writes a tenant there.
 */
export function subscriptionTenantId(subscription: Stripe.Subscription): string {
  const tenantId = subscription.metadata?.tenantId;
  if (!tenantId) {
    throw new StripeTenantMissing(`Unable to determine tenantId from subscription ${subscription.id}`, subscription.id);
  }
  return tenantId;
}

/** A Stripe object was paid for, and there is no tenant to give it to. */
export class StripeTenantMissing extends Error {
  constructor(message: string, readonly stripeSubscriptionId: string) {
    super(message);
    this.name = 'StripeTenantMissing';
  }
}

/**
 * Raises the alert for a payment without a tenant and lets the error go on, so Stripe delivers
 * again (NG-699). Outside any transaction: the alert has to stay when the work is rolled back.
 * One open alert per subscription, whichever event met it first; it carries the Stripe id only.
 */
export async function alertOnMissingTenant<T>(run: () => Promise<T>): Promise<T> {
  try {
    return await run();
  } catch (error) {
    if (error instanceof StripeTenantMissing) {
      await recordAlert({
        level: 'error',
        source: 'stripe-webhook',
        message: 'A Stripe subscription names no tenant we have; the payment is not recorded',
        meta: { code: 'TENANT_MISSING', stripeSubscriptionId: error.stripeSubscriptionId },
        dedupeKey: `stripe-tenant-missing:${error.stripeSubscriptionId}`,
      });
    }
    throw error;
  }
}

/** The plan checkout sold, or `null` for a subscription that was not made by it. */
export function checkoutPlanId(subscription: Stripe.Subscription): string | null {
  return subscription.metadata?.planId || null;
}

type Item = Stripe.SubscriptionItem;

/** `null` for an item without a readable amount. */
function unitAmount(item: Item): number | null {
  const amount = typeof item.price === 'string' ? null : item.price?.unit_amount;
  return typeof amount === 'number' && amount >= 0 ? amount : null;
}

/** The item that costs what checkout sold the plan for. */
function itemSoldAsPlan(subscription: Stripe.Subscription, items: Item[]): Item | undefined {
  const { planAmountMinor, planCurrency } = subscription.metadata ?? {};
  if (!planAmountMinor || !planCurrency) return undefined;
  return items.find(
    (item) => String(unitAmount(item)) === planAmountMinor && item.price.currency?.toUpperCase() === planCurrency
  );
}

/**
 * The item that is the plan (NG-699). Stripe does not promise an order, and checkout sends the VAT
 * as an item of its own. In turn: the item with a catalogue price of the plan, the one that costs
 * what checkout noted, the dearest one. The last is for sales made before the note: a VAT line is
 * always less than what it is charged on.
 */
export function planItem(
  subscription: Stripe.Subscription,
  cataloguePrices: readonly (string | null | undefined)[],
  addOnItemIds: readonly string[]
): Item | undefined {
  const items = (subscription.items?.data ?? []).filter((item) => !addOnItemIds.includes(item.id));
  const dearest = items.reduce<Item | undefined>(
    (best, item) => (best && (unitAmount(best) ?? -1) >= (unitAmount(item) ?? -1) ? best : item),
    undefined
  );
  return (
    items.find((item) => item.price?.id && cataloguePrices.includes(item.price.id)) ??
    itemSoldAsPlan(subscription, items) ??
    dearest
  );
}

/**
 * Was the price changed in Stripe to one that is neither in the catalogue nor what checkout sold?
 * A sale made before checkout noted the price cannot be told: `false`.
 */
export function soldPriceIsGone(subscription: Stripe.Subscription): boolean {
  return (
    Boolean(subscription.metadata?.planId && subscription.metadata.planAmountMinor) &&
    !itemSoldAsPlan(subscription, subscription.items?.data ?? [])
  );
}

/** The subscription an invoice is for. Older API versions, which an endpoint can be pinned to, have it at the top. */
export function invoiceSubscriptionId(invoice: Stripe.Invoice): string | null {
  const legacy = (invoice as { subscription?: string | Stripe.Subscription | null }).subscription;
  const subscription = invoice.parent?.subscription_details?.subscription ?? legacy;
  return (typeof subscription === 'string' ? subscription : subscription?.id) ?? null;
}

/**
 * Refuses a subscription that does not name `tenantId`: writing it would give one tenant's payment
 * to another. The alert carries the Stripe id only, `SystemAlert` is outside tenant isolation.
 */
export async function assertSubscriptionTenant(subscription: Stripe.Subscription, tenantId: string): Promise<void> {
  if ((await alertOnMissingTenant(async () => subscriptionTenantId(subscription))) === tenantId) return;
  await recordAlert({
    level: 'error',
    source: 'stripe-webhook',
    message: 'A Stripe subscription does not name the tenant that paid; not synced',
    meta: { code: 'TENANT_MISMATCH', stripeSubscriptionId: subscription.id },
    dedupeKey: `stripe-tenant-mismatch:${subscription.id}`,
  });
  throw new Error(`Subscription ${subscription.id} does not name the tenant that paid`);
}

/** Every tenant id on the completed session has to be the subscription's. A session without one says nothing. */
export async function assertSessionTenant(
  session: Stripe.Checkout.Session,
  subscription: Stripe.Subscription
): Promise<void> {
  for (const tenantId of [session.metadata?.tenantId, session.client_reference_id]) {
    if (tenantId) await assertSubscriptionTenant(subscription, tenantId);
  }
}
