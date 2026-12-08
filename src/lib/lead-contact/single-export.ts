import { z } from 'zod';
import { withTenant, type TenantTx } from '@/lib/db';
import { asRole, can } from '@/lib/rbac';

/**
 * NG-496 (avukat Q3, 08.12.2026) — the contact-log rows of ONE outside person, for the
 * organisation's administrator.
 *
 * A person outside the organisation asks for access (KVKK / GDPR). The administrator takes that
 * one person's rows (date, channel, note) with this export. There is no self-service path for a
 * person who has no account, and the bulk export `GET /api/contact-log/export` stays refused
 * (export-guard.ts). This file accepts exactly one id, so a list or a search cannot be built on
 * it.
 *
 * Rules, in the one place they are enforced:
 *  - Role: `client_pipeline_admin` (TENANT_OWNER, TENANT_ADMIN). Checked before any read.
 *  - One id: the id must match the id shape. A comma list, a second id, or a wildcard is refused
 *    as INVALID_ID before the database is touched.
 *  - Tenant: every read runs in `withTenant`. Another tenant's person answers as NOT_FOUND.
 *  - Audit: the export and its AuditEvent (`lead_contact.contact_log_exported`, actor, person id,
 *    row count) are written in one transaction. An export that leaves no record is not possible.
 */

export const LEAD_CONTACT_EXPORTED = 'lead_contact.contact_log_exported';

/** One id: a cuid-like token. Anything with a separator, a space or a wildcard is refused. */
export const LeadContactIdSchema = z.string().regex(/^[A-Za-z0-9_-]{1,64}$/);

export type LeadContactExportRefusal = 'FORBIDDEN' | 'INVALID_ID' | 'NOT_FOUND';

export interface LeadContactExportRow {
  opportunityId: string;
  channel: string;
  summary: string;
  contactedAt: string;
}

export interface LeadContactExport {
  leadContactId: string;
  exportedAt: string;
  rows: LeadContactExportRow[];
}

export type Scope = { tenantId: string; userId: string; role: string | null | undefined };

/** Pure: may this role run the single-person export? */
export function mayExportLeadContact(role: string | null | undefined): boolean {
  return can(asRole(role), 'client_pipeline_admin');
}

export async function exportLeadContactContactLog(
  scope: Scope,
  leadContactIdInput: string,
  now: Date = new Date(),
): Promise<LeadContactExport | { refused: LeadContactExportRefusal }> {
  if (!scope.tenantId || scope.tenantId.trim() === '') {
    throw new Error('exportLeadContactContactLog: tenantId is required');
  }
  if (!mayExportLeadContact(scope.role)) return { refused: 'FORBIDDEN' };
  const parsed = LeadContactIdSchema.safeParse(leadContactIdInput);
  if (!parsed.success) return { refused: 'INVALID_ID' };
  const leadContactId = parsed.data;

  return withTenant(scope.tenantId, async (tx: TenantTx) => {
    const person = await tx.leadContact.findFirst({
      where: { id: leadContactId, tenantId: scope.tenantId },
      select: { id: true },
    });
    if (!person) return { refused: 'NOT_FOUND' as const };

    const logs = await tx.contactLog.findMany({
      where: { tenantId: scope.tenantId, leadContactId },
      orderBy: { contactedAt: 'asc' },
      select: { opportunityId: true, channel: true, summary: true, contactedAt: true },
    });

    await tx.auditEvent.create({
      data: {
        tenantId: scope.tenantId,
        actorId: scope.userId,
        type: LEAD_CONTACT_EXPORTED,
        target: leadContactId,
        data: { count: logs.length },
      },
    });

    return {
      leadContactId,
      exportedAt: now.toISOString(),
      rows: logs.map((row) => ({
        opportunityId: row.opportunityId,
        channel: row.channel,
        summary: row.summary,
        contactedAt: row.contactedAt.toISOString(),
      })),
    };
  });
}
