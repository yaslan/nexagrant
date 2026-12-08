import { withSystemScope } from '@/lib/system-scope';
import { purgeClock } from '@/lib/retention/purge-policy';
import { MAX_COOLDOWN_DAYS } from './first-contact';

/**
 * How long one FirstContact row (tenant, subject hash, send time) is kept
 * (NG-502 Ö-4). It is the longest cooldown the setting can ask for: past that
 * age the row can no longer make a cross-tenant answer "wait", so keeping it
 * records nothing the rule needs.
 */
export const FIRST_CONTACT_RETENTION_DAYS = MAX_COOLDOWN_DAYS;

const DAY_MS = 24 * 60 * 60 * 1000;

/** The moment before which a FirstContact row is purged. */
export function firstContactPurgeCutoff(now: Date): Date {
  if (Number.isNaN(now.getTime())) throw new RangeError('first contact retention: `now` is not a valid date');
  return new Date(now.getTime() - FIRST_CONTACT_RETENTION_DAYS * DAY_MS);
}

export interface FirstContactPurgeResult {
  deletedCount: number;
  cutoff: string;
}

/**
 * Deletes every FirstContact row older than the retention window. Returns the
 * count and the cutoff only: no tenant, subject hash or send time leaves here.
 *
 * The delete itself is the SECURITY DEFINER function `first_contact_purge`
 * (prisma/migrations/add-first-contact-purge.sql), because fabrika_app holds no
 * DELETE on FirstContact. The function checks the cutoff is at least 365 days
 * old and that this transaction runs under `cross-tenant-job`; a bad value
 * deletes nothing and raises.
 *
 * The clock is {@link purgeClock}: a future `now` is clamped to the real one, so
 * a skewed test clock cannot move the cutoff forward into live rows.
 */
export async function purgeOldFirstContacts(options: { now?: Date } = {}): Promise<FirstContactPurgeResult> {
  const cutoff = firstContactPurgeCutoff(purgeClock(options.now));
  const deletedCount = await withSystemScope('cross-tenant-job', 'first-contact.purge', async (tx) => {
    const rows = await tx.$queryRaw<{ removed: number }[]>`SELECT first_contact_purge(${cutoff}::timestamptz)::int AS removed`;
    const row = rows[0];
    if (!row) throw new Error('first_contact_purge returned no row');
    return row.removed;
  });
  return { deletedCount, cutoff: cutoff.toISOString() };
}
