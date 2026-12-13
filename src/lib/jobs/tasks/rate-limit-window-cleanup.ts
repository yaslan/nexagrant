import { defineJob } from '../define';
import { recordAlert } from '@/lib/observability/system-alert';
import { errorMessage } from '@/lib/errors';
import { logger } from '@/lib/logger';
import { purgeExpiredRateLimitWindows, RATE_LIMIT_WINDOW_RETENTION_DAYS } from '@/lib/rate-limit-window';

/**
 * RateLimitWindow cleanup — nightly, 03:10 UTC (NG-556 Ö-1, NG-543 review crw5).
 *
 * Deletes request windows that started more than RATE_LIMIT_WINDOW_RETENTION_DAYS (1) ago. A lift
 * bucket is built from the address HMAC, so the row's start time is the address's last lift time
 * (pseudonymous data); without this job it was kept for good. No window is longer than 1 day
 * (RATE_LIMIT_MAX_WINDOW_MS), so the purge never resets a live limit.
 *
 * The delete is the owner-run function rate_limit_window_purge(): the app role holds no DELETE. The
 * cutoff is the database clock; nothing in the payload reaches it. The log line carries the count
 * only, never a bucket.
 *
 * A failure writes an `error` SystemAlert and rethrows, so the queue retries (ADR-0008 §6.3).
 */
export const rateLimitWindowCleanupTask = defineJob('rate-limit-window-cleanup', async () => {
  try {
    const { deletedCount } = await purgeExpiredRateLimitWindows();
    logger.info('[rate-limit-window-cleanup] purged', { deletedCount, retentionDays: RATE_LIMIT_WINDOW_RETENTION_DAYS });
    return { success: true, deletedCount };
  } catch (error) {
    await recordAlert({
      level: 'error',
      source: 'rate-limit-window-cleanup',
      message: `RateLimitWindow cleanup failed: ${errorMessage(error)}`,
      meta: { retentionDays: RATE_LIMIT_WINDOW_RETENTION_DAYS },
    });
    throw error;
  }
});
