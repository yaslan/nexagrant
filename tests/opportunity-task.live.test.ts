import { afterAll, beforeAll, describe, expect, test, vi } from 'vitest';
import type { PrismaClient } from '@prisma/client';
import { envValue } from './helpers/dotenv';
import { assertRlsSubjectRole, requireRlsTestUrl, skipOrFailInCi } from './helpers/live-db-role';
import { presentIds, requireId } from './helpers/teardown-guard';

/**
 * NG-464 — tasks on a pipeline card, on a real database, over `fabrika_app` (NOBYPASSRLS,
 * asserted). Nothing is mocked but the session and the routing of `withTenant` to that client.
 *
 *  - a task is a row: title, assignee, due instant + zone, status TODO, creator = session user;
 *  - the status moves TODO → IN_PROGRESS → DONE (doneAt stamped) → TODO (doneAt cleared), and the
 *    assignee can be changed or cleared;
 *  - the assignee must be a live member of this tenant reaching the card's workspace: another
 *    tenant's user, an erased account and a member barred from the workspace are refused (IDOR);
 *  - another tenant can neither read the tasks, add one to the card, update one, nor write a row in
 *    the first tenant's name (RLS) or attach a row to its opportunity (composite foreign key).
 *
 * `.live`: needs the docker-compose Postgres, `pnpm db:setup` and `pnpm db:rls-role`.
 */

const SUITE = 'opportunity-task.live';
const RLS_URL = envValue('DATABASE_URL_RLS_TEST');
const ADMIN_URL = envValue('DATABASE_URL');
const RUN = `ng464-${Date.now().toString(36)}`;

const state = vi.hoisted(() => ({ rls: undefined as PrismaClient | undefined }));
const session = vi.hoisted(() => ({ tenantId: '', userId: '', role: 'TENANT_OWNER' }));
vi.mock('@/lib/auth', () => ({
  auth: async () => ({ user: { id: session.userId }, tenantId: session.tenantId, role: session.role }),
}));
vi.mock('next/cache', () => ({ revalidatePath: () => undefined }));

vi.mock('@/lib/db', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/db')>();
  return {
    ...actual,
    withTenant: (tenantId: string, cb: Parameters<typeof actual.withTenant>[1]) =>
      actual.withTenantOn(state.rls!, tenantId, cb),
  };
});

const { createDbClient, withTenantOn } = await import('@/lib/db');
const actions = await import('@/app/[locale]/(app)/[workspace]/pipeline/[id]/task-actions');
const { listOpportunityTasks, listTaskAssignees } = await import('@/lib/k5-pipeline/opportunity-tasks');

type Fixture = { tenantId: string; userId: string; workspaceId: string; opportunityId: string };

let admin: PrismaClient | undefined;
let ready = false;
let skipReason = '';
const tenants: string[] = [];
const users: string[] = [];
let a: Fixture;
let b: Fixture;
/** A second member of tenant A, all workspaces. */
let colleague = '';
/** A member of tenant A limited to another workspace. */
let barred = '';
/** A member of tenant A whose account was erased. */
let erased = '';

async function makeUser(key: string, deletedAt: Date | null = null) {
  const user = await admin!.user.create({ data: { email: `${RUN}-${key}@example.com`, name: `Kişi ${key}`, deletedAt } });
  users.push(user.id);
  return user.id;
}

async function makeFixture(key: string): Promise<Fixture> {
  const tenant = await admin!.tenant.create({
    data: { name: `${RUN} ${key}`, slug: `${RUN}-${key}`, country: 'TR', kind: 'ORGANIZATION' },
    select: { id: true },
  });
  tenants.push(tenant.id);
  // NG-658: the pipeline writes need the M5 module on (assertModuleAccess('M5')).
  await admin!.moduleState.create({ data: { tenantId: tenant.id, moduleId: 'M5', status: 'ON', changedBy: 'ng658 test' } });
  const userId = await makeUser(key);
  await admin!.membership.create({ data: { tenantId: tenant.id, userId, role: 'TENANT_OWNER' } });
  const workspace = await admin!.workspace.create({
    data: { tenantId: tenant.id, name: `${RUN} ${key}`, slug: `${RUN}-${key}` },
    select: { id: true },
  });
  const opportunity = await admin!.opportunity.create({
    data: { tenantId: tenant.id, workspaceId: workspace.id, title: `${RUN} ${key}` },
    select: { id: true },
  });
  return { tenantId: tenant.id, userId, workspaceId: workspace.id, opportunityId: opportunity.id };
}

function signIn(f: Fixture) {
  session.tenantId = f.tenantId;
  session.userId = f.userId;
  session.role = 'TENANT_OWNER';
}

const DUE = '2027-01-15T14:00:00.000Z';

beforeAll(async () => {
  const rlsUrl = requireRlsTestUrl(RLS_URL, SUITE);
  if (!ADMIN_URL) skipOrFailInCi(SUITE, 'DATABASE_URL is not set');
  if (!rlsUrl || !ADMIN_URL) {
    skipReason = 'DATABASE_URL_RLS_TEST / DATABASE_URL not set. Run `pnpm db:rls-role`.';
    return;
  }
  state.rls = createDbClient(rlsUrl);
  admin = createDbClient(ADMIN_URL);
  try {
    await state.rls.$connect();
  } catch (e) {
    skipReason = `database unavailable: ${e instanceof Error ? e.message : String(e)}`;
    skipOrFailInCi(SUITE, skipReason);
    return;
  }
  await assertRlsSubjectRole(state.rls, SUITE);
  a = await makeFixture('a');
  b = await makeFixture('b');

  colleague = await makeUser('colleague');
  await admin.membership.create({ data: { tenantId: a.tenantId, userId: colleague, role: 'MEMBER' } });
  const other = await admin.workspace.create({
    data: { tenantId: a.tenantId, name: `${RUN} other`, slug: `${RUN}-other` },
    select: { id: true },
  });
  barred = await makeUser('barred');
  await admin.membership.create({ data: { tenantId: a.tenantId, userId: barred, role: 'MEMBER', workspaceIds: [other.id] } });
  erased = await makeUser('erased', new Date());
  await admin.membership.create({ data: { tenantId: a.tenantId, userId: erased, role: 'MEMBER' } });
  ready = true;
});

afterAll(async () => {
  if (admin) {
    // Tasks and opportunities go with the workspace / tenant (cascade).
    await admin.auditEvent.deleteMany({ where: { tenantId: { in: presentIds(tenants) } } });
    await admin.workspace.deleteMany({ where: { tenantId: { in: presentIds(tenants) } } });
    await admin.tenant.deleteMany({ where: { id: { in: presentIds(tenants) } } });
    await admin.user.deleteMany({ where: { id: { in: presentIds(users) } } });
    await admin.$disconnect();
  }
  await state.rls?.$disconnect();
});

describe('createOpportunityTaskAction', () => {
  test('a task is a row with its assignee, due instant and zone, created by the session user', async (ctx) => {
    if (!ready) return ctx.skip(skipReason);
    signIn(a);
    const res = await actions.createOpportunityTaskAction({
      opportunityId: a.opportunityId,
      title: '  Ortak mektuplarını topla  ',
      assigneeUserId: colleague,
      dueAt: DUE,
      dueTz: 'Europe/Istanbul',
    });
    expect(res.success).toBe(true);

    const rows = await admin!.opportunityTask.findMany({ where: { opportunityId: a.opportunityId } });
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      tenantId: a.tenantId,
      title: 'Ortak mektuplarını topla',
      assigneeUserId: colleague,
      createdByUserId: a.userId,
      dueTz: 'Europe/Istanbul',
      status: 'TODO',
      doneAt: null,
    });
    expect(rows[0]?.dueAt?.toISOString()).toBe(DUE);

    // What the detail page renders after a reload.
    const tasks = await withTenantOn(state.rls!, a.tenantId, (tx) => listOpportunityTasks(tx, a.tenantId, a.opportunityId));
    expect(tasks).toHaveLength(1);
    expect(tasks[0]).toMatchObject({ assigneeId: colleague, assigneeName: 'Kişi colleague', dueAt: DUE, status: 'TODO' });
  });

  test('status moves through TODO → IN_PROGRESS → DONE → TODO and the assignee can change', async (ctx) => {
    if (!ready) return ctx.skip(skipReason);
    signIn(a);
    const task = await admin!.opportunityTask.findFirstOrThrow({ where: { opportunityId: a.opportunityId } });

    expect((await actions.updateOpportunityTaskAction({ taskId: task.id, status: 'IN_PROGRESS' })).success).toBe(true);
    const done = await actions.updateOpportunityTaskAction({ taskId: task.id, status: 'DONE' });
    expect(done.success).toBe(true);
    const doneRow = await admin!.opportunityTask.findUniqueOrThrow({ where: { id: task.id } });
    expect(doneRow.status).toBe('DONE');
    expect(doneRow.doneAt).not.toBeNull();

    expect((await actions.updateOpportunityTaskAction({ taskId: task.id, status: 'TODO' })).success).toBe(true);
    expect(await admin!.opportunityTask.findUniqueOrThrow({ where: { id: task.id } })).toMatchObject({ status: 'TODO', doneAt: null });

    expect((await actions.updateOpportunityTaskAction({ taskId: task.id, assigneeUserId: a.userId })).success).toBe(true);
    expect((await admin!.opportunityTask.findUniqueOrThrow({ where: { id: task.id } })).assigneeUserId).toBe(a.userId);
    expect((await actions.updateOpportunityTaskAction({ taskId: task.id, assigneeUserId: null })).success).toBe(true);
    expect((await admin!.opportunityTask.findUniqueOrThrow({ where: { id: task.id } })).assigneeUserId).toBeNull();
  });

  test('the assignee must be a live member of this tenant reaching the workspace (IDOR)', async (ctx) => {
    if (!ready) return ctx.skip(skipReason);
    signIn(a);
    const before = await admin!.opportunityTask.count({ where: { opportunityId: a.opportunityId } });
    for (const assigneeUserId of [b.userId, barred, erased, `${RUN}-nobody`]) {
      const res = await actions.createOpportunityTaskAction({
        opportunityId: a.opportunityId,
        title: 'Yanlış kişiye',
        assigneeUserId,
        dueAt: null,
        dueTz: null,
      });
      expect(res, assigneeUserId).toEqual({ success: false, error: 'ASSIGNEE_NOT_MEMBER' });
    }
    expect(await admin!.opportunityTask.count({ where: { opportunityId: a.opportunityId } })).toBe(before);

    const task = await admin!.opportunityTask.findFirstOrThrow({ where: { opportunityId: a.opportunityId } });
    expect(await actions.updateOpportunityTaskAction({ taskId: task.id, assigneeUserId: b.userId })).toEqual({
      success: false,
      error: 'ASSIGNEE_NOT_MEMBER',
    });
    expect((await admin!.opportunityTask.findUniqueOrThrow({ where: { id: task.id } })).assigneeUserId).not.toBe(b.userId);

    // The picker offers the same people the server accepts.
    const picker = await withTenantOn(state.rls!, a.tenantId, (tx) => listTaskAssignees(tx, a.tenantId, a.workspaceId));
    expect(picker.map((m) => m.id).sort()).toEqual([a.userId, colleague].sort());
  });

  test('a task on an opportunity that is not there is refused, not reported as saved', async (ctx) => {
    if (!ready) return ctx.skip(skipReason);
    signIn(a);
    const gone = await admin!.opportunity.create({
      data: { tenantId: a.tenantId, workspaceId: a.workspaceId, title: `${RUN} gone`, deletedAt: new Date() },
      select: { id: true },
    });
    for (const opportunityId of [`${RUN}-missing`, gone.id]) {
      expect(
        await actions.createOpportunityTaskAction({ opportunityId, title: 'boşluğa', assigneeUserId: null, dueAt: null, dueTz: null }),
      ).toEqual({ success: false, error: 'OPPORTUNITY_NOT_FOUND' });
    }
    expect(await admin!.opportunityTask.count({ where: { opportunityId: gone.id } })).toBe(0);
  });

  test('another tenant can neither read, add to, update, nor write a row into the first tenant', async (ctx) => {
    if (!ready) return ctx.skip(skipReason);
    signIn(b);
    const task = await admin!.opportunityTask.findFirstOrThrow({ where: { opportunityId: a.opportunityId } });
    const before = await admin!.opportunityTask.count({ where: { opportunityId: a.opportunityId } });

    expect(
      await actions.createOpportunityTaskAction({
        opportunityId: a.opportunityId,
        title: 'başkasının',
        assigneeUserId: null,
        dueAt: null,
        dueTz: null,
      }),
    ).toEqual({ success: false, error: 'OPPORTUNITY_NOT_FOUND' });
    expect(await actions.updateOpportunityTaskAction({ taskId: task.id, status: 'DONE' })).toEqual({
      success: false,
      error: 'TASK_NOT_FOUND',
    });
    expect((await admin!.opportunityTask.findUniqueOrThrow({ where: { id: task.id } })).status).toBe(task.status);

    // RLS on read: tenant B sees none of A's tasks, even naming A.
    expect(
      await withTenantOn(state.rls!, b.tenantId, (tx) => tx.opportunityTask.count({ where: { tenantId: a.tenantId } })),
    ).toBe(0);
    // RLS on write: a row in A's name.
    await expect(
      withTenantOn(state.rls!, b.tenantId, (tx) =>
        tx.opportunityTask.create({ data: { tenantId: a.tenantId, opportunityId: a.opportunityId, title: 'sızma' } }),
      ),
    ).rejects.toThrow();
    // RLS on update: B names A's task directly.
    const { count } = await withTenantOn(state.rls!, b.tenantId, (tx) =>
      tx.opportunityTask.updateMany({ where: { id: requireId(task.id, 'task.id') }, data: { title: 'sızma' } }),
    );
    expect(count).toBe(0);
    // Composite foreign key: B's own tenantId on A's opportunity.
    await expect(
      withTenantOn(state.rls!, b.tenantId, (tx) =>
        tx.opportunityTask.create({ data: { tenantId: b.tenantId, opportunityId: a.opportunityId, title: 'sızma' } }),
      ),
    ).rejects.toThrow();
    expect(await admin!.opportunityTask.count({ where: { opportunityId: a.opportunityId } })).toBe(before);
  });

  test('an erased assignee leaves the task unassigned (SET NULL), the task stays', async (ctx) => {
    if (!ready) return ctx.skip(skipReason);
    signIn(a);
    const temp = await makeUser('temp');
    await admin!.membership.create({ data: { tenantId: a.tenantId, userId: temp, role: 'MEMBER' } });
    const res = await actions.createOpportunityTaskAction({
      opportunityId: a.opportunityId,
      title: 'Geçici kişiye',
      assigneeUserId: temp,
      dueAt: null,
      dueTz: null,
    });
    expect(res.success).toBe(true);
    const id = res.success ? res.task.id : '';
    await admin!.membership.deleteMany({ where: { userId: requireId(temp, 'temp') } });
    await admin!.user.delete({ where: { id: temp } });
    expect(await admin!.opportunityTask.findUniqueOrThrow({ where: { id } })).toMatchObject({ assigneeUserId: null });
  });
});
