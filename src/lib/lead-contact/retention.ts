import type { Prisma } from '@prisma/client';
import { env } from '@/lib/env';
import { prisma, withTenant, type TenantTx } from '@/lib/db';
import { PURGE_BATCH_SIZE, purgeClock } from '@/lib/retention/purge-policy';
import { recordAlert } from '@/lib/observability/system-alert';
import { errorMessage } from '@/lib/errors';
import { logger } from '@/lib/logger';

/**
 * NG-496 (avukat Q4, 08.12.2026) — how long a hidden LeadContact is kept.
 *
 * A LeadContact counts as hidden once `deletedAt` is set. The one product path that sets it is the
 * administrator's "hide person" action (NG-516, src/modules/m18/server/lead-contact-hide.ts,
 * `deletionReason: 'admin_hidden'`). The M18 merge (src/modules/m18/server/merge-leads.ts) does
 * NOT hide people: it moves them to the winning organisation and soft-deletes only the losing
 * `LeadOrganization`. There is no restore path: a hidden person stays hidden until the purge
 * deletes the row (K-591271 = A).
 *
 * A hidden person is still a person: after the window the row is deleted for good, and its ContactLog rows
 * go with it (composite FK `(leadContactId, tenantId)` → `LeadContact`, ON DELETE CASCADE, see
 * prisma/migrations/add-contact-log.sql). The window is counted from `deletedAt`, so a person
 * hidden 181 days ago is purged and one hidden 179 days ago is kept.
 *
 * The window comes from `env.LEAD_CONTACT_PURGE_DAYS` (default 180). No literal in the job.
 *
 * NOT touched here: the e-mail opt-out records (`AuditEvent` rows `email.unsubscribed` /
 * `email.declined`, src/lib/email/opt-out-store.ts). They keep no reference to a LeadContact and
 * this purge never writes to or deletes from `AuditEvent` except its own `lead_contact.purged`.
 */
/** AuditEvent type of one purge in one tenant. The row carries counts only, never a name. */
export const LEAD_CONTACT_PURGED = 'lead_contact.purged';

const DAY_MS = 24 * 60 * 60 * 1000;

/**
 * The configured window, env LEAD_CONTACT_PURGE_DAYS (a string in env.ts, so the env type stays a
 * string for its other readers). Anything but a whole number of days in 1..3650 throws: a typo must
 * not shorten the window to reach people hidden yesterday.
 */
export function leadContactRetentionDays(): number {
  const days = Number(env.LEAD_CONTACT_PURGE_DAYS);
  if (!Number.isInteger(days) || days < 1 || days > 3650) {
    throw new RangeError(`LEAD_CONTACT_PURGE_DAYS must be a whole number of days in 1..3650, got ${env.LEAD_CONTACT_PURGE_DAYS}`);
  }
  return days;
}

/** The moment before which a hidden LeadContact is purged. */
export function leadContactPurgeCutoff(now: Date, retentionDays: number): Date {
  if (!Number.isInteger(retentionDays) || retentionDays < 1) {
    // Zero or a negative window would reach people who were hidden today.
    throw new RangeError(`lead contact retention must be a whole number of days >= 1, got ${retentionDays}`);
  }
  if (Number.isNaN(now.getTime())) throw new RangeError('lead contact retention: `now` is not a valid date');
  return new Date(now.getTime() - retentionDays * DAY_MS);
}

/**
 * The rows the purge may delete: hidden (`deletedAt` set) before the cutoff. A visible row
 * (`deletedAt` NULL) never matches, because `lt` does not match NULL. Throws on a bad cutoff, so
 * a filterless delete cannot be built.
 */
export function purgeableLeadContactWhere(cutoff: Date): Prisma.LeadContactWhereInput {
  if (!(cutoff instanceof Date) || Number.isNaN(cutoff.getTime())) {
    throw new RangeError('lead contact retention: cutoff is not a valid date; refusing a filterless delete');
  }
  return { deletedAt: { not: null, lt: cutoff } };
}

export interface LeadContactPurgeResult {
  deletedCount: number;
  contactLogCount: number;
  tenantCount: number;
  cutoff: string;
  retentionDays: number;
}

/**
 * Deletes every LeadContact hidden longer than the window, with its ContactLog rows (by the
 * database cascade), and writes one `lead_contact.purged` AuditEvent per tenant it touched.
 *
 * LeadContact has tenant RLS and no cross-tenant system-scope policy (prisma/rls.sql), so the
 * purge goes tenant by tenant through `withTenant`: the tenant list comes from `Tenant`, which
 * has no RLS. Each tenant runs in its own transaction and its own try/catch (NG-496 fix1, review
 * B2): a failure in one tenant rolls back only that tenant, writes one `error` SystemAlert for that
 * tenant (source `lead-contact-purge`, `meta.tenantId`), and the loop goes on, so the six-month
 * promise to the other tenants does not depend on the broken one. After the loop, if any tenant
 * failed, one `LeadContactPurgeError` naming the failed tenants is thrown so the job run is marked
 * failed and retried. Batches of PURGE_BATCH_SIZE.
 *
 * Before a delete, `Deal.primaryContactId` pointing at a purged person is cleared: that foreign
 * key is ON DELETE NO ACTION (schema.prisma, Deal.primaryContact), so the delete would fail
 * otherwise. The deal itself stays.
 *
 * Idempotent: a second run the same day finds nothing.
 */
export async function purgeHiddenLeadContacts(
  options: { now?: Date; retentionDays?: number; tenantIds?: readonly string[] } = {},
): Promise<LeadContactPurgeResult> {
  const retentionDays = options.retentionDays ?? leadContactRetentionDays();
  const cutoff = leadContactPurgeCutoff(purgeClock(options.now), retentionDays);
  const due = purgeableLeadContactWhere(cutoff);

  // `tenantIds` narrows the run to those tenants (the live tests use it so one test file never
  // purges another file's hidden rows). The cron passes nothing and purges every tenant. An empty
  // list matches no tenant, so it deletes nothing.
  const tenants = await prisma.tenant.findMany({
    select: { id: true },
    orderBy: { id: 'asc' },
    ...(options.tenantIds ? { where: { id: { in: [...options.tenantIds] } } } : {}),
  });

  let deletedCount = 0;
  let contactLogCount = 0;
  let tenantCount = 0;
  const failedTenantIds: string[] = [];
  const errors: unknown[] = [];
  for (const { id: tenantId } of tenants) {
    let result: { deletedCount: number; contactLogCount: number };
    try {
      result = await withTenant(tenantId, (tx) => purgeTenant(tx, tenantId, due, retentionDays, cutoff));
    } catch (error) {
      failedTenantIds.push(tenantId);
      errors.push(error);
      // The alert is itself a write. If it fails too, the loop must still reach the next tenant
      // (NG-516 Ö-3): the failure is logged instead and the run ends with LeadContactPurgeError below.
      try {
        await recordAlert({
          level: 'error',
          source: LEAD_CONTACT_PURGE_ALERT_SOURCE,
          message: `Lead contact purge failed for one tenant: ${errorMessage(error)}`,
          meta: { tenantId },
        });
      } catch (alertError) {
        logger.error('[lead-contact-purge] could not record the SystemAlert for a failed tenant', alertError, {
          tenantId,
          purgeError: errorMessage(error),
        });
      }
      continue;
    }
    if (result.deletedCount === 0) continue;
    deletedCount += result.deletedCount;
    contactLogCount += result.contactLogCount;
    tenantCount += 1;
  }
  const summary = { deletedCount, contactLogCount, tenantCount, cutoff: cutoff.toISOString(), retentionDays };
  if (failedTenantIds.length > 0) throw new LeadContactPurgeError(failedTenantIds, errors, summary);
  return summary;
}

/** SystemAlert source of the purge, per tenant and per run. */
export const LEAD_CONTACT_PURGE_ALERT_SOURCE = 'lead-contact-purge';

/**
 * Thrown after the loop when one or more tenants failed. Each failed tenant already has its own
 * SystemAlert; `partial` holds what the healthy tenants deleted in the same run.
 */
export class LeadContactPurgeError extends Error {
  readonly failedTenantIds: readonly string[];
  readonly errors: readonly unknown[];
  readonly partial: LeadContactPurgeResult;

  constructor(failedTenantIds: string[], errors: unknown[], partial: LeadContactPurgeResult) {
    super(`Lead contact purge failed in ${failedTenantIds.length} tenant(s): ${failedTenantIds.join(', ')}`);
    this.name = 'LeadContactPurgeError';
    this.failedTenantIds = failedTenantIds;
    this.errors = errors;
    this.partial = partial;
  }
}

async function purgeTenant(
  tx: TenantTx,
  tenantId: string,
  due: Prisma.LeadContactWhereInput,
  retentionDays: number,
  cutoff: Date,
): Promise<{ deletedCount: number; contactLogCount: number }> {
  let deletedCount = 0;
  let contactLogCount = 0;
  for (;;) {
    const batch = await tx.leadContact.findMany({
      where: { AND: [{ tenantId }, due] },
      select: { id: true },
      take: PURGE_BATCH_SIZE,
    });
    if (batch.length === 0) break;
    const ids = batch.map((row) => row.id);

    contactLogCount += await tx.contactLog.count({ where: { tenantId, leadContactId: { in: ids } } });
    await tx.deal.updateMany({ where: { tenantId, primaryContactId: { in: ids } }, data: { primaryContactId: null } });
    const { count } = await tx.leadContact.deleteMany({ where: { tenantId, id: { in: ids } } });
    // Zero here means the rows changed under us; stop rather than read the same batch again.
    if (count === 0) break;
    deletedCount += count;
  }
  if (deletedCount > 0) {
    await tx.auditEvent.create({
      data: {
        tenantId,
        type: LEAD_CONTACT_PURGED,
        data: { count: deletedCount, contactLogCount, retentionDays, cutoff: cutoff.toISOString() },
      },
    });
  }
  return { deletedCount, contactLogCount };
}
