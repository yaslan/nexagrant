import type { Prisma } from '@prisma/client';
import { env } from '@/lib/env';
import { prisma, withTenant, type TenantTx } from '@/lib/db';
import { PURGE_BATCH_SIZE, purgeClock } from '@/lib/retention/purge-policy';

/**
 * NG-496 (avukat Q4, 08.12.2026) — how long a hidden LeadContact is kept.
 *
 * A LeadContact is hidden by setting `deletedAt` (a merge, an archive, a removal). A hidden
 * person is still a person: after the window the row is deleted for good, and its ContactLog rows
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
 * has no RLS. Each tenant runs in its own transaction, so a failure in one tenant rolls back only
 * that tenant and the error is rethrown for the job to record. Batches of PURGE_BATCH_SIZE.
 *
 * Before a delete, `Deal.primaryContactId` pointing at a purged person is cleared: that foreign
 * key is ON DELETE NO ACTION (schema.prisma, Deal.primaryContact), so the delete would fail
 * otherwise. The deal itself stays.
 *
 * Idempotent: a second run the same day finds nothing.
 */
export async function purgeHiddenLeadContacts(
  options: { now?: Date; retentionDays?: number } = {},
): Promise<LeadContactPurgeResult> {
  const retentionDays = options.retentionDays ?? leadContactRetentionDays();
  const cutoff = leadContactPurgeCutoff(purgeClock(options.now), retentionDays);
  const due = purgeableLeadContactWhere(cutoff);

  const tenants = await prisma.tenant.findMany({ select: { id: true }, orderBy: { id: 'asc' } });

  let deletedCount = 0;
  let contactLogCount = 0;
  let tenantCount = 0;
  for (const { id: tenantId } of tenants) {
    const result = await withTenant(tenantId, (tx) => purgeTenant(tx, tenantId, due, retentionDays, cutoff));
    if (result.deletedCount === 0) continue;
    deletedCount += result.deletedCount;
    contactLogCount += result.contactLogCount;
    tenantCount += 1;
  }
  return { deletedCount, contactLogCount, tenantCount, cutoff: cutoff.toISOString(), retentionDays };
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
