import type { OpportunityTaskStatus, Prisma } from '@prisma/client';
import type { TenantTx } from '@/lib/db';
import { isPresentId } from '@/lib/required-id';

/**
 * NG-464 — tasks on a pipeline card live in `OpportunityTask`, and this file is their one reader
 * and writer.
 *
 * Every function takes the caller's tenant transaction (`withTenant`), so RLS applies to the read
 * and the write, and `tenantId` is in every `where` as well (CLAUDE.md rule 1).
 *
 * The assignee id comes from the browser. `User` is not tenant-scoped and the foreign key to it
 * proves nothing about the tenant, so before a task is assigned the id is checked here against
 * this tenant's `Membership` rows: the person must be a live member of this tenant whose
 * membership covers the card's workspace. Anything else is refused as `ASSIGNEE_NOT_MEMBER`
 * (IDOR: another tenant's user id, an erased account, a member barred from that workspace).
 */

export const OPPORTUNITY_TASK_STATUSES = ['TODO', 'IN_PROGRESS', 'DONE'] as const satisfies readonly OpportunityTaskStatus[];

/** A task as the detail page draws it. Instants are ISO strings: the client formats them. */
export interface TaskEntry {
  id: string;
  title: string;
  status: OpportunityTaskStatus;
  /** `null` = unassigned, or the assignee's account was erased (SET NULL). */
  assigneeId: string | null;
  /** Display name of the assignee; empty when there is none on file. */
  assigneeName: string;
  /** UTC instant, or `null` when no due date was set. */
  dueAt: string | null;
  /** IANA zone the due date was set in; `null` shows UTC (ZonedDateTime). */
  dueTz: string | null;
  doneAt: string | null;
  createdAt: string;
}

/** A person a task can be assigned to. */
export interface TaskAssignee {
  id: string;
  name: string;
}

const TASK_SELECT = {
  id: true,
  title: true,
  status: true,
  assigneeUserId: true,
  dueAt: true,
  dueTz: true,
  doneAt: true,
  createdAt: true,
  assignee: { select: { name: true, email: true } },
} satisfies Prisma.OpportunityTaskSelect;

type TaskRow = Prisma.OpportunityTaskGetPayload<{ select: typeof TASK_SELECT }>;

/** Oldest first, the id breaking a same-millisecond tie. */
const TASK_ORDER = [{ createdAt: 'asc' }, { id: 'asc' }] satisfies Prisma.OpportunityTaskOrderByWithRelationInput[];

export function toTaskEntry(row: TaskRow): TaskEntry {
  return {
    id: row.id,
    title: row.title,
    status: row.status,
    assigneeId: row.assigneeUserId,
    assigneeName: row.assignee?.name || row.assignee?.email || '',
    dueAt: row.dueAt?.toISOString() ?? null,
    dueTz: row.dueTz,
    doneAt: row.doneAt?.toISOString() ?? null,
    createdAt: row.createdAt.toISOString(),
  };
}

/**
 * Whether a membership reaches a workspace: an empty `workspaceIds` means every workspace of the
 * tenant (schema comment on `Membership.workspaceIds`).
 */
export function memberCoversWorkspace(workspaceIds: readonly string[], workspaceId: string): boolean {
  return workspaceIds.length === 0 || workspaceIds.includes(workspaceId);
}

/**
 * `doneAt` after a status change: stamped when a task becomes DONE, kept while it stays DONE,
 * cleared when it is reopened.
 */
export function nextDoneAt(status: OpportunityTaskStatus, previous: Date | null, now: Date): Date | null {
  if (status !== 'DONE') return null;
  return previous ?? now;
}

/**
 * The UTC instant of a `<input type="datetime-local">` value (`YYYY-MM-DDTHH:mm`), read in the
 * runtime's own zone — the browser's, where this is called — together with that zone. Empty
 * input = no due date; anything else that does not parse is `null` too, and the form refuses it.
 */
export function toDueInstant(local: string, zone: string): { dueAt: string; dueTz: string } | null {
  if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2})?$/.test(local)) return null;
  const date = new Date(local);
  if (Number.isNaN(date.getTime())) return null;
  return { dueAt: date.toISOString(), dueTz: zone };
}

/** The tasks of one opportunity, oldest first. */
export async function listOpportunityTasks(tx: TenantTx, tenantId: string, opportunityId: string): Promise<TaskEntry[]> {
  const rows = await tx.opportunityTask.findMany({
    where: { tenantId, opportunityId },
    orderBy: TASK_ORDER,
    select: TASK_SELECT,
  });
  return rows.map(toTaskEntry);
}

/** The live members of this tenant whose membership covers `workspaceId`: the assignee picker. */
export async function listTaskAssignees(tx: TenantTx, tenantId: string, workspaceId: string): Promise<TaskAssignee[]> {
  const rows = await tx.membership.findMany({
    where: { tenantId, user: { deletedAt: null } },
    select: { userId: true, workspaceIds: true, user: { select: { name: true, email: true } } },
    orderBy: { createdAt: 'asc' },
  });
  return rows
    .filter((m) => memberCoversWorkspace(m.workspaceIds, workspaceId))
    .map((m) => ({ id: m.userId, name: m.user.name || m.user.email }));
}

async function isAssignableMember(tx: TenantTx, tenantId: string, workspaceId: string, userId: string): Promise<boolean> {
  const membership = await tx.membership.findFirst({
    where: { tenantId, userId, user: { deletedAt: null } },
    select: { workspaceIds: true },
  });
  return membership !== null && memberCoversWorkspace(membership.workspaceIds, workspaceId);
}

export type TaskWriteRefusal = 'OPPORTUNITY_NOT_FOUND' | 'TASK_NOT_FOUND' | 'ASSIGNEE_NOT_MEMBER';

/**
 * Creates one task on a live opportunity of this tenant. `createdByUserId` is the session user.
 * Refuses an opportunity that is not a live one of this tenant, and an assignee who is not an
 * assignable member (see the file comment).
 */
export async function createOpportunityTask(
  tx: TenantTx,
  input: {
    tenantId: string;
    opportunityId: string;
    createdByUserId: string;
    title: string;
    assigneeUserId: string | null;
    dueAt: Date | null;
    dueTz: string | null;
  },
): Promise<TaskEntry | TaskWriteRefusal> {
  const opportunity = await tx.opportunity.findFirst({
    where: { id: input.opportunityId, tenantId: input.tenantId, deletedAt: null },
    select: { id: true, workspaceId: true },
  });
  if (!opportunity) return 'OPPORTUNITY_NOT_FOUND';

  if (input.assigneeUserId && !(await isAssignableMember(tx, input.tenantId, opportunity.workspaceId, input.assigneeUserId))) {
    return 'ASSIGNEE_NOT_MEMBER';
  }

  const row = await tx.opportunityTask.create({
    data: {
      tenantId: input.tenantId,
      opportunityId: opportunity.id,
      title: input.title,
      assigneeUserId: input.assigneeUserId,
      dueAt: input.dueAt,
      dueTz: input.dueAt ? input.dueTz : null,
      createdByUserId: input.createdByUserId,
    },
    select: TASK_SELECT,
  });
  return toTaskEntry(row);
}

/** How a task title is compared for a template step: trimmed, inner spaces collapsed, Turkish lower case. */
export function normalizeTaskTitle(title: string): string {
  return title.trim().replace(/\s+/g, ' ').toLocaleLowerCase('tr-TR');
}

export type TemplateTaskOutcome = { created: boolean; task: TaskEntry };

/**
 * NG-626 — creates one template step on a card, unless a task of the card already has one of the
 * step's titles (`knownTitles`: the step's text in every catalog language, read on the server).
 *
 * The opportunity row is locked (`SELECT … FOR UPDATE`) before the check, so two requests for the
 * same step, from two tabs or a double click, run one after the other and the second one sees the
 * first one's task: "already there", never a second copy. The check and the write share the caller's
 * tenant transaction. A manual task (no template flag) does not come here and is not checked.
 */
export async function createTemplateTaskOnce(
  tx: TenantTx,
  input: Parameters<typeof createOpportunityTask>[1] & { knownTitles: readonly string[] },
): Promise<TemplateTaskOutcome | TaskWriteRefusal> {
  if (!isPresentId(input.tenantId) || !isPresentId(input.opportunityId)) return 'OPPORTUNITY_NOT_FOUND';
  const locked = await tx.$queryRaw<{ id: string }[]>`SELECT "id" FROM "Opportunity" WHERE "tenantId" = ${input.tenantId} AND "id" = ${input.opportunityId} AND "deletedAt" IS NULL FOR UPDATE`;
  if (locked.length === 0) return 'OPPORTUNITY_NOT_FOUND';

  const wanted = new Set(input.knownTitles.map(normalizeTaskTitle));
  const existing = await tx.opportunityTask.findMany({
    where: { tenantId: input.tenantId, opportunityId: input.opportunityId },
    orderBy: TASK_ORDER,
    select: TASK_SELECT,
  });
  const hit = existing.find((row) => wanted.has(normalizeTaskTitle(row.title)));
  if (hit) return { created: false, task: toTaskEntry(hit) };

  const made = await createOpportunityTask(tx, input);
  if (typeof made === 'string') return made;
  return { created: true, task: made };
}

/**
 * Changes a task's status and/or assignee. A field left `undefined` is not touched;
 * `assigneeUserId: null` unassigns. The task must belong to a live opportunity of this tenant.
 */
export async function updateOpportunityTask(
  tx: TenantTx,
  input: {
    tenantId: string;
    taskId: string;
    status?: OpportunityTaskStatus;
    assigneeUserId?: string | null;
    now?: Date;
  },
): Promise<TaskEntry | TaskWriteRefusal> {
  // An `undefined` id drops out of a Prisma `where` and the updateMany below would cover every
  // task of the tenant (src/lib/required-id.ts, tests/where-guard-src.test.ts).
  const tenantId = input.tenantId;
  if (!isPresentId(tenantId) || !isPresentId(input.taskId)) return 'TASK_NOT_FOUND';
  const task = await tx.opportunityTask.findFirst({
    where: { id: input.taskId, tenantId, opportunity: { deletedAt: null } },
    select: { id: true, doneAt: true, opportunity: { select: { workspaceId: true } } },
  });
  if (!task) return 'TASK_NOT_FOUND';
  const taskId = task.id;
  if (!isPresentId(taskId)) return 'TASK_NOT_FOUND';

  if (
    input.assigneeUserId &&
    !(await isAssignableMember(tx, tenantId, task.opportunity.workspaceId, input.assigneeUserId))
  ) {
    return 'ASSIGNEE_NOT_MEMBER';
  }

  const data: Prisma.OpportunityTaskUncheckedUpdateInput = {};
  if (input.status !== undefined) {
    data.status = input.status;
    data.doneAt = nextDoneAt(input.status, task.doneAt, input.now ?? new Date());
  }
  if (input.assigneeUserId !== undefined) data.assigneeUserId = input.assigneeUserId;

  // updateMany + tenantId, never update by a guessable id alone.
  const { count } = await tx.opportunityTask.updateMany({ where: { id: taskId, tenantId }, data });
  if (count !== 1) return 'TASK_NOT_FOUND';

  const row = await tx.opportunityTask.findFirst({ where: { id: taskId, tenantId }, select: TASK_SELECT });
  return row ? toTaskEntry(row) : 'TASK_NOT_FOUND';
}
