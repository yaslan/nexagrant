'use server';

import { revalidatePath } from 'next/cache';
import { z } from 'zod';

import { withTenant } from '@/lib/db';
import {
  AssignmentRefusedError,
  assignExpert,
  revokeExpertAssignment,
  setExpertEligibilityApproval,
  type AssignmentRefusal,
} from '@/lib/expert-assignment/server/admin';
import { requireTenantAction } from '@/lib/tenant';

/**
 * NG-439: Settings → Experts. The door is `manage_users` (TENANT_OWNER, TENANT_ADMIN), the same
 * permission as Settings → Members, where the expert is invited. A server action is a public POST
 * endpoint, so every field is parsed here and the tenant comes from the session only.
 */

export type AssignFormState =
  | { status: 'idle' }
  | { status: 'ok' }
  | { status: 'error'; code: AssignmentRefusal | 'invalid' };

const AssignForm = z.discriminatedUnion('targetKind', [
  z.object({
    targetKind: z.literal('call'),
    userId: z.string().trim().min(1).max(100),
    callIdentifier: z.string().trim().min(1).max(200),
  }),
  z.object({
    targetKind: z.literal('opportunity'),
    userId: z.string().trim().min(1).max(100),
    opportunityId: z.string().trim().min(1).max(100),
  }),
]);

const REFUSALS: readonly AssignmentRefusal[] = ['notExpert', 'targetNotFound', 'alreadyAssigned'];

/**
 * A refusal becomes one of the fixed codes the form translates; anything else is rethrown.
 * Two admins seating the same expert at once: the partial unique index refuses the second (P2002).
 * The code is looked up in a closed list, so no text of the caught error reaches the client.
 */
function refusalOf(error: unknown): AssignmentRefusal {
  if (error instanceof AssignmentRefusedError) {
    const code = REFUSALS.find((r) => r === error.reason);
    if (code) return code;
  }
  if ((error as { code?: unknown } | null)?.code === 'P2002') return 'alreadyAssigned';
  throw error;
}

export async function assignExpertAction(_prev: AssignFormState, formData: FormData): Promise<AssignFormState> {
  const scope = await requireTenantAction({ can: 'manage_users' });
  const parsed = AssignForm.safeParse({
    targetKind: formData.get('targetKind'),
    userId: formData.get('userId'),
    callIdentifier: formData.get('callIdentifier') ?? undefined,
    opportunityId: formData.get('opportunityId') ?? undefined,
  });
  if (!parsed.success) return { status: 'error', code: 'invalid' };
  const data = parsed.data;

  const refusal = await withTenant(scope.tenantId, (tx) =>
    assignExpert(tx, {
      tenantId: scope.tenantId,
      actorId: scope.userId,
      userId: data.userId,
      target:
        data.targetKind === 'call'
          ? { kind: 'call', callIdentifier: data.callIdentifier }
          : { kind: 'opportunity', opportunityId: data.opportunityId },
    })
  ).then(() => null, refusalOf);
  if (refusal) return { status: 'error', code: refusal };
  revalidatePath('/', 'layout');
  return { status: 'ok' };
}

const RevokeForm = z.object({ assignmentId: z.string().trim().min(1).max(100) });

export async function revokeExpertAssignmentAction(formData: FormData): Promise<void> {
  const scope = await requireTenantAction({ can: 'manage_users' });
  const parsed = RevokeForm.safeParse({ assignmentId: formData.get('assignmentId') });
  if (!parsed.success) return;
  await withTenant(scope.tenantId, (tx) =>
    revokeExpertAssignment(tx, {
      tenantId: scope.tenantId,
      actorId: scope.userId,
      assignmentId: parsed.data.assignmentId,
    })
  );
  revalidatePath('/', 'layout');
}

const EligibilityForm = z.object({ enabled: z.enum(['true', 'false']) });

export async function setEligibilityApprovalAction(formData: FormData): Promise<void> {
  const scope = await requireTenantAction({ can: 'manage_users' });
  const parsed = EligibilityForm.safeParse({ enabled: formData.get('enabled') });
  if (!parsed.success) return;
  await withTenant(scope.tenantId, (tx) =>
    setExpertEligibilityApproval(tx, {
      tenantId: scope.tenantId,
      actorId: scope.userId,
      enabled: parsed.data.enabled === 'true',
    })
  );
  revalidatePath('/', 'layout');
}
