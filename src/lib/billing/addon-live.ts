/**
 * Is an `AddOn` row live at `now`? The one rule for it (NG-681): `getEntitlements` opens access
 * with it and `addonStatusOf` shows the status with it, so the two cannot disagree.
 *
 * Only `endedAt` decides. `AddOn.cancelAt` is information about a scheduled cancellation and is
 * deliberately not a parameter: access lasts until the row is actually ended.
 */
export function isAddonLive(row: { endedAt: Date | null }, now: Date): boolean {
  return row.endedAt === null || row.endedAt.getTime() > now.getTime();
}

/**
 * NG-697: the subscription states in which an add-on row grants anything. CANCELED, PAUSED
 * and PAST_DUE keep the row open (`endedAt` null) and must not open access, so both
 * `getEntitlements` and `addonStatusOf` require this as well as `isAddonLive`.
 */
const SUBSCRIPTION_STATES_KEEPING_ADDONS: ReadonlySet<string> = new Set(['TRIALING', 'ACTIVE']);

export function subscriptionKeepsAddons(status: string | null | undefined): boolean {
  return status !== null && status !== undefined && SUBSCRIPTION_STATES_KEEPING_ADDONS.has(status);
}

/**
 * NG-697 (B-1/B-2): the subscription states that suspend an open add-on row. The row is still
 * open in the data, but the subscription is paused or unpaid, so the add-on is shown as
 * suspended, never as purchasable. CANCELED is not here on purpose: a cancelled subscription
 * does not suspend an add-on, and the tenant may buy it again.
 */
const SUBSCRIPTION_STATES_SUSPENDING_ADDONS: ReadonlySet<string> = new Set(['PAUSED', 'PAST_DUE']);

export function subscriptionSuspendsAddons(status: string | null | undefined): boolean {
  return status !== null && status !== undefined && SUBSCRIPTION_STATES_SUSPENDING_ADDONS.has(status);
}
