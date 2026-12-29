/**
 * NG-678 — the key a meeting brief is stored under.
 *
 * `MeetingBrief.interactionId` is globally unique (`@unique`, no tenant in the
 * index), while the briefs screen sends `int-${Date.now()}` as the value. Two
 * tenants sending the same key therefore collided, and the second brief was
 * never saved. Without a schema change the stored value is prefixed with the
 * tenant id, so the same client key in two tenants is two different stored keys.
 *
 * The prefix is an injective mapping because tenant ids contain no ':' (they are
 * cuids). The screen never sees the prefix: {@link displayInteractionKey} strips
 * it on the way out, so the on-screen identity and the `.ics` file name stay the
 * key the client sent. Rows written before this change hold the bare key and
 * are still matched on it, inside the tenant only.
 */

const SEPARATOR = ':';

/** The value stored in the `interactionId` column for this tenant's client key. */
export function scopedInteractionKey(tenantId: string, clientKey: string): string {
  return `${tenantId}${SEPARATOR}${clientKey}`;
}

/** The key the client sent, for a stored value. Bare legacy values pass through unchanged. */
export function displayInteractionKey(stored: string, tenantId: string): string {
  const prefix = `${tenantId}${SEPARATOR}`;
  return stored.startsWith(prefix) ? stored.slice(prefix.length) : stored;
}
