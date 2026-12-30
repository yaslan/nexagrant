import type { TenantTx } from '@/lib/db';
import { getManifest } from '@/lib/modules/registry';
import type { ModuleId } from '@/lib/modules/types';

/**
 * NG-624 (M18 add-on, read only). What a settings card shows for a paid add-on.
 *
 * Sale is closed (patron decision, NG-623): nothing here starts a purchase or a cancellation,
 * and nothing here carries a price. The statuses describe what is already in the data:
 *
 *  - an `AddOn` row is live while `endedAt` is null (subscription-sync.ts `addOn.findFirst`
 *    with `endedAt: null`);
 *  - both a Stripe item leaving the subscription and a cancellation write `endedAt = now`
 *    when they are processed (subscription-sync.ts, the cancellation path ends every row);
 *  - a period-end cancellation is NOT stored as its own state. Until Stripe removes the item
 *    the row stays live, so "cancelled at period end" looks exactly like "active" here.
 *    The end date shown for a cancelled add-on is the moment the data was ended, not the
 *    paid period's end.
 */
export type AddonStatus = 'notForSale' | 'purchasable' | 'active' | 'cancelled';

export interface AddonStatusView {
  status: AddonStatus;
  /** When the add-on ended (cancelled only); `null` otherwise. */
  endsAt: Date | null;
}

export interface AddonRowFacts {
  endedAt: Date | null;
}

/**
 * Pure decision over the tenant's rows for one SKU and the sale switch.
 * Precedence: a live row wins; then a past row (the tenant once had it); then the sale switch.
 */
export function addonStatusOf(input: {
  purchasable: boolean;
  rows: readonly AddonRowFacts[];
}): AddonStatusView {
  if (input.rows.some((row) => row.endedAt === null)) {
    return { status: 'active', endsAt: null };
  }
  const ended = input.rows
    .map((row) => row.endedAt)
    .filter((date): date is Date => date !== null);
  if (ended.length > 0) {
    const latest = ended.reduce((a, b) => (b.getTime() > a.getTime() ? b : a));
    return { status: 'cancelled', endsAt: latest };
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
  moduleId: ModuleId
): Promise<AddonStatusView> {
  const sku = getManifest(moduleId)?.addOnSku ?? null;
  if (!sku) return { status: 'notForSale', endsAt: null };

  const manifestOpen = getManifest(moduleId)?.addonPurchasable === true;
  const catalog = await tx.addOnCatalog.findUnique({
    where: { sku },
    select: { stripePriceId: true },
  });
  const catalogOpen = Boolean(catalog?.stripePriceId);

  const rows = await tx.addOn.findMany({
    where: { tenantId, sku },
    select: { endedAt: true },
  });

  return addonStatusOf({ purchasable: manifestOpen && catalogOpen, rows });
}
