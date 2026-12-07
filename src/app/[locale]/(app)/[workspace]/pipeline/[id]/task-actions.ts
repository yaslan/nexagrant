'use server';

import { z } from 'zod';
import { revalidatePath } from 'next/cache';

import { auth } from '@/lib/auth';
import { withTenant } from '@/lib/db';
import { errorMessage } from '@/lib/errors';
import { tenantScopeOf, type TenantScope, assertTenantActionWritable, assertTenantActionRole } from '@/lib/tenant';
import { resolveZone } from '@/components/calls/zoned-time';
import {
  OPPORTUNITY_TASK_STATUSES,
  createOpportunityTask,
  updateOpportunityTask,
  type TaskEntry,
  type TaskWriteRefusal,
} from '@/lib/k5-pipeline/opportunity-tasks';

/**
 * NG-464 — the write paths of the "tasks" tab on the opportunity detail page.
 *
 * The tenant and the creator come from the session, never from the browser. The assignee id does
 * come from the browser, so `opportunity-tasks.ts` checks it against this tenant's memberships
 * before anything is written (IDOR). Both actions need `edit_proposal`, the permission the effort
 * log and the card notes use (src/lib/rbac.ts).
 */

async function sessionScope(): Promise<TenantScope | null> {
  try {
    return tenantScopeOf(await auth());
  } catch (e) {
    console.warn(`[pipeline/task-actions] session lookup failed: ${errorMessage(e)}`);
    return null;
  }
}

/** A string Postgres can store: no NUL (22021) and no other control characters. */
const plainText = (max: number) => z.string().max(max).regex(/^[^\u0000-\u001f\u007f]*$/);

const TASK_TITLE_MAX = 200;

/**
 * `dueAt` is the UTC instant the browser computed from the user's local date-time input;
 * `dueTz` is the browser's IANA zone, kept so the page can show the due time in the zone it was
 * set in. An unknown zone is refused rather than stored.
 */
const CreateTaskInput = z
  .object({
    opportunityId: z.string().min(1).max(64),
    title: plainText(TASK_TITLE_MAX).refine((v) => v.trim().length > 0),
    assigneeUserId: z.string().min(1).max(64).nullable(),
    dueAt: z.string().datetime({ offset: true }).nullable(),
    dueTz: z.string().min(1).max(64).nullable(),
  })
  .strict()
  .refine((v) => v.dueTz === null || resolveZone(v.dueTz) === v.dueTz, { path: ['dueTz'] });

const UpdateTaskInput = z
  .object({
    taskId: z.string().min(1).max(64),
    status: z.enum(OPPORTUNITY_TASK_STATUSES).optional(),
    assigneeUserId: z.string().min(1).max(64).nullable().optional(),
  })
  .strict()
  .refine((v) => v.status !== undefined || v.assigneeUserId !== undefined);

export type TaskActionError = 'TENANT_SCOPE_REQUIRED' | 'TASK_INVALID_INPUT' | 'TASK_SAVE_FAILED' | TaskWriteRefusal;
export type TaskActionResult = { success: true; task: TaskEntry } | { success: false; error: TaskActionError };

function revalidateDetail() {
  try {
    revalidatePath('/[locale]/(app)/[workspace]/pipeline/[id]', 'page');
  } catch {}
}

export async function createOpportunityTaskAction(input: {
  opportunityId: string;
  title: string;
  assigneeUserId: string | null;
  dueAt: string | null;
  dueTz: string | null;
}): Promise<TaskActionResult> {
  const scope = await sessionScope();
  if (!scope) return { success: false, error: 'TENANT_SCOPE_REQUIRED' };
  // Read-only once a free pilot has ended (src/lib/billing/pilot.ts).
  await assertTenantActionWritable(scope.tenantId);
  assertTenantActionRole(scope, 'edit_proposal');
  const { tenantId, userId } = scope;

  const parsed = CreateTaskInput.safeParse(input);
  if (!parsed.success) return { success: false, error: 'TASK_INVALID_INPUT' };
  const dueAt = parsed.data.dueAt ? new Date(parsed.data.dueAt) : null;
  if (dueAt && Number.isNaN(dueAt.getTime())) return { success: false, error: 'TASK_INVALID_INPUT' };

  try {
    const outcome = await withTenant<TaskEntry | TaskWriteRefusal>(tenantId, (tx) =>
      createOpportunityTask(tx, {
        tenantId,
        opportunityId: parsed.data.opportunityId,
        createdByUserId: userId,
        title: parsed.data.title.trim(),
        assigneeUserId: parsed.data.assigneeUserId,
        dueAt,
        dueTz: parsed.data.dueTz,
      }),
    );
    if (typeof outcome === 'string') return { success: false, error: outcome };
    revalidateDetail();
    return { success: true, task: outcome };
  } catch (err) {
    console.warn(`[createOpportunityTaskAction] failed: ${errorMessage(err)}`);
    return { success: false, error: 'TASK_SAVE_FAILED' };
  }
}

export async function updateOpportunityTaskAction(input: {
  taskId: string;
  status?: (typeof OPPORTUNITY_TASK_STATUSES)[number];
  assigneeUserId?: string | null;
}): Promise<TaskActionResult> {
  const scope = await sessionScope();
  if (!scope) return { success: false, error: 'TENANT_SCOPE_REQUIRED' };
  await assertTenantActionWritable(scope.tenantId);
  assertTenantActionRole(scope, 'edit_proposal');
  const { tenantId } = scope;

  const parsed = UpdateTaskInput.safeParse(input);
  if (!parsed.success) return { success: false, error: 'TASK_INVALID_INPUT' };

  try {
    const outcome = await withTenant<TaskEntry | TaskWriteRefusal>(tenantId, (tx) =>
      updateOpportunityTask(tx, {
        tenantId,
        taskId: parsed.data.taskId,
        status: parsed.data.status,
        assigneeUserId: parsed.data.assigneeUserId,
      }),
    );
    if (typeof outcome === 'string') return { success: false, error: outcome };
    revalidateDetail();
    return { success: true, task: outcome };
  } catch (err) {
    console.warn(`[updateOpportunityTaskAction] failed: ${errorMessage(err)}`);
    return { success: false, error: 'TASK_SAVE_FAILED' };
  }
}
