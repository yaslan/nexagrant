import type { TenantTx } from '@/lib/db';
import { isAddonLive, subscriptionKeepsAddons, subscriptionSuspendsAddons } from '@/lib/billing/addon-live';
import { getManifest } from '@/lib/modules/registry';
import type { ModuleId } from '@/lib/modules/types';

/**
 * NG-624 (M18 add-on, read only). What a settings card shows for a paid add-on.
 *
 * Sale is closed (patron decision, NG-623): nothing here starts a purchase or a cancellation,
 * and nothing here carries a price. The statuses describe what is already in the data:
 *
 *  - a row is live while `endedAt` is null or in the future (`isAddonLive`, the same rule
 *    `getEntitlements` opens access with);
 *  - a Stripe item leaving the subscription and the end of the subscription both write
 *    `endedAt = now` when they are processed (subscription-sync.ts);
 *  - a scheduled cancellation of the subscription writes `cancelAt` and leaves the row live
 *    (NG-681): the status is then `ending`, access is still open;
 *  - a paused or unpaid (PAST_DUE) subscription leaves the row open but grants nothing (NG-697):
 *    the status is `suspended`, shown as suspended by the subscription and never as purchasable.
 *    A CANCELED subscription is not a suspension: its open row falls through, so the sale switch
 *    decides and a new purchase is not blocked.
 */
export type AddonStatus = 'notForSale' | 'purchasable' | 'active' | 'ending' | 'suspended' | 'cancelled';

export interface AddonStatusView {
  status: AddonStatus;
  /**
   * `ending`: when the add-on is due to end (`cancelAt`). `cancelled`: when it ended
   * (`endedAt`). `null` for every other status.
   */
  endsAt: Date | null;
}

export interface AddonRowFacts {
  endedAt: Date | null;
  cancelAt: Date | null;
  /** The subscription's status (`SubStatus`), or null when there is no subscription. NG-697. */
  subscriptionStatus: string | null;
}

/** The latest of `dates`, which must not be empty. */
function latestOf(dates: readonly Date[]): Date {
  return dates.reduce((a, b) => (b.getTime() > a.getTime() ? b : a));
}

/**
 * Pure decision over the tenant's rows for one SKU and the sale switch, at `now`.
 * Precedence: a live row wins; then a past row (the tenant once had it); then the sale switch.
 * Several live rows: `ending` only when every one of them has a `cancelAt`, with the latest date,
 * because the add-on stays open as long as one of them does.
 */
export function addonStatusOf(input: {
  purchasable: boolean;
  rows: readonly AddonRowFacts[];
  now: Date;
}): AddonStatusView {
  // NG-697: a row whose subscription is not live (CANCELED, PAUSED, PAST_DUE) grants nothing,
  // so it is not shown as active either.
  const live = input.rows.filter(
    (row) => isAddonLive(row, input.now) && subscriptionKeepsAddons(row.subscriptionStatus)
  );
  if (live.length > 0) {
    const scheduled = live.map((row) => row.cancelAt).filter((date): date is Date => date !== null);
    return scheduled.length === live.length
      ? { status: 'ending', endsAt: latestOf(scheduled) }
      : { status: 'active', endsAt: null };
  }
  // NG-697 (B-1/B-2): an open row on a paused or unpaid subscription is suspended, not for sale.
  // It wins over the sale switch, so an open catalogue never offers a second copy.
  const suspended = input.rows.some(
    (row) => isAddonLive(row, input.now) && subscriptionSuspendsAddons(row.subscriptionStatus)
  );
  if (suspended) return { status: 'suspended', endsAt: null };
  // No live row, so every `endedAt` is set and past.
  const ended = input.rows
    .map((row) => row.endedAt)
    .filter((date): date is Date => date !== null);
  if (ended.length > 0) {
    return { status: 'cancelled', endsAt: latestOf(ended) };
  }
  return { status: input.purchasable ? 'purchasable' : 'notForSale', endsAt: null };
}

/**
 * The end date as text, formatted on the server in Brussels time (the same zone as the
 * billing deadlines). Formatting here, not in the browser, keeps server and client HTML equal.
 */
export function addonEndsLabel(endsAt: Date, locale: string): string {
  return new Intl.DateTimeFormat(locale === 'en' ? 'en-GB' : 'tr-TR', {
    timeZone: 'Europe/Brussels',
    day: 'numeric',
    month: 'long',
    year: 'numeric',
  }).format(endsAt);
}

/**
 * Reads the add-on status of `moduleId` inside `tx` (a `withTenant` transaction).
 * The tenant is the one the transaction was opened for; no id is taken from the client.
 * Sale is open only when the manifest says so AND the catalogue has a Stripe price; either
 * one missing keeps it closed.
 */
export async function readAddonStatus(
  tx: TenantTx,
  tenantId: string,
  moduleId: ModuleId,
  now: Date = new Date()
): Promise<AddonStatusView> {
  const sku = getManifest(moduleId)?.addOnSku ?? null;
  if (!sku) return { status: 'notForSale', endsAt: null };

  const manifestOpen = getManifest(moduleId)?.addonPurchasable === true;
  const catalog = await tx.addOnCatalog.findUnique({
    where: { sku },
    select: { stripePriceId: true },
  });
  const catalogOpen = Boolean(catalog?.stripePriceId);

  const found = await tx.addOn.findMany({
    where: { tenantId, sku },
    select: { endedAt: true, cancelAt: true, subscription: { select: { status: true } } },
  });
  const rows: AddonRowFacts[] = found.map((row) => ({
    endedAt: row.endedAt,
    cancelAt: row.cancelAt,
    subscriptionStatus: row.subscription?.status ?? null,
  }));

  return addonStatusOf({ purchasable: manifestOpen && catalogOpen, rows, now });
}
