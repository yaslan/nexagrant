import type { TenantTx } from '@/lib/db';
import { LeadContactIdSchema } from '@/lib/lead-contact/single-export';

/**
 * NG-516 (K-591271 = A): the administrator hides one outside person (LeadContact).
 *
 * Hiding sets `deletedAt` and `deletionReason`; nothing else. The person leaves every M18 list
 * at once (getLead already filters `deletedAt: null`) and cannot receive new contact-log rows
 * (src/lib/contact-log/records.ts looks the person up with `deletedAt: null`). The row itself is
 * deleted for good 180 days later by the existing purge (src/lib/lead-contact/retention.ts), not
 * here.
 *
 * Rules, in the one place they are enforced:
 *  - No restore. There is no "un-hide" function, route or button (K-591271 = A).
 *  - Idempotent: a second call answers `already_hidden` and writes no second audit row.
 *  - The audit row (`lead_contact.hidden`) carries the reason only, never the name, e-mail or
 *    phone of the person.
 *  - The caller owns the tenant transaction (`withTenant`); the tenant filter is in every query,
 *    so another tenant's person answers `not_found`.
 *  - The person id is checked against LeadContactIdSchema before the database is touched.
 */

export const LEAD_CONTACT_HIDDEN = 'lead_contact.hidden';

/** The deletionReason of a person hidden by an administrator. */
export const ADMIN_HIDDEN_REASON = 'admin_hidden';

export type HideLeadContactResult =
  | { status: 'hidden' }
  | { status: 'not_found' }
  | { status: 'already_hidden' };

export async function hideLeadContact(
  tx: TenantTx,
  tenantId: string,
  actorId: string | null,
  leadContactId: string,
  now: Date,
): Promise<HideLeadContactResult> {
  const id = LeadContactIdSchema.parse(leadContactId);

  const { count } = await tx.leadContact.updateMany({
    where: { id, tenantId, deletedAt: null },
    data: { deletedAt: now, deletionReason: ADMIN_HIDDEN_REASON },
  });
  if (count === 1) {
    await tx.auditEvent.create({
      data: {
        tenantId,
        actorId,
        type: LEAD_CONTACT_HIDDEN,
        target: id,
        data: { reason: ADMIN_HIDDEN_REASON },
      },
    });
    return { status: 'hidden' };
  }

  // Nothing was hidden: either the person is already hidden, or there is no such person here.
  const exists = await tx.leadContact.findFirst({ where: { id, tenantId }, select: { id: true } });
  return exists ? { status: 'already_hidden' } : { status: 'not_found' };
}
