import { defineJob } from '../define';
import { recordAlert } from '@/lib/observability/system-alert';
import { errorMessage } from '@/lib/errors';
import { logger } from '@/lib/logger';
import {
  LEAD_CONTACT_PURGE_ALERT_SOURCE,
  LeadContactPurgeError,
  purgeHiddenLeadContacts,
} from '@/lib/lead-contact/retention';

/**
 * Lead contact purge — nightly, 4:05 AM UTC (NG-496, avukat Q4).
 *
 * Deletes LeadContact rows hidden (`deletedAt`) longer than LEAD_CONTACT_PURGE_DAYS (default
 * 180), with their ContactLog rows. Idempotent: a second run the same night finds nothing. The
 * log line carries counts only, never a name or an address. The administrator's "hide person"
 * action (NG-516) is the path that sets `LeadContact.deletedAt` (see src/lib/lead-contact/retention.ts).
 *
 * Failures (ADR-0008 §6.3, the queue retries):
 *  - one tenant failing: `purgeHiddenLeadContacts` already wrote an `error` SystemAlert for that
 *    tenant (`meta.tenantId`) and went on with the others; it throws `LeadContactPurgeError` at the
 *    end. Here only the log line is written, no second alert.
 *  - anything before the tenant loop (bad window, tenant list unreadable): one run-level alert.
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
    if (error instanceof LeadContactPurgeError) {
      logger.error('[lead-contact-purge] some tenants failed', {
        failedTenantCount: error.failedTenantIds.length,
        deletedCount: error.partial.deletedCount,
        tenantCount: error.partial.tenantCount,
      });
      throw error;
    }
    await recordAlert({
      level: 'error',
      source: LEAD_CONTACT_PURGE_ALERT_SOURCE,
      message: `Lead contact purge failed: ${errorMessage(error)}`,
    });
    throw error;
  }
});
