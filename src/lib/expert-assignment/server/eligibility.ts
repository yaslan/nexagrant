import type { TenantTx } from '@/lib/db';

import { requireActionId } from '@/lib/required-id';

import { isAssigned } from './access';

/**
 * NG-61: the call eligibility decision of an expert ("çağrı uygunluk onayı"). Only when the tenant
 * has switched the setting on (TenantProfile.expertEligibilityApprovalEnabled, default off, K-patron
 * 04.12.2026 decision 3), only for a call the expert is assigned to, and only as an internal
 * pre-assessment: the stored value is a decision, never a score.
 */

export type EligibilityDecision = 'APPROVED' | 'REJECTED';

/** The tenant has not switched the expert eligibility approval on. */
export class EligibilityNotEnabledError extends Error {
  readonly code = 'EXPERT_ELIGIBILITY_DISABLED';
  constructor() {
    super('Expert eligibility approval is not enabled for this tenant.');
    this.name = 'EligibilityNotEnabledError';
  }
}

/** The caller is not assigned to the call (or no longer an EXPERT). The page answers notFound. */
export class NotAssignedError extends Error {
  readonly code = 'EXPERT_NOT_ASSIGNED';
  constructor() {
    super('Not assigned to this call.');
    this.name = 'NotAssignedError';
  }
}

export interface DecideCallEligibilityInput {
  tenantId: string;
  userId: string;
  callId: string;
  decision: EligibilityDecision;
  note?: string | null;
  now?: Date;
}

/**
 * Records the decision on the caller's live assignment row for the call, then writes an AuditEvent.
 * Refuses (and writes nothing) when the setting is off or the call is not assigned to the caller.
 */
export async function decideCallEligibility(tx: TenantTx, input: DecideCallEligibilityInput): Promise<void> {
  const profile = await tx.tenantProfile.findUnique({
    where: { tenantId: input.tenantId },
    select: { expertEligibilityApprovalEnabled: true },
  });
  if (profile?.expertEligibilityApprovalEnabled !== true) throw new EligibilityNotEnabledError();

  // Ids from the client: a missing one would drop out of the where and reach other rows (where-guard).
  const tenantId = requireActionId(input.tenantId, 'tenantId');
  const userId = requireActionId(input.userId, 'userId');
  const callId = requireActionId(input.callId, 'callId');

  const assigned = await isAssigned(tx, tenantId, userId, { callId });
  if (!assigned) throw new NotAssignedError();

  // The partial unique index (add-expert-assignment.sql) keeps one live row per expert and call.
  const updated = await tx.expertAssignment.updateMany({
    where: { tenantId, userId, callId, revokedAt: null },
    data: {
      eligibilityDecision: input.decision,
      eligibilityDecidedAt: input.now ?? new Date(),
      eligibilityNote: input.note ?? null,
    },
  });
  if (updated.count !== 1) throw new NotAssignedError();

  await tx.auditEvent.create({
    data: {
      tenantId,
      actorId: userId,
      type: 'expert.call.eligibility.decided',
      target: input.callId,
      data: { decision: input.decision },
    },
  });
}
