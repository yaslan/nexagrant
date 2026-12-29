import { afterAll, beforeAll, describe, expect, test, vi } from 'vitest';
import type { PrismaClient } from '@prisma/client';
import { envValue } from './helpers/dotenv';
import { assertRlsSubjectRole, requireRlsTestUrl, skipOrFailInCi } from './helpers/live-db-role';
import { presentIds } from './helpers/teardown-guard';

/**
 * NG-666 — the module gate on the opportunity writes NG-658 left without one, on a real database over
 * `fabrika_app` (NOBYPASSRLS, asserted). Only the session, `revalidatePath` and the routing of
 * `withTenant` to that client are replaced; the gate, the plan and the writes are real.
 *
 *  - concept notes (createConceptNote, saveSectionContent, updateNoteStatus): M2;
 *  - PUT internal-approval: M5, the module of the only screen that writes it;
 *  - PUT budget-shares: M8, the module that owns the seat the share hangs on.
 *
 * Module closed: refused, no row added or changed. The role is checked first, so a role that may not
 * write hears about the role. Module open: the write works as before. EU Login / LEAR
 * (`/api/org-readiness`) belongs to no module and stays open.
 *
 * Also here, NG-658 Ö-8: the CALL_ALREADY_HAS_LIVE answer names the live opportunity only to a role
 * that may view opportunities.
 *
 * `.live`: needs the docker-compose Postgres, `pnpm db:setup` and `pnpm db:rls-role`.
 */

const SUITE = 'ng666-module-gate.live';
const RLS_URL = envValue('DATABASE_URL_RLS_TEST');
const ADMIN_URL = envValue('DATABASE_URL');
const RUN = `ng666-${Date.now().toString(36)}`;
const MODULES = ['M2', 'M5', 'M8'] as const;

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
const notes = await import('@/app/[locale]/(app)/[workspace]/concept-notes/actions');
const pipeline = await import('@/app/[locale]/(app)/[workspace]/pipeline/actions');
const approvalRoute = await import('@/app/api/opportunities/[id]/internal-approval/route');
const sharesRoute = await import('@/app/api/opportunities/[id]/budget-shares/route');
const readinessRoute = await import('@/app/api/org-readiness/route');

type Fixture = {
  tenantId: string;
  userId: string;
  workspaceId: string;
  opportunityId: string;
  templateId: string;
  noteId: string;
  seatId: string;
};

let admin: PrismaClient | undefined;
let ready = false;
let skipReason = '';
const tenants: string[] = [];
const users: string[] = [];
let closed: Fixture;
let open: Fixture;
let noPlan: Fixture;

async function makeFixture(key: string, status: 'ON' | 'OFF', planId?: string): Promise<Fixture> {
  const tenant = await admin!.tenant.create({
    data: { name: `${RUN} ${key}`, slug: `${RUN}-${key}`, country: 'TR', kind: 'ORGANIZATION' },
    select: { id: true },
  });
  const tenantId = tenant.id;
  tenants.push(tenantId);
  if (planId) await admin!.subscription.create({ data: { tenantId, planId, status: 'ACTIVE' } });
  await admin!.moduleState.createMany({
    data: MODULES.map((moduleId) => ({ tenantId, moduleId, status, changedBy: 'ng666 test' })),
  });
  const user = await admin!.user.create({ data: { email: `${RUN}-${key}@example.com`, name: `Yazar ${key}` } });
  users.push(user.id);
  await admin!.membership.create({ data: { tenantId, userId: user.id, role: 'TENANT_OWNER' } });
  const workspace = await admin!.workspace.create({
    data: { tenantId, name: `${RUN} ${key}`, slug: `${RUN}-${key}` },
    select: { id: true },
  });
  const opportunity = await admin!.opportunity.create({
    data: { tenantId, workspaceId: workspace.id, title: `${RUN} ${key}`, ownerId: user.id },
    select: { id: true },
  });
  const template = await admin!.conceptTemplate.create({
    data: {
      tenantId,
      key: `${RUN}-${key}`,
      name: key,
      version: '1',
      schema: [{ key: 'summary', labelKey: 'Summary', maxWords: 50, promptKey: 'p' }],
    },
    select: { id: true },
  });
  const note = await admin!.conceptNote.create({
    data: { tenantId, opportunityId: opportunity.id, templateId: template.id, content: { summary: 'before' }, createdBy: user.id },
    select: { id: true },
  });
  const seat = await admin!.consortiumSeat.create({
    data: { tenantId, opportunityId: opportunity.id, roleKey: 'research' },
    select: { id: true },
  });
  return {
    tenantId,
    userId: user.id,
    workspaceId: workspace.id,
    opportunityId: opportunity.id,
    templateId: template.id,
    noteId: note.id,
    seatId: seat.id,
  };
}

function signIn(f: Fixture, role = 'TENANT_OWNER') {
  session.tenantId = f.tenantId;
  session.userId = f.userId;
  session.role = role;
}

/** Every row these writes can add or change, contents included, for one tenant. */
async function snapshot(tenantId: string): Promise<string> {
  const by = { where: { tenantId }, orderBy: { id: 'asc' as const } };
  const rows = {
    conceptNote: await admin!.conceptNote.findMany(by),
    internalApproval: await admin!.internalApproval.findMany(by),
    partnerBudgetShare: await admin!.partnerBudgetShare.findMany(by),
    auditEvent: await admin!.auditEvent.findMany(by),
  };
  return JSON.stringify(rows, (_k, v) => (typeof v === 'bigint' ? v.toString() : v));
}

const put = (body: unknown) => new Request('http://local/x', { method: 'PUT', body: JSON.stringify(body) });
const params = (f: Fixture) => ({ params: Promise.resolve({ id: f.opportunityId }) });

const NOTE_WRITES: [string, (f: Fixture) => Promise<unknown>][] = [
  ['createConceptNote', (f) => notes.createConceptNote(f.opportunityId, f.templateId)],
  ['saveSectionContent', (f) => notes.saveSectionContent(f.noteId, 'summary', 'after')],
  ['updateNoteStatus', (f) => notes.updateNoteStatus(f.noteId, 'review')],
];
const approve = (f: Fixture) =>
  approvalRoute.PUT(put({ approved: true, cofinancingCents: 100, decisionRef: null, decisionAt: null }), params(f));
const share = (f: Fixture) =>
  sharesRoute.PUT(put({ seatId: f.seatId, minCents: 1, maxCents: 2, agreed: true, expectedOrganizationId: null }), params(f));
const ROUTE_WRITES: [string, 'M5' | 'M8', (f: Fixture) => Promise<Response>][] = [
  ['PUT internal-approval', 'M5', approve],
  ['PUT budget-shares', 'M8', share],
];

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
  closed = await makeFixture('closed', 'OFF', 'pro');
  open = await makeFixture('open', 'ON', 'pro');
  // Switched on, but the free plan does not include M8.
  noPlan = await makeFixture('noplan', 'ON');
  ready = true;
});

afterAll(async () => {
  if (admin) {
    const where = { tenantId: { in: presentIds(tenants) } };
    await admin.auditEvent.deleteMany({ where });
    await admin.conceptNote.deleteMany({ where });
    await admin.conceptTemplate.deleteMany({ where });
    await admin.workspace.deleteMany({ where });
    await admin.tenant.deleteMany({ where: { id: { in: presentIds(tenants) } } });
    await admin.user.deleteMany({ where: { id: { in: presentIds(users) } } });
    await admin.$disconnect();
  }
  await state.rls?.$disconnect();
});

describe('module closed: the write is refused and no row is added or changed', () => {
  for (const [name, attempt] of NOTE_WRITES) {
    test(`${name}: MODULE_ACCESS_DENIED for M2`, async (ctx) => {
      if (!ready) return ctx.skip(skipReason);
      signIn(closed);
      const before = await snapshot(closed.tenantId);
      await expect(attempt(closed)).rejects.toMatchObject({ code: 'MODULE_ACCESS_DENIED', moduleId: 'M2' });
      expect(await snapshot(closed.tenantId)).toBe(before);
    });
  }

  for (const [name, moduleId, attempt] of ROUTE_WRITES) {
    test(`${name}: 403 naming ${moduleId}, the shape the other module refusals have`, async (ctx) => {
      if (!ready) return ctx.skip(skipReason);
      signIn(closed);
      const before = await snapshot(closed.tenantId);
      const res = await attempt(closed);
      expect(res.status).toBe(403);
      expect(await res.json()).toEqual({ error: 'forbidden', code: 'MODULE_OFF', module: moduleId });
      expect(await snapshot(closed.tenantId)).toBe(before);
    });
  }

  test('PUT budget-shares: a plan without M8 is refused even with the module switched on', async (ctx) => {
    if (!ready) return ctx.skip(skipReason);
    signIn(noPlan);
    const before = await snapshot(noPlan.tenantId);
    const res = await share(noPlan);
    expect(res.status).toBe(403);
    expect(await res.json()).toEqual({ error: 'forbidden', code: 'PLAN_UPGRADE_REQUIRED', module: 'M8' });
    expect(await snapshot(noPlan.tenantId)).toBe(before);
  });

  test('the role is checked before the module', async (ctx) => {
    if (!ready) return ctx.skip(skipReason);
    signIn(closed, 'MEMBER');
    for (const [, , attempt] of ROUTE_WRITES) {
      const res = await attempt(closed);
      expect(res.status).toBe(403);
      expect(await res.json()).toEqual({ error: 'forbidden_role' });
    }
    for (const [, attempt] of NOTE_WRITES) {
      const refusal = await attempt(closed).then(
        () => 'written',
        (e: { code?: string }) => e.code,
      );
      expect(refusal).not.toBe('written');
      expect(refusal).not.toBe('MODULE_ACCESS_DENIED');
    }
  });

  test('EU Login / LEAR (/api/org-readiness) is no module and still saves', async (ctx) => {
    if (!ready) return ctx.skip(skipReason);
    signIn(closed);
    const res = await readinessRoute.PUT(
      new Request('http://local/api/org-readiness', { method: 'PUT', body: JSON.stringify({ learReady: true }) }),
    );
    expect(res.status).toBe(200);
  });
});

describe('module open: the write works as before', () => {
  test('a concept note is created, edited and moved to review', async (ctx) => {
    if (!ready) return ctx.skip(skipReason);
    signIn(open);
    const note = await notes.createConceptNote(open.opportunityId, open.templateId);
    expect(await notes.saveSectionContent(note.id, 'summary', 'after')).toEqual({ success: true });
    expect(await notes.updateNoteStatus(note.id, 'review')).toEqual({ success: true });
    expect(await admin!.conceptNote.findUnique({ where: { id: note.id } })).toMatchObject({
      tenantId: open.tenantId,
      content: { summary: 'after' },
      status: 'review',
      version: 2,
    });
  });

  test('the internal approval and the budget share are saved', async (ctx) => {
    if (!ready) return ctx.skip(skipReason);
    signIn(open);
    for (const [, , attempt] of ROUTE_WRITES) expect((await attempt(open)).status).toBe(200);
    expect(await admin!.internalApproval.count({ where: { tenantId: open.tenantId, approvedAt: { not: null } } })).toBe(1);
    expect(await admin!.partnerBudgetShare.count({ where: { tenantId: open.tenantId, seatId: open.seatId } })).toBe(1);
  });
});

describe('Ö-8: CALL_ALREADY_HAS_LIVE names the live opportunity only to a role that may view it', () => {
  async function refusedReactivation(role: string) {
    const topicId = `${RUN}-${role}`;
    const base = { tenantId: open.tenantId, workspaceId: open.workspaceId, title: role, topicId };
    // The owner of a withdrawn card may reactivate it whatever their role is (canArchiveOpportunity).
    const withdrawn = await admin!.opportunity.create({ data: { ...base, status: 'WITHDRAWN', ownerId: open.userId } });
    const live = await admin!.opportunity.create({ data: { ...base, status: 'ACTIVE' } });
    signIn(open, role);
    const res = await pipeline.reactivateOpportunityAction({ opportunityId: withdrawn.id, reason: 'again' });
    return { res, liveId: live.id };
  }

  test('EXPERT (no view_proposal) gets the error code and no id', async (ctx) => {
    if (!ready) return ctx.skip(skipReason);
    const { res } = await refusedReactivation('EXPERT');
    expect(res).toStrictEqual({ success: false, error: 'CALL_ALREADY_HAS_LIVE' });
  });

  test('MEMBER (view_proposal) gets the id as before', async (ctx) => {
    if (!ready) return ctx.skip(skipReason);
    const { res, liveId } = await refusedReactivation('MEMBER');
    expect(res).toStrictEqual({ success: false, error: 'CALL_ALREADY_HAS_LIVE', existingOpportunityId: liveId });
  });
});
