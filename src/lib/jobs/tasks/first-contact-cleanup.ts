import { defineJob } from '../define';
import { recordAlert } from '@/lib/observability/system-alert';
import { errorMessage } from '@/lib/errors';
import { purgeOldFirstContacts, FIRST_CONTACT_RETENTION_DAYS } from '@/lib/email/first-contact-retention';

/**
 * FirstContact cleanup — nightly (NG-502 Ö-4).
 * Deletes first-message rows older than FIRST_CONTACT_RETENTION_DAYS (365), the longest cooldown
 * the setting allows: a row that old can no longer make a cross-tenant answer "wait".
 *
 * Runs daily at 03:25 UTC. Sweeps every tenant's rows, so the call runs under
 * withSystemScope('cross-tenant-job') and the delete is the owner-run function
 * first_contact_purge — see purgeOldFirstContacts.
 * Idempotent: a second run the same day finds nothing older than the cutoff.
 */
export const firstContactCleanupTask = defineJob('first-contact-cleanup', async () => {
  try {
    const { deletedCount, cutoff } = await purgeOldFirstContacts();

    if (deletedCount > 0) {
      await recordAlert({
        level: 'info',
        source: 'first-contact-cleanup',
        message: `Deleted ${deletedCount} first-contact rows older than ${FIRST_CONTACT_RETENTION_DAYS} days`,
        meta: {
          deletedCount,
          retentionDays: FIRST_CONTACT_RETENTION_DAYS,
          cutoff,
        },
      });
    }

    return {
      success: true,
      deletedCount,
    };
  } catch (error) {
    await recordAlert({
      level: 'error',
      source: 'first-contact-cleanup',
      message: `First-contact cleanup failed: ${errorMessage(error)}`,
    });
    throw error;
  }
});
