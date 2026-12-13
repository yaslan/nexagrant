import type { Task } from 'graphile-worker';
import type { JobId } from '../schedule';
import { k1DailyCallsTask } from './k1-daily-calls';
import { k2MonthlyCordisTask } from './k2-monthly-cordis';
import { alertsDailyTask } from './alerts-daily';
import { creditsMonthlyGrantTask } from './credits-monthly-grant';
import { m4WeeklySummaryTask } from './m4-weekly-summary';
import { usersScheduledDeletionTask } from './users-scheduled-deletion';
import { feedbackWeeklyDigestTask } from './feedback-weekly-digest';
import { alertsSweepTask } from './alerts-sweep';
import { stripeEventCleanupTask } from './stripe-event-cleanup';
import { agencyMonthlyReportTask } from './agency-monthly-report';
import { invitationCleanupTask } from './invitation-cleanup';
import { publicLeadCleanupTask } from './public-lead-cleanup';
import { cookieConsentCleanupTask } from './cookie-consent-cleanup';
import { publicLeadStuckTask } from './public-lead-stuck';
import { expertPreRegCleanupTask } from './expert-prereg-cleanup';
import { firstContactCleanupTask } from './first-contact-cleanup';
import { rateLimitWindowCleanupTask } from './rate-limit-window-cleanup';
import { leadContactPurgeTask } from './lead-contact-purge';
import { k1TopicMatchTask } from './k1-topic-match';
import { k1EmbeddingsTask } from './k1-embeddings';
import { m4StaleRelationshipsTask } from './m4-stale-relationships';
import { jobQueueHealthTask } from './job-queue-health';
import { alertsOpsDigestTask } from './alerts-ops-digest';
import { m17TextRetentionTask } from './m17-text-retention';
import { m17StaleRunsTask } from './m17-stale-runs';
import { aiReservationOrphansTask } from './ai-reservation-orphans';
import { notificationEmailInstantTask } from './notification-email-instant';
import { notificationEmailWeeklyTask } from './notification-email-weekly';
import { notificationsRetentionTask } from './notifications-retention';
import { evidenceExpiringTask } from './evidence-expiring';
import { partnerSearchTask } from './partner-search';
import { partnerSearchRetentionTask } from './partner-search-retention';
import { g0RescoreTenantTask } from './g0-rescore-tenant';
import { picRegistryRetryTask } from './pic-registry-retry';
import { evidenceScanTask, evidenceScanSweepTask } from './evidence-scan';
import { m8OutreachStepsTask } from './m8-outreach-steps';

/**
 * Every job the worker serves, keyed by the id used in the crontab
 * (src/lib/jobs/schedule.ts). `Record<JobId, …>` makes a scheduled job without
 * a task a type error rather than a "task not found" at 2 AM.
 */
export const taskList: Record<JobId, Task> = {
  'k1-daily-calls': k1DailyCallsTask,
  'k2-monthly-cordis': k2MonthlyCordisTask,
  'alerts-daily': alertsDailyTask,
  'credits-monthly-grant': creditsMonthlyGrantTask,
  'm4-weekly-summary': m4WeeklySummaryTask,
  'users-scheduled-deletion': usersScheduledDeletionTask,
  'feedback-weekly-digest': feedbackWeeklyDigestTask,
  'alerts-sweep': alertsSweepTask,
  'stripe-event-cleanup': stripeEventCleanupTask,
  'agency-monthly-report': agencyMonthlyReportTask,
  'invitation-cleanup': invitationCleanupTask,
  'public-lead-cleanup': publicLeadCleanupTask,
  'cookie-consent-cleanup': cookieConsentCleanupTask,
  'public-lead-stuck': publicLeadStuckTask,
  'expert-prereg-cleanup': expertPreRegCleanupTask,
  'first-contact-cleanup': firstContactCleanupTask,
  'rate-limit-window-cleanup': rateLimitWindowCleanupTask,
  'lead-contact-purge': leadContactPurgeTask,
  'k1-topic-match': k1TopicMatchTask,
  'k1-embeddings': k1EmbeddingsTask,
  'm4-stale-relationships': m4StaleRelationshipsTask,
  'job-queue-health': jobQueueHealthTask,
  'alerts-ops-digest': alertsOpsDigestTask,
  'm17-text-retention': m17TextRetentionTask,
  'm17-stale-runs': m17StaleRunsTask,
  'ai-reservation-orphans': aiReservationOrphansTask,
  'notification-email-instant': notificationEmailInstantTask,
  'notification-email-weekly': notificationEmailWeeklyTask,
  'notifications-retention': notificationsRetentionTask,
  'evidence-expiring': evidenceExpiringTask,
  'partner-search': partnerSearchTask,
  'partner-search-retention': partnerSearchRetentionTask,
  'g0-rescore-tenant': g0RescoreTenantTask,
  'pic-registry-retry': picRegistryRetryTask,
  'evidence-scan': evidenceScanTask,
  'evidence-scan-sweep': evidenceScanSweepTask,
  'm8-outreach-steps': m8OutreachStepsTask,
};
