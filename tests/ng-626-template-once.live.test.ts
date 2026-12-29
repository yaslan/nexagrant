import { afterAll, beforeAll, describe, expect, test, vi } from 'vitest';
import type { PrismaClient } from '@prisma/client';
import { envValue } from './helpers/dotenv';
import { assertRlsSubjectRole, requireRlsTestUrl, skipOrFailInCi } from './helpers/live-db-role';
import { presentIds } from './helpers/teardown-guard';
import trMessages from '../messages/tr.json';
import enMessages from '../messages/en.json';

/**
 * NG-626 — the T-6 plan template on a real database, over `fabrika_app` (NOBYPASSRLS, asserted).
 * Only the session is replaced. Measures, through the create action:
 *
 *  - N concurrent requests for the same step create ONE task (the card row lock serialises them);
 *  - a step the card already has is answered "already there" (`created: false`), in either catalog language;
 *  - a manual task with the same title (no template flag) is still allowed: the check is for templates only;
 *  - a title that is not one of the step's catalog titles is refused (`TASK_INVALID_INPUT`), so a
 *    browser cannot plant arbitrary titles through the template path;
 *  - another tenant's opportunity is refused (`OPPORTUNITY_NOT_FOUND`) and nothing is written there.
 *
 * `.live`: needs the docker-compose Postgres, `pnpm db:setup` and `pnpm db:rls-role`.
 */

const SUITE = 'ng-626-template-once.live';
const RLS_URL = envValue('DATABASE_URL_RLS_TEST');
const ADMIN_URL = envValue('DATABASE_URL');
const RUN = `ng626-${Date.now().toString(36)}`;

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

const { createDbClient } = await import('@/lib/db');
const actions = await import('@/app/[locale]/(app)/[workspace]/pipeline/[id]/task-actions');
const { titlesFromCatalogs } = await import('@/app/[locale]/(app)/[workspace]/pipeline/[id]/task-template');

const TITLES = titlesFromCatalogs([trMessages, enMessages]);

type Fixture = { tenantId: string; userId: string; workspaceId: string; opportunityId: string };

let admin: PrismaClient | undefined;
let ready = false;
let skipReason = '';
const tenants: string[] = [];
const users: string[] = [];
let a: Fixture;
let b: Fixture;

async function makeFixture(key: string): Promise<Fixture> {
  const tenant = await admin!.tenant.create({
    data: { name: `${RUN} ${key}`, slug: `${RUN}-${key}`, country: 'TR', kind: 'ORGANIZATION' },
    select: { id: true },
  });
  tenants.push(tenant.id);
  // NG-658: the pipeline writes need the M5 module on (assertModuleAccess('M5')).
  await admin!.moduleState.create({ data: { tenantId: tenant.id, moduleId: 'M5', status: 'ON', changedBy: 'ng658 test' } });
  const user = await admin!.user.create({ data: { email: `${RUN}-${key}@example.com`, name: `Kişi ${key}` }, select: { id: true } });
  users.push(user.id);
  await admin!.membership.create({ data: { tenantId: tenant.id, userId: user.id, role: 'TENANT_OWNER' } });
  const workspace = await admin!.workspace.create({
    data: { tenantId: tenant.id, name: `${RUN} ${key}`, slug: `${RUN}-${key}` },
    select: { id: true },
  });
  const opportunity = await admin!.opportunity.create({
    data: { tenantId: tenant.id, workspaceId: workspace.id, title: `${RUN} ${key}` },
    select: { id: true },
  });
  return { tenantId: tenant.id, userId: user.id, workspaceId: workspace.id, opportunityId: opportunity.id };
}

function signIn(f: Fixture) {
  session.tenantId = f.tenantId;
  session.userId = f.userId;
  session.role = 'TENANT_OWNER';
}

function templateInput(f: Fixture, stepId: 't6' | 't5' | 't4', title: string) {
  return { opportunityId: f.opportunityId, title, assigneeUserId: null, dueAt: null, dueTz: null, templateStepId: stepId };
}

async function countTitled(f: Fixture, title: string): Promise<number> {
  return admin!.opportunityTask.count({ where: { tenantId: f.tenantId, opportunityId: f.opportunityId, title } });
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
  a = await makeFixture('a');
  b = await makeFixture('b');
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

describe('NG-626 template step: one task per step, however many requests', () => {
  test('N concurrent requests for the same step create exactly one task', async (ctx) => {
    if (!ready) ctx.skip(skipReason);
    signIn(a);
    const title = TITLES.t6[0]!;
    const results = await Promise.all(
      Array.from({ length: 6 }, () => actions.createOpportunityTaskAction(templateInput(a, 't6', title))),
    );
    expect(results.every((r) => r.success)).toBe(true);
    expect(results.filter((r) => r.success && r.created === true)).toHaveLength(1);
    expect(results.filter((r) => r.success && r.created === false)).toHaveLength(5);
    expect(await countTitled(a, title)).toBe(1);
  });

  test('the step already on the card is answered "already there" in the other catalog language', async (ctx) => {
    if (!ready) ctx.skip(skipReason);
    signIn(a);
    const enTitle = TITLES.t6.find((t) => t !== TITLES.t6[0]);
    expect(enTitle).toBeTruthy();
    const res = await actions.createOpportunityTaskAction(templateInput(a, 't6', enTitle!));
    expect(res).toMatchObject({ success: true, created: false });
    expect(await admin!.opportunityTask.count({ where: { tenantId: a.tenantId, opportunityId: a.opportunityId } })).toBe(1);
  });

  test('the three steps create three tasks, each once', async (ctx) => {
    if (!ready) ctx.skip(skipReason);
    signIn(a);
    for (const step of ['t5', 't4'] as const) {
      const title = TITLES[step][0]!;
      const [x, y] = await Promise.all([
        actions.createOpportunityTaskAction(templateInput(a, step, title)),
        actions.createOpportunityTaskAction(templateInput(a, step, title)),
      ]);
      expect([x, y].filter((r) => r.success && r.created === true)).toHaveLength(1);
      expect(await countTitled(a, title)).toBe(1);
    }
    expect(await admin!.opportunityTask.count({ where: { tenantId: a.tenantId, opportunityId: a.opportunityId } })).toBe(3);
  });

  test('a manual task with the same title is still allowed (no template flag, no check)', async (ctx) => {
    if (!ready) ctx.skip(skipReason);
    signIn(a);
    const title = TITLES.t6[0]!;
    const res = await actions.createOpportunityTaskAction({
      opportunityId: a.opportunityId,
      title,
      assigneeUserId: null,
      dueAt: null,
      dueTz: null,
    });
    expect(res).toMatchObject({ success: true, created: true });
    expect(await countTitled(a, title)).toBe(2);
  });

  test('a title that is not one of the step catalog titles is refused as a stale template step', async (ctx) => {
    if (!ready) ctx.skip(skipReason);
    signIn(b);
    const res = await actions.createOpportunityTaskAction(templateInput(b, 't6', 'Rastgele başlık'));
    expect(res).toEqual({ success: false, error: 'TEMPLATE_STEP_UNKNOWN' });
    expect(await admin!.opportunityTask.count({ where: { tenantId: b.tenantId } })).toBe(0);
  });

  test('the stored title is the catalog text, not the browser spelling', async (ctx) => {
    if (!ready) ctx.skip(skipReason);
    signIn(b);
    const res = await actions.createOpportunityTaskAction(templateInput(b, 't5', '  ORTAKLARI   belirle '));
    expect(res).toMatchObject({ success: true, created: true, task: { title: TITLES.t5[0] } });
    expect(await countTitled(b, TITLES.t5[0]!)).toBe(1);
  });

  test("another tenant's opportunity is refused and nothing is written there", async (ctx) => {
    if (!ready) ctx.skip(skipReason);
    signIn(b);
    const res = await actions.createOpportunityTaskAction({ ...templateInput(b, 't6', TITLES.t6[0]!), opportunityId: a.opportunityId });
    expect(res).toEqual({ success: false, error: 'OPPORTUNITY_NOT_FOUND' });
    expect(await countTitled(a, TITLES.t6[0]!)).toBe(2);
  });

  // Last on purpose: it adds a task to tenant b, and the refused-title test above counts tenant b's tasks.
  test('a manual "identify partners" on the card stops the T-5 template from creating a second one (R-2, tr-TR fold)', async (ctx) => {
    if (!ready) ctx.skip(skipReason);
    signIn(b);
    const opp = await admin!.opportunity.create({
      data: { tenantId: b.tenantId, workspaceId: b.workspaceId, title: `${RUN} manual-t5` },
      select: { id: true },
    });
    const manual = await actions.createOpportunityTaskAction({
      opportunityId: opp.id,
      title: 'identify partners',
      assigneeUserId: null,
      dueAt: null,
      dueTz: null,
    });
    expect(manual).toMatchObject({ success: true, created: true });
    const res = await actions.createOpportunityTaskAction({ ...templateInput(b, 't5', TITLES.t5[0]!), opportunityId: opp.id });
    expect(res).toMatchObject({ success: true, created: false });
    expect(await admin!.opportunityTask.count({ where: { tenantId: b.tenantId, opportunityId: opp.id } })).toBe(1);
  });
});
