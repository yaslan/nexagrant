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

/** `subscription_data` of a Checkout Session in subscription mode; Stripe refuses it in others. */
export function checkoutSubscriptionData(tenantId: string, planId: string) {
  return { metadata: { tenantId, planId } } satisfies Stripe.Checkout.SessionCreateParams.SubscriptionData;
}

/**
 * The tenant a subscription belongs to. Throws when it names none: the webhook then answers 500
 * and Stripe delivers again, so adding the tenant in Stripe is enough to recover the payment.
 *
 * `description` is not read. It is free text for the customer, and nothing writes a tenant there.
 */
export function subscriptionTenantId(subscription: Stripe.Subscription): string {
  const tenantId = subscription.metadata?.tenantId;
  if (!tenantId) throw new Error(`Unable to determine tenantId from subscription ${subscription.id}`);
  return tenantId;
}

/** The plan checkout sold, or `null` for a subscription that was not made by it. */
export function checkoutPlanId(subscription: Stripe.Subscription): string | null {
  return subscription.metadata?.planId || null;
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
  if (subscription.metadata?.tenantId === tenantId) return;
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
