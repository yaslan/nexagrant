import { afterAll, beforeAll, describe, expect, test, vi } from 'vitest';
import type { PrismaClient } from '@prisma/client';
import { envValue } from './helpers/dotenv';
import { assertRlsSubjectRole, requireRlsTestUrl, skipOrFailInCi } from './helpers/live-db-role';
import { presentIds, requireId } from './helpers/teardown-guard';

/**
 * NG-61 design §2.3 (CRW-NG O1): a panel Reviewer seat is not enough for an EXPERT. The opportunity
 * needs its own live ExpertAssignment before the expert may open the panel or score on it. Every
 * other role keeps the seat-only rule (GUEST_PARTNER is measured here as the unchanged case).
 *
 * `saveEvaluation` runs for real against Postgres over `fabrika_app` (NOBYPASSRLS, asserted). Only
 * the session, the module gate, the LLM import and `revalidatePath` are replaced. The panel page
 * asks the same `passesExpertOpportunityGate` before any read (its call is pinned in source by
 * tests/expert-assignment.test.ts); the gate itself is measured here on the database.
 *
 * `.live`: needs the docker-compose Postgres, `pnpm db:setup` and `pnpm db:rls-role`.
 */

const SUITE = 'm6-expert-panel-gate.live';
const RLS_URL = envValue('DATABASE_URL_RLS_TEST');
const ADMIN_URL = envValue('DATABASE_URL');
const RUN = `ng61p-${Date.now().toString(36)}`;

const state = vi.hoisted(() => ({
  rls: undefined as import('@prisma/client').PrismaClient | undefined,
  scope: { tenantId: '', userId: '', role: 'EXPERT', workspaceIds: [] as string[], isPlatformAdmin: false },
}));

vi.mock('@/lib/tenant', () => ({ requireTenantAction: async () => state.scope }));
vi.mock('@/lib/modules/access', () => ({ assertModuleAccess: async () => {} }));
vi.mock('@/lib/llm', () => ({ generateText: async () => ({ text: '' }) }));
vi.mock('next/cache', () => ({ revalidatePath: () => {}, revalidateTag: () => {} }));
vi.mock('@/lib/db', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/db')>();
  return {
    ...actual,
    withTenant: (tenantId: string, cb: Parameters<typeof actual.withTenant>[1]) =>
      actual.withTenantOn(state.rls!, tenantId, cb),
  };
});

const { createDbClient, withTenantOn } = await import('@/lib/db');
const { saveEvaluation } = await import('@/modules/m6/server/actions');
const { EvaluationNotFoundError } = await import('@/modules/m6/server/validation');
const { passesExpertOpportunityGate } = await import('@/lib/expert-assignment/server/access');

let admin: PrismaClient | undefined;
let ready = false;
let skipReason = '';
const tenants: string[] = [];
const users: string[] = [];
const programmes: string[] = [];

type Seat = { userId: string; reviewerId: string; role: 'EXPERT' | 'GUEST_PARTNER' };
let fx: {
  tenantId: string;
  oppId: string;
  callId: string;
  proposalId: string;
  evaluationId: string;
  criterionId: string;
  /** EXPERT, seated, no assignment at all. */
  unassigned: Seat;
  /** EXPERT, seated, assigned to the opportunity's call only (decision 2: that opens no opportunity). */
  callOnly: Seat;
  /** EXPERT, seated, assigned to the opportunity. */
  assigned: Seat;
  /** GUEST_PARTNER, seated, no assignment: the rule does not apply to it. */
  guest: Seat;
};

async function seat(tenantId: string, evaluationId: string, key: string, role: Seat['role']): Promise<Seat> {
  const u = await admin!.user.create({ data: { email: `${RUN}-${key}@example.com`, name: key } });
  users.push(u.id);
  await admin!.membership.create({ data: { tenantId, userId: u.id, role } });
  const r = await admin!.reviewer.create({ data: { tenantId, evaluationId, userId: u.id } });
  return { userId: u.id, reviewerId: r.id, role };
}

function as(s: Seat) {
  state.scope = { ...state.scope, tenantId: fx.tenantId, userId: s.userId, role: s.role };
}

function score(s: Seat) {
  as(s);
  return saveEvaluation({ evaluationId: fx.evaluationId, proposalId: fx.proposalId, scores: { Innovation: 4 } });
}

async function scoresOf(s: Seat): Promise<number> {
  return admin!.score.count({ where: { reviewerId: s.reviewerId } });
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

  const tenant = await admin.tenant.create({
    data: { name: RUN, slug: RUN, country: 'TR', kind: 'ORGANIZATION' },
    select: { id: true },
  });
  tenants.push(tenant.id);
  const workspace = await admin.workspace.create({ data: { tenantId: tenant.id, name: 'p', slug: `ws-${RUN}` } });
  const programmeId = `${RUN}-pr`;
  await admin.programme.create({ data: { id: programmeId, name: 'p', sourceKey: RUN } });
  programmes.push(programmeId);
  const call = await admin.call.create({ data: { programmeId, callIdentifier: `${RUN}-c`, title: 'p' } });
  const topic = await admin.topic.create({ data: { callId: call.id, identifier: `${RUN}-t`, title: 'p', deadlines: [] } });
  const opp = await admin.opportunity.create({
    data: { tenantId: tenant.id, workspaceId: workspace.id, title: 'p', topicId: topic.id },
  });
  const proposal = await admin.proposal.create({ data: { tenantId: tenant.id, opportunityId: opp.id } });
  const evaluation = await admin.evaluation.create({
    data: { tenantId: tenant.id, opportunityId: opp.id, proposalId: proposal.id, readerType: 'PANEL' },
  });
  const criterion = await admin.criterion.create({
    data: { tenantId: tenant.id, evaluationId: evaluation.id, name: 'Innovation', weight: 1 },
  });

  const unassigned = await seat(tenant.id, evaluation.id, 'unassigned', 'EXPERT');
  const callOnly = await seat(tenant.id, evaluation.id, 'call-only', 'EXPERT');
  const assigned = await seat(tenant.id, evaluation.id, 'assigned', 'EXPERT');
  const guest = await seat(tenant.id, evaluation.id, 'guest', 'GUEST_PARTNER');
  await admin.expertAssignment.create({ data: { tenantId: tenant.id, userId: callOnly.userId, callId: call.id } });
  await admin.expertAssignment.create({ data: { tenantId: tenant.id, userId: assigned.userId, opportunityId: opp.id } });

  fx = {
    tenantId: tenant.id,
    oppId: opp.id,
    callId: call.id,
    proposalId: proposal.id,
    evaluationId: evaluation.id,
    criterionId: criterion.id,
    unassigned,
    callOnly,
    assigned,
    guest,
  };
  ready = true;
});

afterAll(async () => {
  if (admin) {
    await admin.tenant.deleteMany({ where: { id: { in: presentIds(tenants) } } });
    await admin.user.deleteMany({ where: { id: { in: presentIds(users) } } });
    await admin.topic.deleteMany({ where: { identifier: { startsWith: RUN } } });
    await admin.call.deleteMany({ where: { callIdentifier: { startsWith: RUN } } });
    await admin.programme.deleteMany({ where: { id: { in: presentIds(programmes) } } });
    await admin.$disconnect();
  }
  await state.rls?.$disconnect();
});

describe('the panel door (passesExpertOpportunityGate) on the database', () => {
  const gate = (s: Seat, opportunity: string | (() => Promise<string | null>)) =>
    withTenantOn(state.rls!, fx.tenantId, (tx) =>
      passesExpertOpportunityGate(tx, { tenantId: fx.tenantId, userId: s.userId, role: s.role, opportunity })
    );

  test('an EXPERT without an opportunity assignment is refused (the page answers 404)', async (ctx) => {
    if (!ready) return ctx.skip(skipReason);
    expect(await gate(fx.unassigned, fx.oppId)).toBe(false);
  });

  test('an EXPERT holding only the call is refused: a call assignment opens no opportunity', async (ctx) => {
    if (!ready) return ctx.skip(skipReason);
    expect(await gate(fx.callOnly, fx.oppId)).toBe(false);
  });

  test('an EXPERT assigned to the opportunity passes', async (ctx) => {
    if (!ready) return ctx.skip(skipReason);
    expect(await gate(fx.assigned, fx.oppId)).toBe(true);
  });

  test('a lookup that finds no opportunity refuses the expert', async (ctx) => {
    if (!ready) return ctx.skip(skipReason);
    expect(await gate(fx.assigned, async () => null)).toBe(false);
  });

  test('GUEST_PARTNER passes unchanged, and its lookup is never run', async (ctx) => {
    if (!ready) return ctx.skip(skipReason);
    const lookup = vi.fn(async () => fx.oppId);
    expect(await gate(fx.guest, lookup)).toBe(true);
    expect(lookup).not.toHaveBeenCalled();
  });
});

describe('saveEvaluation: an EXPERT scores only with an opportunity assignment', () => {
  test('seated EXPERT without an assignment: refused, no mark stored, seat still pending', async (ctx) => {
    if (!ready) return ctx.skip(skipReason);
    await expect(score(fx.unassigned)).rejects.toBeInstanceOf(EvaluationNotFoundError);
    expect(await scoresOf(fx.unassigned)).toBe(0);
    expect((await admin!.reviewer.findUniqueOrThrow({ where: { id: fx.unassigned.reviewerId } })).status).toBe('pending');
  });

  test('seated EXPERT with only the call assignment: refused, no mark stored', async (ctx) => {
    if (!ready) return ctx.skip(skipReason);
    await expect(score(fx.callOnly)).rejects.toBeInstanceOf(EvaluationNotFoundError);
    expect(await scoresOf(fx.callOnly)).toBe(0);
  });

  test('seated EXPERT assigned to the opportunity: the mark is stored', async (ctx) => {
    if (!ready) return ctx.skip(skipReason);
    const result = await score(fx.assigned);
    // An EXPERT has no view_proposal, so the panel average stays hidden from it.
    expect(result).toEqual({ avgScore: null });
    const marks = await admin!.score.findMany({ where: { reviewerId: fx.assigned.reviewerId } });
    expect(marks.map((m) => [m.criterionId, m.score])).toEqual([[fx.criterionId, 4]]);
    expect((await admin!.reviewer.findUniqueOrThrow({ where: { id: fx.assigned.reviewerId } })).status).toBe('completed');
  });

  test('the assignment revoked: the same EXPERT is refused again', async (ctx) => {
    if (!ready) return ctx.skip(skipReason);
    await admin!.expertAssignment.updateMany({
      where: {
        tenantId: requireId(fx.tenantId, 'fx.tenantId'),
        userId: requireId(fx.assigned.userId, 'fx.assigned.userId'),
        opportunityId: requireId(fx.oppId, 'fx.oppId'),
      },
      data: { revokedAt: new Date() },
    });
    await expect(score(fx.assigned)).rejects.toBeInstanceOf(EvaluationNotFoundError);
  });

  test('GUEST_PARTNER seated without any assignment still scores (behaviour unchanged)', async (ctx) => {
    if (!ready) return ctx.skip(skipReason);
    await score(fx.guest);
    expect(await scoresOf(fx.guest)).toBe(1);
  });
});
