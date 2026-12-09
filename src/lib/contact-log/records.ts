/**
 * NG-56 (BE-15, spec §17.3) — the contact log of an opportunity, written by hand.
 *
 * The one writer of `ContactLog`. Two rules live here, not in the callers:
 *
 *  1. Person data waits for "başvur". A row that names a person (`leadContactId`) is
 *     person-data processing. It is refused unless the opportunity has an APPLY decision in
 *     DecisionLog and is not WITHDRAWN. The decision is checked before the person is even looked
 *     up, so no person row is read on the way to a refusal. Organisation-level rows (no person)
 *     need no decision.
 *  2. The summary carries no contact details. An e-mail address or phone number in the free text
 *     is refused with the same masking rule that partner-search text uses (maskContact), so the
 *     rule is kept in one place.
 *  3. The summary names no person: organisation and role only (legal decision 08.12, NG-56 Q1).
 *     A person's name cannot be detected reliably in code (a name-based check would refuse valid
 *     notes), so this rule is a user-facing instruction, not a server check. It is delivered as
 *     the i18n key CONTACT_LOG_RULE_KEY, which every screen or API that takes a note must show.
 *     Each refusal also maps to an i18n key (contactLogRefusalKey).
 *
 * Every read and write runs in `withTenant`. Another tenant's id answers like an id that does not
 * exist. A missing tenant id throws before any query runs. Bulk export of these rows is refused
 * separately (export-guard.ts); this file exports nothing.
 *
 * This module imports `@/lib/db`, so it can only ever run on the server.
 */
import { z } from 'zod';

import { withTenant, type TenantTx } from '@/lib/db';
import { maskContact } from '@/modules/m1/server/partner-search/mask';

export const CONTACT_CHANNELS = ['EMAIL', 'PHONE', 'MEETING', 'OTHER'] as const;
export type ContactChannelValue = (typeof CONTACT_CHANNELS)[number];

export const CONTACT_SUMMARY_MAX = 1000;

export const ContactLogInputSchema = z.object({
  opportunityId: z.string().trim().min(1),
  channel: z.enum(CONTACT_CHANNELS),
  leadContactId: z.string().trim().min(1).nullish(),
  summary: z.string().trim().min(1).max(CONTACT_SUMMARY_MAX),
  contactedAt: z.coerce.date().optional(),
});
export type ContactLogInput = z.input<typeof ContactLogInputSchema>;

export type ContactLogRefusal =
  | 'NOT_FOUND'
  | 'NOT_APPLIED'
  | 'PERSON_NOT_FOUND'
  | 'CONTACT_DETAILS_IN_SUMMARY'
  | 'INVALID_INPUT';

/** i18n key of the rule a note must follow: organisation and role, never a person's name. */
export const CONTACT_LOG_RULE_KEY = 'ContactLog.summaryRule';

const REFUSAL_KEYS: Record<ContactLogRefusal, string> = {
  NOT_FOUND: 'ContactLog.refusal.notFound',
  NOT_APPLIED: 'ContactLog.refusal.notApplied',
  PERSON_NOT_FOUND: 'ContactLog.refusal.personNotFound',
  CONTACT_DETAILS_IN_SUMMARY: 'ContactLog.refusal.contactDetailsInSummary',
  INVALID_INPUT: 'ContactLog.refusal.invalidInput',
};

/** The i18n key that explains a refusal to the user. Callers translate it with t(...). */
export function contactLogRefusalKey(refusal: ContactLogRefusal): string {
  return REFUSAL_KEYS[refusal];
}

export type Scope = { tenantId: string; userId: string; role: string };

export interface ContactLogView {
  id: string;
  opportunityId: string;
  channel: ContactChannelValue;
  leadContactId: string | null;
  summary: string;
  contactedAt: Date;
  createdById: string | null;
}

/**
 * Pure rule: may a row that names a person be written? Needs at least one APPLY decision and an
 * opportunity that is not WITHDRAWN. Kept pure so the rule is unit-tested without a database.
 */
export function canProcessPersonData(state: { applyCount: number; status: string }): boolean {
  return state.applyCount > 0 && state.status !== 'WITHDRAWN';
}

/** True when the free text carries an e-mail address or phone number that masking would change. */
export function summaryCarriesContactDetails(summary: string): boolean {
  return maskContact(summary) !== summary;
}

function assertTenant(scope: Scope): void {
  if (!scope.tenantId || scope.tenantId.trim() === '') {
    throw new Error('recordContactLog: tenantId is required');
  }
}

export async function recordContactLog(
  scope: Scope,
  input: ContactLogInput,
): Promise<{ contactLog: ContactLogView } | { refused: ContactLogRefusal }> {
  assertTenant(scope);
  const parsed = ContactLogInputSchema.safeParse(input);
  if (!parsed.success) return { refused: 'INVALID_INPUT' };
  const { opportunityId, channel, summary, contactedAt } = parsed.data;
  const leadContactId = parsed.data.leadContactId ?? null;

  if (summaryCarriesContactDetails(summary)) return { refused: 'CONTACT_DETAILS_IN_SUMMARY' };

  return withTenant(scope.tenantId, async (tx: TenantTx) => {
    const opp = await tx.opportunity.findFirst({
      where: { id: opportunityId, tenantId: scope.tenantId, deletedAt: null },
      select: { status: true },
    });
    if (!opp) return { refused: 'NOT_FOUND' as const };

    // Person data: decide first, look the person up second (see the header, rule 1).
    if (leadContactId !== null) {
      const applyCount = await tx.decisionLog.count({
        where: { tenantId: scope.tenantId, opportunityId, kind: 'APPLY' },
      });
      if (!canProcessPersonData({ applyCount, status: opp.status })) {
        return { refused: 'NOT_APPLIED' as const };
      }
      const person = await tx.leadContact.findFirst({
        where: { id: leadContactId, tenantId: scope.tenantId, deletedAt: null },
        select: { id: true },
      });
      if (!person) return { refused: 'PERSON_NOT_FOUND' as const };
    }

    const row = await tx.contactLog.create({
      data: {
        tenantId: scope.tenantId,
        opportunityId,
        channel,
        leadContactId,
        summary,
        contactedAt: contactedAt ?? new Date(),
        createdById: scope.userId,
      },
      select: {
        id: true,
        opportunityId: true,
        channel: true,
        leadContactId: true,
        summary: true,
        contactedAt: true,
        createdById: true,
      },
    });
    return { contactLog: row as ContactLogView };
  });
}
