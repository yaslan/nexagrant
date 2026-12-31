import type Stripe from 'stripe';

/**
 * What Stripe makes of the parameters our checkout sends (NG-696).
 *
 * A test that types `metadata: { tenantId }` on a subscription by hand proves nothing about
 * checkout. Here every object is built from the parameters alone, by Stripe's rules:
 *   - Session `metadata` stays on the Session; only `subscription_data` reaches the subscription;
 *   - each `price_data` line gets a price id nobody has seen before;
 *   - in this API version the period is on the item and the invoice names its subscription under
 *     `parent.subscription_details`.
 */
export type CheckoutParams = Stripe.Checkout.SessionCreateParams;

export interface CompletedCheckout {
  session: Stripe.Checkout.Session;
  subscription: Stripe.Subscription;
}

let seq = 0;
const nextId = (prefix: string) => `${prefix}_ng696_${process.pid}_${Date.now().toString(36)}_${(seq += 1)}`;

const DAY_S = 86_400;

export function completeCheckout(params: CheckoutParams, createdS: number): CompletedCheckout {
  if (params.mode !== 'subscription') throw new Error(`Not a subscription checkout: ${params.mode}`);
  const id = nextId('sub');
  const items = (params.line_items ?? []).map((line) => {
    const data = line.price_data;
    if (!data?.recurring) throw new Error('A subscription line needs recurring price_data');
    return {
      id: nextId('si'),
      object: 'subscription_item',
      quantity: line.quantity,
      current_period_start: createdS,
      current_period_end: createdS + (data.recurring.interval === 'year' ? 365 : 30) * DAY_S,
      price: {
        id: nextId('price'),
        object: 'price',
        product: nextId('prod'),
        unit_amount: data.unit_amount,
        currency: data.currency,
        recurring: { interval: data.recurring.interval, interval_count: 1 },
      },
    };
  });
  const subscription = {
    id,
    object: 'subscription',
    customer: nextId('cus'),
    created: createdS,
    status: 'active',
    description: params.subscription_data?.description ?? null,
    metadata: { ...(params.subscription_data?.metadata || {}) },
    billing_cycle_anchor: createdS,
    cancel_at: null,
    cancel_at_period_end: false,
    items: { object: 'list', data: items },
  } as unknown as Stripe.Subscription;
  const session = {
    id: nextId('cs'),
    object: 'checkout.session',
    mode: params.mode,
    status: 'complete',
    payment_status: 'paid',
    client_reference_id: params.client_reference_id ?? null,
    metadata: { ...(params.metadata || {}) },
    subscription: id,
  } as unknown as Stripe.Checkout.Session;
  return { session, subscription };
}

/** The paid invoice of one period. */
export function paidInvoice(subscription: Stripe.Subscription): Stripe.Invoice {
  const items = subscription.items.data;
  return {
    id: nextId('in'),
    object: 'invoice',
    amount_paid: items.reduce((sum, item) => sum + (item.price.unit_amount ?? 0) * (item.quantity ?? 1), 0),
    currency: items[0]?.price.currency ?? 'usd',
    hosted_invoice_url: 'https://invoice.example.test/i',
    parent: {
      type: 'subscription_details',
      quote_details: null,
      subscription_details: { subscription: subscription.id, metadata: { ...subscription.metadata } },
    },
    // Checkout sends the plan first and the VAT after it.
    lines: {
      object: 'list',
      data: items.map((item, index) => ({
        description: index === 0 ? '1 × Pro' : '1 × KDV / VAT',
        amount: (item.price.unit_amount ?? 0) * (item.quantity ?? 1),
      })),
    },
  } as unknown as Stripe.Invoice;
}
