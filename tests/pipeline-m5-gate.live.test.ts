import { afterAll, beforeAll, describe, expect, test, vi } from 'vitest';
import type { PrismaClient } from '@prisma/client';
import { envValue } from './helpers/dotenv';
import { assertRlsSubjectRole, requireRlsTestUrl, skipOrFailInCi } from './helpers/live-db-role';
import { raceBehindCallLock } from './helpers/call-lock';
import { presentIds } from './helpers/teardown-guard';

/**
 * NG-658 — the M5 module (Fırsatlar) gates every pipeline write, and one live opportunity exists per
 * call, on a real database over `fabrika_app` (NOBYPASSRLS, asserted). Nothing is mocked but the
 * session and the routing of `withTenant` to that client.
 *
 *  - M5 closed: every write refuses with MODULE_ACCESS_DENIED, and the tenant's rows (opportunities,
 *    notes, tasks, efforts, decisions, audit events, proposals) and the opportunity row itself are
 *    byte-for-byte the same before and after;
 *  - M5 open, call button (`fromCall`): a second request for the same call gets OPPORTUNITY_EXISTS
 *    and no row, sequentially and when two requests race; the match ignores case; an archived or
 *    withdrawn opportunity does not block a new one;
 *  - M5 open, manual form (no `fromCall`): duplicates still allowed, as before.
 *
 * `.live`: needs the docker-compose Postgres, `pnpm db:setup` and `pnpm db:rls-role`.
 */

const SUITE = 'pipeline-m5-gate.live';
const RLS_URL = envValue('DATABASE_URL_RLS_TEST');
const ADMIN_URL = envValue('DATABASE_URL');
const RUN = `ng658-${Date.now().toString(36)}`;

const state = vi.hoisted(() => ({ rls: undefined as PrismaClient | undefined }));
const session = vi.hoisted(() => ({ tenantId: '', userId: '', role: 'TENANT_OWNER' }));
vi.mock('@/lib/auth', () => ({
  auth: async () => ({ user: { id: session.userId }, tenantId: session.tenantId, role: session.role }),
}));
vi.mock('next/cache', () => ({ revalidatePath: () => undefined }));
// G0 scoring runs after a create and reads many tables; it is not what this suite measures.
vi.mock('@/lib/scoring/g0-compute', () => ({ rescoreOpportunityG0: async () => null }));

vi.mock('@/lib/db', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/db')>();
  return {
    ...actual,
    withTenant: (tenantId: string, cb: Parameters<typeof actual.withTenant>[1]) =>
      actual.withTenantOn(state.rls!, tenantId, cb),
  };
});

const { createDbClient } = await import('@/lib/db');
const actions = await import('@/app/[locale]/(app)/[workspace]/pipeline/actions');
const taskActions = await import('@/app/[locale]/(app)/[workspace]/pipeline/[id]/task-actions');
const { APPLICATION_DECLARATIONS } = await import('@/lib/k5-pipeline/applicationOutcome');

type Fixture = { tenantId: string; userId: string; workspaceId: string; workspaceSlug: string; opportunityId: string };

let admin: PrismaClient | undefined;
let ready = false;
let skipReason = '';
const tenants: string[] = [];
const users: string[] = [];
let closed: Fixture;
let open: Fixture;
let race: Fixture;
let manual: Fixture;
let archive: Fixture;

async function makeFixture(key: string, m5: 'ON' | 'OFF'): Promise<Fixture> {
  const tenant = await admin!.tenant.create({
    data: { name: `${RUN} ${key}`, slug: `${RUN}-${key}`, country: 'TR', kind: 'ORGANIZATION' },
    select: { id: true },
  });
  tenants.push(tenant.id);
  await admin!.moduleState.create({ data: { tenantId: tenant.id, moduleId: 'M5', status: m5, changedBy: 'ng658 test' } });
  const user = await admin!.user.create({ data: { email: `${RUN}-${key}@example.com`, name: `Yazar ${key}` } });
  users.push(user.id);
  await admin!.membership.create({ data: { tenantId: tenant.id, userId: user.id, role: 'TENANT_OWNER' } });
  const workspaceSlug = `${RUN}-${key}`;
  const workspace = await admin!.workspace.create({
    data: { tenantId: tenant.id, name: `${RUN} ${key}`, slug: workspaceSlug },
    select: { id: true },
  });
  const opportunity = await admin!.opportunity.create({
    data: { tenantId: tenant.id, workspaceId: workspace.id, title: `${RUN} ${key}` },
    select: { id: true },
  });
  return { tenantId: tenant.id, userId: user.id, workspaceId: workspace.id, workspaceSlug, opportunityId: opportunity.id };
}

function signIn(f: Fixture) {
  session.tenantId = f.tenantId;
  session.userId = f.userId;
  session.role = 'TENANT_OWNER';
}

/** Every row kind a pipeline write can create or change, for one tenant. */
async function footprint(tenantId: string) {
  const [opportunities, notes, tasks, efforts, decisions, audits, proposals] = await Promise.all([
    admin!.opportunity.count({ where: { tenantId } }),
    admin!.opportunityNote.count({ where: { tenantId } }),
    admin!.opportunityTask.count({ where: { tenantId } }),
    admin!.effort.count({ where: { tenantId } }),
    admin!.decisionLog.count({ where: { tenantId } }),
    admin!.auditEvent.count({ where: { tenantId } }),
    admin!.proposal.count({ where: { tenantId } }),
  ]);
  return { opportunities, notes, tasks, efforts, decisions, audits, proposals };
}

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
  closed = await makeFixture('closed', 'OFF');
  open = await makeFixture('open', 'ON');
  race = await makeFixture('race', 'ON');
  manual = await makeFixture('manual', 'ON');
  archive = await makeFixture('archive', 'ON');
  ready = true;
});

afterAll(async () => {
  if (admin) {
    await admin.auditEvent.deleteMany({ where: { tenantId: { in: presentIds(tenants) } } });
    await admin.workspace.deleteMany({ where: { tenantId: { in: presentIds(tenants) } } });
    await admin.tenant.deleteMany({ where: { id: { in: presentIds(tenants) } } });
    await admin.user.deleteMany({ where: { id: { in: presentIds(users) } } });
    await admin.$disconnect();
  }
  await state.rls?.$disconnect();
});

describe('M5 closed: each pipeline write is refused and leaves the tenant exactly as it was', () => {
  const attempts: [string, (f: Fixture) => Promise<unknown>][] = [
    ['createOpportunity', (f) => actions.createOpportunity({ workspaceSlug: f.workspaceSlug, title: 'Refused', topicId: 'CALL-OFF' })],
    [
      'createOpportunity from the call button',
      (f) => actions.createOpportunity({ workspaceSlug: f.workspaceSlug, title: 'Refused', topicId: 'CALL-OFF', fromCall: true }),
    ],
    ['assignOpportunityOwner', (f) => actions.assignOpportunityOwner({ opportunityId: f.opportunityId, ownerId: f.userId, ownerName: 'x' })],
    ['addOpportunityNote', (f) => actions.addOpportunityNote({ opportunityId: f.opportunityId, text: 'Refused' })],
    ['moveOpportunityStage', (f) => actions.moveOpportunityStage(f.opportunityId, 'G1')],
    [
      'evaluateOpportunityGate',
      (f) => actions.evaluateOpportunityGate({ opportunityId: f.opportunityId } as Parameters<typeof actions.evaluateOpportunityGate>[0]),
    ],
    ['archiveOpportunity', (f) => actions.archiveOpportunity({ opportunityId: f.opportunityId } as Parameters<typeof actions.archiveOpportunity>[0])],
    [
      'logEffort',
      (f) => actions.logEffort({ opportunityId: f.opportunityId, date: '2026-01-02', hours: 1, note: 'Refused' }),
    ],
    [
      'declareApplication',
      (f) =>
        actions.declareApplication({
          opportunityId: f.opportunityId,
          // The input must parse first (declareApplication validates before the session); a valid value.
          declaration: APPLICATION_DECLARATIONS[0]!,
        }),
    ],
    ['withdrawOpportunityAction', (f) => actions.withdrawOpportunityAction({ opportunityId: f.opportunityId, reason: 'Refused' })],
    ['reactivateOpportunityAction', (f) => actions.reactivateOpportunityAction({ opportunityId: f.opportunityId, reason: 'Refused' })],
    [
      'createOpportunityTaskAction',
      (f) =>
        taskActions.createOpportunityTaskAction({
          opportunityId: f.opportunityId,
          title: 'Refused',
          assigneeUserId: null,
          dueAt: null,
          dueTz: null,
        }),
    ],
    ['updateOpportunityTaskAction', () => taskActions.updateOpportunityTaskAction({ taskId: 'refused-task' })],
  ];

  for (const [name, attempt] of attempts) {
    test(`${name} is refused with MODULE_ACCESS_DENIED for M5, and writes nothing`, async (ctx) => {
      if (!ready) return ctx.skip(skipReason);
      signIn(closed);
      const beforeCounts = await footprint(closed.tenantId);
      const beforeRow = await admin!.opportunity.findUnique({ where: { id: closed.opportunityId } });

      await expect(attempt(closed)).rejects.toMatchObject({ code: 'MODULE_ACCESS_DENIED', moduleId: 'M5' });

      expect(await footprint(closed.tenantId)).toEqual(beforeCounts);
      expect(await admin!.opportunity.findUnique({ where: { id: closed.opportunityId } })).toEqual(beforeRow);
    });
  }
});

describe('M5 open: one live opportunity per call from the call button', () => {
  const CALL = 'HORIZON-OPEN-01';

  test('the second click on the same call gets OPPORTUNITY_EXISTS with the first opportunity, and no second row', async (ctx) => {
    if (!ready) return ctx.skip(skipReason);
    signIn(open);
    const first = await actions.createOpportunity({ workspaceSlug: open.workspaceSlug, title: 'Call', topicId: CALL, fromCall: true });
    expect(first.success).toBe(true);
    const firstId = first.success ? first.opportunity.id : '';

    const second = await actions.createOpportunity({ workspaceSlug: open.workspaceSlug, title: 'Call', topicId: CALL, fromCall: true });
    expect(second).toEqual({ success: false, error: 'OPPORTUNITY_EXISTS', opportunityId: firstId });

    const rows = await admin!.opportunity.findMany({ where: { tenantId: open.tenantId, topicId: CALL } });
    expect(rows).toHaveLength(1);
  });

  test('two requests for the same call at the same moment make one opportunity between them', async (ctx) => {
    if (!ready) return ctx.skip(skipReason);
    signIn(race);
    const CALL_RACE = 'HORIZON-RACE-01';
    const input = { workspaceSlug: race.workspaceSlug, title: 'Call', topicId: CALL_RACE, fromCall: true };

    const answers = await raceBehindCallLock(admin!, { workspaceId: race.workspaceId, ref: CALL_RACE }, [
      () => actions.createOpportunity(input),
      () => actions.createOpportunity(input),
    ]);
    // Both had to wait for the call lock: without it a request finishes while the test holds the lock.
    expect(answers.map((a) => a.waited)).toEqual([true, true]);
    const results = answers.map((a) => a.result);

    const created = results.filter((r) => r.success);
    const refused = results.filter((r) => !r.success);
    expect(created).toHaveLength(1);
    expect(refused).toEqual([{ success: false, error: 'OPPORTUNITY_EXISTS', opportunityId: created[0]!.success ? created[0]!.opportunity.id : '' }]);
    expect(await admin!.opportunity.count({ where: { tenantId: race.tenantId, topicId: CALL_RACE } })).toBe(1);
  });

  test('the match ignores case: a row stored in lower case blocks the call button for the upper-case call', async (ctx) => {
    if (!ready) return ctx.skip(skipReason);
    signIn(open);
    const stored = await admin!.opportunity.create({
      data: { tenantId: open.tenantId, workspaceId: open.workspaceId, title: 'Stored', topicId: 'horizon-case-01' },
      select: { id: true },
    });

    const res = await actions.createOpportunity({ workspaceSlug: open.workspaceSlug, title: 'Call', topicId: 'HORIZON-CASE-01', fromCall: true });
    expect(res).toEqual({ success: false, error: 'OPPORTUNITY_EXISTS', opportunityId: stored.id });
    expect(await admin!.opportunity.count({ where: { tenantId: open.tenantId, topicId: { equals: 'horizon-case-01', mode: 'insensitive' } } })).toBe(1);
  });

  test('an archived or withdrawn opportunity does not block a new one for the same call', async (ctx) => {
    if (!ready) return ctx.skip(skipReason);
    signIn(archive);
    const CALL_ARCH = 'HORIZON-ARCH-01';
    const first = await actions.createOpportunity({ workspaceSlug: archive.workspaceSlug, title: 'Call', topicId: CALL_ARCH, fromCall: true });
    expect(first.success).toBe(true);
    if (!first.success) return;
    await admin!.opportunity.update({ where: { id: first.opportunity.id }, data: { deletedAt: new Date(), deletionReason: 'archived_by_user' } });

    const afterArchive = await actions.createOpportunity({ workspaceSlug: archive.workspaceSlug, title: 'Call', topicId: CALL_ARCH, fromCall: true });
    expect(afterArchive.success).toBe(true);
    if (!afterArchive.success) return;
    await admin!.opportunity.update({ where: { id: afterArchive.opportunity.id }, data: { status: 'WITHDRAWN' } });

    const afterWithdraw = await actions.createOpportunity({ workspaceSlug: archive.workspaceSlug, title: 'Call', topicId: CALL_ARCH, fromCall: true });
    expect(afterWithdraw.success).toBe(true);
  });
});

describe('M5 open: the manual form keeps allowing a second opportunity for the same topic', () => {
  test('two manual creates with the same topic make two rows', async (ctx) => {
    if (!ready) return ctx.skip(skipReason);
    signIn(manual);
    const CALL_MANUAL = 'HORIZON-MANUAL-01';
    const one = await actions.createOpportunity({ workspaceSlug: manual.workspaceSlug, title: 'Manual 1', topicId: CALL_MANUAL });
    const two = await actions.createOpportunity({ workspaceSlug: manual.workspaceSlug, title: 'Manual 2', topicId: CALL_MANUAL });
    expect(one.success).toBe(true);
    expect(two.success).toBe(true);
    expect(await admin!.opportunity.count({ where: { tenantId: manual.tenantId, topicId: CALL_MANUAL } })).toBe(2);
  });
});
