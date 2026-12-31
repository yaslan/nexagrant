/**
 * Which Stripe subscription a tenant is on, when more than one names it (NG-691).
 *
 * A tenant has one `Subscription` row, and `providerSubId` says whose it is. Stripe can send
 * events for another subscription of the same tenant: an older one that still runs after a second
 * purchase, or one that ended. Only the current one may write the row.
 *
 * An event of the row's own subscription needs no question to Stripe. For any other, both are read
 * from Stripe: the event carries the subscription as it was, and the row does not keep `created`.
 * A failed read throws: the webhook answers 500, nothing is claimed, and Stripe delivers again.
 */
import type Stripe from 'stripe';

type StripeFacts = Pick<Stripe.Subscription, 'id' | 'status' | 'created'>;

/** Ended for good: Stripe never makes such a subscription active again. */
const ENDED: readonly string[] = ['canceled', 'incomplete_expired'];

/**
 * May `incoming` become the tenant's subscription? `owner` is the one on the row, `null` when the
 * row has none that still runs.
 *
 * An ended subscription never does. Over a running owner only a later purchase that is paid (or in
 * its trial) does; an owner whose first payment never went through is not running.
 */
export function takesOver(incoming: StripeFacts, owner: StripeFacts | null): boolean {
  if (ENDED.includes(incoming.status)) return false;
  if (!isRunning(owner)) return true;
  return ['active', 'trialing'].includes(incoming.status) && incoming.created > owner.created;
}

export function isRunning(sub: StripeFacts | null): sub is StripeFacts {
  return sub !== null && sub.status !== 'incomplete' && !ENDED.includes(sub.status);
}

/** The columns of the `Subscription` row that say whose it is. */
export interface OwnedRow {
  planId: string;
  status: string;
  provider: string;
  providerSubId: string | null;
}

/** Did the row change between two reads in a way that makes a decision taken on the first one wrong? */
export function rowMoved(before: OwnedRow | null, now: OwnedRow | null): boolean {
  if (!before || !now) return before !== now;
  return (['planId', 'status', 'provider', 'providerSubId'] as const).some((key) => before[key] !== now[key]);
}

/** Stripe redelivers a webhook that fails, so one short attempt is enough. */
const READ_OPTIONS = { timeout: 8_000, maxNetworkRetries: 0 } as const;

/**
 * The event's subscription as Stripe has it now, and the row's one when the row is live.
 *
 * The row's id may be unknown to Stripe (typed by hand, another account): then the row has no
 * owner. The same answer for the event's own id throws, so a wrong API key cannot look like that.
 */
export async function readFromStripe(
  stripe: Stripe,
  incomingId: string,
  row: OwnedRow
): Promise<{ incoming: Stripe.Subscription; owner: Stripe.Subscription | null }> {
  const ownerId = row.provider === 'stripe' && row.status !== 'CANCELED' ? row.providerSubId : null;
  const [incoming, owner] = await Promise.all([
    stripe.subscriptions.retrieve(incomingId, {}, READ_OPTIONS),
    ownerId
      ? stripe.subscriptions.retrieve(ownerId, {}, READ_OPTIONS).catch((error: unknown) => {
          if ((error as { code?: unknown } | null)?.code === 'resource_missing') return null;
          throw error;
        })
      : null,
  ]);
  return { incoming, owner };
}
