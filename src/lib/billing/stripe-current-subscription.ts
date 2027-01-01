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

/** Ended for good? Then only its deletion event has anything left to say. */
export function hasEnded(sub: StripeFacts): boolean {
  return ENDED.includes(sub.status);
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

/** Reads one subscription as Stripe has it now. */
export type ReadSubscription = (id: string) => Promise<Stripe.Subscription>;

/**
 * Reads for one webhook delivery (NG-699). One read may take 8 seconds and all of them together
 * 10, so a row that keeps moving cannot hold the request open: when the time is used up the read
 * throws, the webhook answers 500 and Stripe delivers again. That is also why there is no retry.
 */
export function stripeReader(stripe: Stripe): ReadSubscription {
  const deadline = Date.now() + 10_000;
  return async (id) => {
    const left = deadline - Date.now();
    if (left <= 0) throw new Error('No time left to read from Stripe in this delivery');
    return stripe.subscriptions.retrieve(id, {}, { timeout: Math.min(8_000, left), maxNetworkRetries: 0 });
  };
}

/** `null` when Stripe does not know the id; any other failure throws. */
async function readIfKnown(read: ReadSubscription, id: string): Promise<Stripe.Subscription | null> {
  try {
    return await read(id);
  } catch (error) {
    if ((error as { code?: unknown } | null)?.code === 'resource_missing') return null;
    throw error;
  }
}

/**
 * The event's subscription as Stripe has it now, and the row's one when the row is live.
 *
 * The row's id may be unknown to Stripe (typed by hand, another account): then the row has no
 * owner. The same answer for the event's own id throws, so a wrong API key cannot look like that.
 */
export async function readFromStripe(
  read: ReadSubscription,
  incomingId: string,
  row: OwnedRow
): Promise<{ incoming: Stripe.Subscription; owner: Stripe.Subscription | null }> {
  const ownerId = row.provider === 'stripe' && row.status !== 'CANCELED' ? row.providerSubId : null;
  const [incoming, owner] = await Promise.all([read(incomingId), ownerId ? readIfKnown(read, ownerId) : null]);
  return { incoming, owner };
}

/** The states in which a subscription still gives its plan, best first. */
const GIVES_PLAN: readonly string[] = ['active', 'trialing', 'past_due'];

/**
 * Which of the tenant's other subscriptions carries on when the current one ends (NG-699)? The
 * paid ones first, then the latest. One that names another tenant by now is not this tenant's.
 */
export async function runningSuccessor(
  read: ReadSubscription,
  tenantId: string,
  candidateIds: readonly string[]
): Promise<Stripe.Subscription | null> {
  const found = await Promise.all(candidateIds.map((id) => readIfKnown(read, id)));
  const running = found.filter(
    (sub): sub is Stripe.Subscription =>
      sub !== null && GIVES_PLAN.includes(sub.status) && sub.metadata?.tenantId === tenantId
  );
  running.sort((a, b) => GIVES_PLAN.indexOf(a.status) - GIVES_PLAN.indexOf(b.status) || b.created - a.created);
  return running[0] ?? null;
}
