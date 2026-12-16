'use server';

import { revalidatePath } from 'next/cache';
import { z } from 'zod';

import { withTenant } from '@/lib/db';
import {
  decideCallEligibility,
  EligibilityNotEnabledError,
  NotAssignedError,
} from '@/lib/expert-assignment/server/eligibility';
import { requireTenantAction } from '@/lib/tenant';

/**
 * NG-61: the expert's call eligibility decision. The role gate is `approve_call_eligibility`; the
 * row gate (assigned to this call) and the tenant setting are inside `decideCallEligibility`, which
 * writes nothing when either refuses. A refusal is not thrown to the browser: the page shows the
 * stored decision again after the revalidation.
 */

const DecisionForm = z.object({
  callId: z.string().min(1),
  decision: z.enum(['APPROVED', 'REJECTED']),
  note: z.string().max(500).optional(),
});

export async function decideEligibilityAction(formData: FormData): Promise<void> {
  const scope = await requireTenantAction({ can: 'approve_call_eligibility' });
  const parsed = DecisionForm.safeParse({
    callId: formData.get('callId'),
    decision: formData.get('decision'),
    note: formData.get('note') || undefined,
  });
  if (!parsed.success) return;

  try {
    await withTenant(scope.tenantId, (tx) =>
      decideCallEligibility(tx, {
        tenantId: scope.tenantId,
        userId: scope.userId,
        callId: parsed.data.callId,
        decision: parsed.data.decision,
        note: parsed.data.note ?? null,
      }),
      { userId: scope.userId }
    );
  } catch (error) {
    if (error instanceof EligibilityNotEnabledError || error instanceof NotAssignedError) return;
    throw error;
  }
  revalidatePath('/', 'layout');
}
