import { defineJob } from '../define';
import { recordAlert } from '@/lib/observability/system-alert';
import { errorMessage } from '@/lib/errors';
import { logger } from '@/lib/logger';
import { purgeHiddenLeadContacts } from '@/lib/lead-contact/retention';

/**
 * Lead contact purge — nightly, 4:05 AM UTC (NG-496, avukat Q4).
 *
 * Deletes LeadContact rows hidden (`deletedAt`) longer than LEAD_CONTACT_PURGE_DAYS (default
 * 180), with their ContactLog rows. Idempotent: a second run the same night finds nothing. The
 * log line carries counts only, never a name or an address.
 *
 * A failure writes an `error` SystemAlert at once and the queue retries (ADR-0008 §6.3). A purge
 * that silently stops is the failure this job exists to prevent.
 */
export const leadContactPurgeTask = defineJob('lead-contact-purge', async () => {
  try {
    const result = await purgeHiddenLeadContacts();
    logger.info('[lead-contact-purge] purged', {
      deletedCount: result.deletedCount,
      contactLogCount: result.contactLogCount,
      tenantCount: result.tenantCount,
      retentionDays: result.retentionDays,
      cutoff: result.cutoff,
    });
    return { success: true, ...result };
  } catch (error) {
    await recordAlert({
      level: 'error',
      source: 'lead-contact-purge',
      message: `Lead contact purge failed: ${errorMessage(error)}`,
    });
    throw error;
  }
});
