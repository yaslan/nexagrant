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
