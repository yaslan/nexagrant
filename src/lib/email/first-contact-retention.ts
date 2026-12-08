import { withSystemScope } from '@/lib/system-scope';
import { MAX_COOLDOWN_DAYS } from './first-contact';

/**
 * How long one FirstContact row (tenant, subject hash, send time) is kept
 * (NG-502 Ö-4). It is the longest cooldown the setting can ask for: past that
 * age the row can no longer make a cross-tenant answer "wait", so keeping it
 * records nothing the rule needs.
 *
 * The database holds the cutoff too (`first_contact_purge()` in
 * prisma/migrations/add-first-contact-purge.sql, 365 days): both sides read
 * the same number, and this constant is the one the job reports.
 */
export const FIRST_CONTACT_RETENTION_DAYS = MAX_COOLDOWN_DAYS;

export interface FirstContactPurgeResult {
  deletedCount: number;
}

/**
 * Deletes every FirstContact row older than the retention window. Returns the
 * count only: no tenant, subject hash, send time or cutoff leaves here.
 *
 * The cutoff is computed by the database, from its own now(), inside the
 * SECURITY DEFINER function `first_contact_purge` (NG-502 Ö-2). The caller
 * passes nothing, so no application clock can move the cutoff into live rows.
 * The function refuses to run unless this transaction holds an open, sealed
 * `cross-tenant-job` system scope (NG-502 Ö-1), which withSystemScope opens.
 */
export async function purgeOldFirstContacts(): Promise<FirstContactPurgeResult> {
  const deletedCount = await withSystemScope('cross-tenant-job', 'first-contact.purge', async (tx) => {
    const rows = await tx.$queryRaw<{ removed: number }[]>`SELECT first_contact_purge()::int AS removed`;
    const row = rows[0];
    if (!row) throw new Error('first_contact_purge returned no row');
    return row.removed;
  });
  return { deletedCount };
}
