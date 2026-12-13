// NG-555: the M8 write gate is tested in tests/modules/m8-write-gate.test.ts. The tests below check other rules
// and their tenants have no ModuleState M8 row, so this file lets the write gate through (other exports kept).
vi.mock('@/lib/modules/access', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/modules/access')>()),
  assertModuleWrite: async () => undefined,
}));

import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test, vi } from 'vitest';
import type { PrismaClient } from '@prisma/client';
import { envValue } from './helpers/dotenv';
import { setAgreedBudgetShareRule, setNdaRule, withLetterOfIntentRule } from './helpers/gate-rules';
import { assertRlsSubjectRole, requireRlsTestUrl, skipOrFailInCi } from './helpers/live-db-role';
import { presentIds, requireId } from './helpers/teardown-guard';

/**
 * NG-24: the G1 gate on a real database.
 *
 * The seat reaches CONFIRMED through the real M8 invite and confirm actions, so a pass here also
 * proves the gate's idea of "filled" is one the product can actually produce. Everything runs over
 * `fabrika_app` (NOBYPASSRLS, asserted): `SeatCandidate` is read under the tenant's RLS context.
 *
 * `.live`: needs Postgres and `pnpm db:rls-role`. Locally a missing database skips the file; in CI
 * it fails (tests/helpers/live-db-role.ts).
 */

const SUITE = 'g1-gate.live';
const RLS_URL = envValue('DATABASE_URL_RLS_TEST');
const ADMIN_URL = envValue('DATABASE_URL');
const RUN = `g1-gate-${Date.now().toString(36)}`;
const SEATED = `${RUN}-org-seated`;
const BACKUP = `${RUN}-org-backup`;
const OPTIONAL = `${RUN}-org-optional`;

const state = vi.hoisted(() => ({
  rls: undefined as PrismaClient | undefined,
  scope: { tenantId: '', userId: '', role: 'PIPELINE_MANAGER', workspaceIds: [] as string[], isPlatformAdmin: false },
  // NG-437: when set, the G1 re-run after a withdrawal throws (see the atomicity test below).
  failRecheck: false,
}));

vi.mock('@/lib/tenant', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/tenant')>();
  return {
    ...actual,
    requireTenantAction: async () => state.scope,
    assertTenantActionWritable: async () => {},
  };
});
vi.mock('@/lib/db', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/db')>();
  const withTenant = (tenantId: string, cb: Parameters<typeof actual.withTenant>[1]) =>
    actual.withTenantOn(state.rls!, tenantId, cb);
  return { ...actual, withTenant };
});
vi.mock('next/cache', () => ({ revalidatePath: () => {}, revalidateTag: () => {} }));
// NG-437: the M8 withdrawal calls the G1 re-run from its own transaction. The wrapper passes through
// unless `state.failRecheck` is set, so only the atomicity test sees a failing re-run.
vi.mock('@/lib/gates/evaluate', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/gates/evaluate')>();
  return {
    ...actual,
    recheckG1IfReached: (...args: Parameters<typeof actual.recheckG1IfReached>) => {
      if (state.failRecheck) return Promise.reject(new Error('NG-437 injected G1 re-run failure'));
      return actual.recheckG1IfReached(...args);
    },
  };
});

const { createDbClient } = await import('@/lib/db');
const { evaluateGate } = await import('@/lib/gates/evaluate');
const m8 = await import('@/modules/m8/server/actions');
const records = await import('@/lib/gates/readiness-records');

let admin: PrismaClient | undefined;
let ready = false;
let skipReason = '';
let tenantId = '';
let otherTenantId = '';
let workspaceId = '';
const tenants: string[] = [];

async function opportunity(title: string): Promise<string> {
  const o = await admin!.opportunity.create({ data: { tenantId, workspaceId, title: `${RUN} ${title}`, stage: 'G0' } });
  // These cases measure the seat conditions, so the G0 condition (NG-26) is met for all of them;
  // tests/stage-move-gate.live.test.ts covers that one.
  await admin!.gateDecision.create({
    data: { tenantId, opportunityId: o.id, gate: 'G0', passed: true, inputs: {}, ruleVersion: '1.0', decidedBy: `${RUN}-fixture` },
  });
  return o.id;
}
async function seat(opportunityId: string): Promise<string> {
  const s = await admin!.consortiumSeat.create({ data: { tenantId, opportunityId, roleKey: 'research' } });
  return s.id;
}
// The matcher's breakdown shape (seat-dimension-scale.ts MATCH_DIMENSION_SCALE): only rows
// written in this shape are candidates for the gate, the invite and the screens (K-579560=A).
const MATCH_BREAKDOWN = { topicExperience: 10, geographicBalance: 20, collabHistory: 5, rivalRisk: 0 };
// The retired consortium scorer's shape (NG-100): a row in the table that no reader may use.
const RETIRED_BREAKDOWN = {
  topicExperience: 3,
  networkCentrality: 2,
  countryDiversity: 1.5,
  smeBonus: 1,
  warmthBonus: 0,
  liveDemandSignal: 0,
};
// The pre-K-578751 matcher's 6-key shape: also a row no reader may use (K-580035=A).
const LEGACY_MATCH_BREAKDOWN = {
  topicExperience: 20,
  geographicBalance: 10,
  collabHistory: 10,
  relationshipWarmth: 5,
  centrality: 5,
  rivalRisk: 0,
};
const OLD_ROWS = [
  ['retired consortium', RETIRED_BREAKDOWN],
  ['pre-K-578751 matcher', LEGACY_MATCH_BREAKDOWN],
] as const;
async function candidate(
  seatId: string,
  organizationId: string,
  rank: number,
  owner = tenantId,
  breakdown: Record<string, number> = MATCH_BREAKDOWN,
) {
  await admin!.seatCandidate.create({
    data: { tenantId: owner, seatId, organizationId, score: 10 - rank, breakdown, rank },
  });
}
/** Invite, confirm and record the letter of intent (NG-364), each through the real M8 action. */
async function fillThroughM8(opportunityId: string, seatId: string) {
  await m8.inviteCandidateToSeat(seatId, SEATED, opportunityId);
  await m8.confirmSeatAssignment(seatId, opportunityId);
  const letter = await m8.setSeatMemberStage({ seatId, opportunityId, stage: 'CONFIRMED', loiReceivedAt: '2026-11-01' });
  expect(letter).toMatchObject({ ok: true });
}
const stage = async (id: string) =>
  (await admin!.opportunity.findUniqueOrThrow({ where: { id }, select: { stage: true } })).stage;
const decisions = (opportunityId: string) =>
  admin!.gateDecision.findMany({ where: { opportunityId, gate: 'G1' }, select: { passed: true, inputs: true } });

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

  for (const key of ['a', 'b']) {
    const t = await admin.tenant.create({
      data: { name: `${RUN} ${key}`, slug: `${RUN}-${key}`, country: 'TR', kind: 'ORGANIZATION' },
      select: { id: true },
    });
    tenants.push(t.id);
    if (key === 'a') {
      tenantId = t.id;
      workspaceId = (await admin.workspace.create({ data: { tenantId: t.id, name: RUN, slug: RUN } })).id;
    } else {
      otherTenantId = t.id;
    }
  }
  // NG-390: the NDA and the withdrawal name their user (ConsortiumSeat FKs to User), so the acting user is a row.
  const actor = await admin.user.create({ data: { email: `${RUN}-actor@example.invalid`, name: 'G1 actor' }, select: { id: true } });
  state.scope = { ...state.scope, tenantId, userId: actor.id };
  ready = true;
});

beforeEach((ctx) => {
  if (!ready) ctx.skip(skipReason);
});

afterAll(async () => {
  if (admin) {
    // SeatCandidate and ConsortiumSeat have no FK to Tenant; delete them by tenant first.
    await admin.seatCandidate.deleteMany({ where: { tenantId: { in: presentIds(tenants) } } }).catch(() => {});
    await admin.consortiumSeat.deleteMany({ where: { tenantId: { in: presentIds(tenants) } } }).catch(() => {});
    for (const id of presentIds(tenants)) await admin.tenant.delete({ where: { id } }).catch(() => {});
    await admin.user.deleteMany({ where: { email: { startsWith: RUN } } }).catch(() => {});
  }
  await Promise.all([state.rls, admin].map((c) => c?.$disconnect().catch(() => {})));
});

describe('G1 on a real database', () => {
  // The letter-of-intent rule ships off (NG-364, owner decision 25.11.2026); these expectations are for it on.
  withLetterOfIntentRule(true);
  test('no seats: refused, filed, stage stays', async () => {
    const opp = await opportunity('no seats');

    const result = await evaluateGate(opp, 'G1', tenantId);

    expect(result.passed).toBe(false);
    expect(result.reasons.join()).toMatch(/no critical seat/);
    expect(await stage(opp)).toBe('G0');
    expect(await decisions(opp)).toMatchObject([{ passed: false, inputs: { criticalSeatsCount: 0 } }]);
  });

  test('filled through M8 but no backup: refused, stage stays', async () => {
    const opp = await opportunity('no backup');
    const s = await seat(opp);
    await candidate(s, SEATED, 1);
    await fillThroughM8(opp, s);

    const result = await evaluateGate(opp, 'G1', tenantId);

    expect(result.reasons).toEqual(['Critical role research has no backup candidate']);
    expect(await stage(opp)).toBe('G0');
    expect(await decisions(opp)).toMatchObject([
      { passed: false, inputs: { unfilledCriticalRoles: [], criticalRolesWithoutBackup: ['research'] } },
    ]);
  });

  test('another tenant’s candidate row is not a backup', async () => {
    const opp = await opportunity('foreign backup');
    const s = await seat(opp);
    await candidate(s, SEATED, 1);
    await candidate(s, BACKUP, 2, otherTenantId);
    await fillThroughM8(opp, s);

    expect((await evaluateGate(opp, 'G1', tenantId)).passed).toBe(false);
  });

  test.each(OLD_ROWS)('the only backup is a %s row (K-580035=A): refused as no backup', async (label, breakdown) => {
    const opp = await opportunity(`old backup ${label}`);
    const s = await seat(opp);
    await candidate(s, SEATED, 1);
    await candidate(s, BACKUP, 2, tenantId, { ...breakdown });
    await fillThroughM8(opp, s);

    const result = await evaluateGate(opp, 'G1', tenantId);

    expect(result.reasons).toEqual(['Critical role research has no backup candidate']);
    expect(await decisions(opp)).toMatchObject([
      { passed: false, inputs: { criticalRolesWithoutBackup: ['research'] } },
    ]);
  });

  test.each(OLD_ROWS)('a %s row cannot be invited (K-580035=A)', async (label, breakdown) => {
    const opp = await opportunity(`old invite ${label}`);
    const s = await seat(opp);
    await candidate(s, BACKUP, 1, tenantId, { ...breakdown });

    await expect(m8.inviteCandidateToSeat(s, BACKUP, opp)).rejects.toThrow(/cannot be offered/);
    expect(await admin!.consortiumSeat.findUnique({ where: { id: s }, select: { status: true, organizationId: true } })).toMatchObject({
      status: 'OPEN',
      organizationId: null,
    });
  });

  test('filled through M8 with a backup: passes and the stage moves to G1', async () => {
    const opp = await opportunity('ready');
    const s = await seat(opp);
    await candidate(s, SEATED, 1);
    await candidate(s, BACKUP, 2);

    // Invited is not filled yet, and the member it names has no letter of intent (NG-364).
    await m8.inviteCandidateToSeat(s, SEATED, opp);
    expect((await evaluateGate(opp, 'G1', tenantId)).reasons).toEqual([
      'Critical role research is not filled: seat status is INVITED',
      'Critical role research has no letter of intent on file',
    ]);
    expect(await stage(opp)).toBe('G0');

    await m8.confirmSeatAssignment(s, opp);
    // NG-364: confirming moves the member stage, but no letter of intent is on file yet.
    expect(await admin!.consortiumSeat.findUniqueOrThrow({ where: { id: s }, select: { memberStage: true, loiReceivedAt: true } })).toEqual({
      memberStage: 'CONFIRMED',
      loiReceivedAt: null,
    });
    expect((await evaluateGate(opp, 'G1', tenantId)).reasons).toEqual(['Critical role research has no letter of intent on file']);
    expect(await stage(opp)).toBe('G0');

    // The letter recorded through the real action.
    expect(await m8.setSeatMemberStage({ seatId: s, opportunityId: opp, stage: 'CONFIRMED', loiReceivedAt: '2026-11-01' })).toMatchObject({
      ok: true,
      memberStage: 'CONFIRMED',
      loiReceivedAt: '2026-11-01T00:00:00.000Z',
    });
    expect(await evaluateGate(opp, 'G1', tenantId)).toEqual({ passed: true, reasons: [] });
    expect(await stage(opp)).toBe('G1');
  });
});

/**
 * NG-33: the agreed budget share (spec §12 G1) on a real database. One `PartnerBudgetShare` per seat;
 * `agreedAt` null is a proposal, not an agreement. The rule is switched on for this block only.
 */
describe('G1 on a real database: an agreed budget share (NG-33)', () => {
  let restore: (() => void) | undefined;
  beforeEach(() => {
    restore = setAgreedBudgetShareRule(true);
  });
  afterEach(() => {
    restore?.();
    restore = undefined;
  });

  const share = (seatId: string, agreedAt: Date | null) =>
    admin!.partnerBudgetShare.create({
      data: { tenantId, seatId, minCents: BigInt(10_000_000), maxCents: BigInt(20_000_000), agreedAt },
    });
  const latestDecision = async (opportunityId: string) =>
    admin!.gateDecision.findFirst({
      where: { opportunityId, gate: 'G1' },
      orderBy: [{ decidedAt: 'desc' }, { id: 'desc' }],
      select: { passed: true, inputs: true },
    });

  test('a seated member with no share: refused with G1_NO_AGREED_BUDGET_SHARE, filed, stage stays', async () => {
    const opp = await opportunity('no share');
    const s = await seat(opp);
    await candidate(s, SEATED, 1);
    await candidate(s, BACKUP, 2);
    await fillThroughM8(opp, s);

    const result = await evaluateGate(opp, 'G1', tenantId);

    expect(result.passed).toBe(false);
    expect(result.reasons).toEqual(['Critical role research has no agreed budget share']);
    expect(result.reasonDetails).toContainEqual({ code: 'G1_NO_AGREED_BUDGET_SHARE', values: { role: 'research' } });
    expect(await stage(opp)).toBe('G0');
    expect(await latestDecision(opp)).toMatchObject({ passed: false, inputs: { criticalRolesWithoutAgreedBudgetShare: ['research'] } });
  });

  test('a proposed share does not agree the seat; once agreed the gate passes and the stage moves to G1', async () => {
    const opp = await opportunity('proposed then agreed');
    const s = await seat(opp);
    await candidate(s, SEATED, 1);
    await candidate(s, BACKUP, 2);
    await fillThroughM8(opp, s);
    const row = await share(s, null);

    expect((await evaluateGate(opp, 'G1', tenantId)).reasonDetails).toContainEqual({
      code: 'G1_NO_AGREED_BUDGET_SHARE',
      values: { role: 'research' },
    });

    await admin!.partnerBudgetShare.update({ where: { id: row.id }, data: { agreedAt: new Date('2026-11-02T00:00:00.000Z') } });

    expect(await evaluateGate(opp, 'G1', tenantId)).toEqual({ passed: true, reasons: [] });
    expect(await stage(opp)).toBe('G1');
  });

  test('reopening: after a pass, the seat is emptied and the next run files a fresh refusal', async () => {
    const opp = await opportunity('member leaves');
    const s = await seat(opp);
    await candidate(s, SEATED, 1);
    await candidate(s, BACKUP, 2);
    await fillThroughM8(opp, s);
    await share(s, new Date('2026-11-02T00:00:00.000Z'));

    expect((await evaluateGate(opp, 'G1', tenantId)).passed).toBe(true);
    expect(await latestDecision(opp)).toMatchObject({ passed: true });

    // The member leaves: the seat no longer names an organisation, so it is unfilled again.
    await admin!.consortiumSeat.update({
      where: { id: s },
      data: { status: 'OPEN', organizationId: null, memberStage: null, loiReceivedAt: null },
    });

    const reopened = await evaluateGate(opp, 'G1', tenantId);
    expect(reopened.passed).toBe(false);
    expect(reopened.reasons.join()).toMatch(/not filled/);
    expect(await latestDecision(opp)).toMatchObject({ passed: false });
  });

  // NG-33 B-1 (PR #462 review): the share is keyed to the seat, so the member who agreed it must not
  // carry it to the next organisation. A's agreement may not satisfy the rule once B sits in the seat.
  test('B-1: a share agreed by the former member does not agree the next member; refused with G1_NO_AGREED_BUDGET_SHARE', async () => {
    const opp = await opportunity('member replaced');
    const s = await seat(opp);
    await candidate(s, SEATED, 1);
    await candidate(s, BACKUP, 2);
    await fillThroughM8(opp, s);
    await share(s, new Date('2026-11-02T00:00:00.000Z'));
    expect((await evaluateGate(opp, 'G1', tenantId)).passed).toBe(true);

    // A withdraws: the seat is open again (the same state the reopening test sets).
    await admin!.consortiumSeat.update({
      where: { id: s },
      data: { status: 'OPEN', organizationId: null, memberStage: null, loiReceivedAt: null },
    });

    // B is invited, confirmed and records the letter of intent, all through the real M8 actions.
    await m8.inviteCandidateToSeat(s, BACKUP, opp);
    await m8.confirmSeatAssignment(s, opp);
    expect(
      await m8.setSeatMemberStage({ seatId: s, opportunityId: opp, stage: 'CONFIRMED', loiReceivedAt: '2026-11-01' }),
    ).toMatchObject({ ok: true });

    const result = await evaluateGate(opp, 'G1', tenantId);

    expect(result.passed).toBe(false);
    expect(result.reasonDetails).toContainEqual({ code: 'G1_NO_AGREED_BUDGET_SHARE', values: { role: 'research' } });
    expect(await latestDecision(opp)).toMatchObject({
      passed: false,
      inputs: { criticalRolesWithoutAgreedBudgetShare: ['research'] },
    });
    // The agreement belonged to A: the share row is no longer agreed once B holds the seat.
    expect(
      await admin!.partnerBudgetShare.findUniqueOrThrow({
        where: { seatId_tenantId: { seatId: s, tenantId } },
        select: { agreedAt: true },
      }),
    ).toEqual({ agreedAt: null });
  });
});

/**
 * NG-391 (NG-33 R-1): a budget share saved from a page that still shows the former member. The page
 * sends the organisation it showed (`expectedOrganizationId`); the server compares it with the seat's
 * organisation under a row lock, in the same transaction as the write.
 */
describe('a budget share is saved for the member the screen showed (NG-391)', () => {
  let restore: (() => void) | undefined;
  beforeEach(() => {
    restore = setAgreedBudgetShareRule(true);
  });
  afterEach(() => {
    restore?.();
    restore = undefined;
  });

  const range = { minCents: 10_000_000, maxCents: 20_000_000, currency: 'EUR' };
  const shareRow = (seatId: string) =>
    admin!.partnerBudgetShare.findUnique({
      where: { seatId_tenantId: { seatId, tenantId } },
      select: { agreedAt: true, agreedById: true },
    });

  test("A's screen is open, A withdraws, B takes the seat: A's save is refused and B is not agreed", async () => {
    const opp = await opportunity('stale share screen');
    const s = await seat(opp);
    await candidate(s, SEATED, 1);
    await candidate(s, BACKUP, 2);
    await fillThroughM8(opp, s);
    // The page renders now: it shows A (SEATED) on the seat.
    const shown = SEATED;

    // A withdraws, then B is invited, confirmed and sends a letter through the real M8 actions.
    await admin!.consortiumSeat.update({
      where: { id: s },
      data: { status: 'OPEN', organizationId: null, memberStage: null, loiReceivedAt: null },
    });
    await m8.inviteCandidateToSeat(s, BACKUP, opp);
    await m8.confirmSeatAssignment(s, opp);
    expect(
      await m8.setSeatMemberStage({ seatId: s, opportunityId: opp, stage: 'CONFIRMED', loiReceivedAt: '2026-11-01' }),
    ).toMatchObject({ ok: true });

    // The old page saves "agreed" for the member it still shows.
    const stale = records.saveBudgetShare(state.scope, s, { ...range, agreed: true, expectedOrganizationId: shown }, opp);
    await expect(stale).rejects.toBeInstanceOf(records.BudgetShareMemberChangedError);
    await expect(stale).rejects.toMatchObject({ code: 'seat_member_changed' });

    // Nothing was written: there is no share, so none is agreed on B's behalf, and G1 still refuses.
    expect(await shareRow(s)).toBeNull();
    const result = await evaluateGate(opp, 'G1', tenantId);
    expect(result.passed).toBe(false);
    expect(result.reasonDetails).toContainEqual({ code: 'G1_NO_AGREED_BUDGET_SHARE', values: { role: 'research' } });

    // A page that shows B saves, and that agreement is B's. `agreedById` is a real user (FK).
    const agreer = await admin!.user.create({ data: { email: `${RUN}-agreer@example.com`, name: 'agreer' } });
    try {
      const fresh = await records.saveBudgetShare(
        { tenantId, userId: agreer.id },
        s,
        { ...range, agreed: true, expectedOrganizationId: BACKUP },
        opp,
      );
      expect(fresh).toMatchObject({ agreedAt: expect.any(String), agreedById: agreer.id });
      expect((await evaluateGate(opp, 'G1', tenantId)).passed).toBe(true);
    } finally {
      await admin!.partnerBudgetShare.deleteMany({
        where: { seatId: requireId(s, 'seatId'), tenantId: requireId(tenantId, 'tenantId') },
      });
      await admin!.user.delete({ where: { id: agreer.id } });
    }
  });

  test('a refused save leaves the existing share row as it was', async () => {
    const opp = await opportunity('stale share keeps row');
    const s = await seat(opp);
    await candidate(s, SEATED, 1);
    await candidate(s, BACKUP, 2);
    await fillThroughM8(opp, s);
    await records.saveBudgetShare(state.scope, s, { ...range, agreed: false, expectedOrganizationId: SEATED }, opp);

    // Another organisation now holds the seat (the invite cleared nothing to clear: the share was only proposed).
    await admin!.consortiumSeat.update({ where: { id: s }, data: { organizationId: BACKUP } });

    await expect(
      records.saveBudgetShare(state.scope, s, { ...range, agreed: true, expectedOrganizationId: SEATED }, opp),
    ).rejects.toBeInstanceOf(records.BudgetShareMemberChangedError);
    expect(await shareRow(s)).toEqual({ agreedAt: null, agreedById: null });
  });

  // The where-half race: the member changes while the save is between its read and its write. The other
  // transaction holds the seat row (as an invite's UPDATE does); the save must wait for it and then see
  // the new member. A save that read the seat without the lock would see A and write the agreement.
  test('a member change committed while the save waits on the seat row is seen: the save is refused', async () => {
    const opp = await opportunity('share race');
    const s = await seat(opp);
    await candidate(s, SEATED, 1);
    await candidate(s, BACKUP, 2);
    await fillThroughM8(opp, s);

    let release!: () => void;
    const held = new Promise<void>((r) => (release = r));
    let markLocked!: () => void;
    const isLocked = new Promise<void>((r) => (markLocked = r));
    const holder = admin!.$transaction(
      async (atx) => {
        await atx.consortiumSeat.update({ where: { id: s }, data: { organizationId: BACKUP, status: 'INVITED' } });
        markLocked();
        await held;
      },
      { timeout: 30_000, maxWait: 10_000 },
    );
    await isLocked;

    let settled = false;
    const save = records
      .saveBudgetShare(state.scope, s, { ...range, agreed: true, expectedOrganizationId: SEATED }, opp)
      .then(
        (value) => ({ ok: true as const, value }),
        (error: unknown) => ({ ok: false as const, error }),
      )
      .finally(() => {
        settled = true;
      });

    // Wait until the save is seen waiting on a row lock (or has already finished, which is the bug).
    let waited = false;
    const deadline = Date.now() + 10_000;
    while (!settled && Date.now() < deadline) {
      const [row] = await admin!.$queryRaw<{ n: bigint }[]>`
        SELECT count(*)::bigint AS n FROM pg_stat_activity
        WHERE datname = current_database() AND wait_event_type = 'Lock' AND query LIKE '%"ConsortiumSeat"%FOR UPDATE%'`;
      if ((row?.n ?? 0n) > 0n) {
        waited = true;
        break;
      }
      await new Promise((r) => setTimeout(r, 25));
    }
    release();
    await holder;
    const outcome = await save;

    expect(waited).toBe(true);
    expect(outcome.ok).toBe(false);
    if (!outcome.ok) expect(outcome.error).toBeInstanceOf(records.BudgetShareMemberChangedError);
    expect(await shareRow(s)).toBeNull();
  });
});

// NG-390 (K-589950 = A, K-589952 = A): the NDA of a seated critical member, and a member's withdrawal.
// Both through the real M8 actions; the share rule is off here so the NDA is the only condition.
describe('G1 on a real database: NDA and withdrawal (NG-390)', () => {
  withLetterOfIntentRule(true);
  let restoreNda: (() => void) | undefined;
  let restoreShare: (() => void) | undefined;
  beforeEach(() => {
    restoreNda = setNdaRule(true);
    restoreShare = setAgreedBudgetShareRule(false);
  });
  afterEach(() => {
    restoreNda?.();
    restoreShare?.();
    restoreNda = undefined;
    restoreShare = undefined;
  });

  const seatRow = (id: string) =>
    admin!.consortiumSeat.findUniqueOrThrow({
      where: { id },
      select: { status: true, organizationId: true, ndaSignedAt: true, withdrawnAt: true, withdrawalReason: true, withdrawnOrganizationId: true },
    });

  test('a seated member with no NDA: refused with G1_NO_NDA, filed, stage stays; recording the NDA lets it pass', async () => {
    const opp = await opportunity('nda missing then recorded');
    const s = await seat(opp);
    await candidate(s, SEATED, 1);
    await candidate(s, BACKUP, 2);
    await fillThroughM8(opp, s);

    const refused = await evaluateGate(opp, 'G1', tenantId);

    expect(refused.passed).toBe(false);
    expect(refused.reasonDetails).toContainEqual({ code: 'G1_NO_NDA', values: { role: 'research' } });
    expect(await stage(opp)).toBe('G0');
    expect(await decisions(opp)).toMatchObject([{ passed: false, inputs: { criticalRolesWithoutNda: ['research'] } }]);

    const recorded = await m8.recordSeatNdaAction({ seatId: s, opportunityId: opp, expectedOrganizationId: SEATED });
    expect(recorded).toEqual({ ok: true });
    expect((await seatRow(s)).ndaSignedAt).not.toBeNull();

    expect(await evaluateGate(opp, 'G1', tenantId)).toEqual({ passed: true, reasons: [] });
    expect(await stage(opp)).toBe('G1');
  });

  test('with the NDA rule off the same seat passes without an NDA (the rule is the only condition)', async () => {
    restoreNda?.();
    restoreNda = setNdaRule(false);
    const opp = await opportunity('nda rule off');
    const s = await seat(opp);
    await candidate(s, SEATED, 1);
    await candidate(s, BACKUP, 2);
    await fillThroughM8(opp, s);

    expect(await evaluateGate(opp, 'G1', tenantId)).toEqual({ passed: true, reasons: [] });
  });

  test('NDA for the wrong member is refused: nothing is written', async () => {
    const opp = await opportunity('nda wrong member');
    const s = await seat(opp);
    await candidate(s, SEATED, 1);
    await candidate(s, BACKUP, 2);
    await fillThroughM8(opp, s);

    expect(await m8.recordSeatNdaAction({ seatId: s, opportunityId: opp, expectedOrganizationId: BACKUP })).toEqual({
      ok: false,
      code: 'SEAT_CHANGED',
    });
    expect((await seatRow(s)).ndaSignedAt).toBeNull();
  });

  test('a withdrawal reopens the seat, keeps who/when/why, clears the NDA, and re-runs G1 (refused again)', async () => {
    const opp = await opportunity('withdrawal re-runs G1');
    const s = await seat(opp);
    await candidate(s, SEATED, 1);
    await candidate(s, BACKUP, 2);
    await fillThroughM8(opp, s);
    await m8.recordSeatNdaAction({ seatId: s, opportunityId: opp, expectedOrganizationId: SEATED });
    expect(await evaluateGate(opp, 'G1', tenantId)).toEqual({ passed: true, reasons: [] });

    const answer = await m8.withdrawSeatMemberAction({
      seatId: s,
      opportunityId: opp,
      expectedOrganizationId: SEATED,
      reason: 'Left the consortium after the call',
    });

    expect(answer).toEqual({ ok: true });
    const row = await seatRow(s);
    expect(row).toMatchObject({
      status: 'OPEN',
      organizationId: null,
      ndaSignedAt: null,
      withdrawalReason: 'Left the consortium after the call',
      withdrawnOrganizationId: SEATED,
    });
    expect(row.withdrawnAt).not.toBeNull();
    // G1 was re-run after the write: the latest decision sees the seat open again.
    expect(await latestDecision(opp)).toMatchObject({ passed: false, inputs: { unfilledCriticalRoles: ['research'] } });
  });

  test('a second withdrawal of the same seat finds no member and writes nothing', async () => {
    const opp = await opportunity('withdrawal twice');
    const s = await seat(opp);
    await candidate(s, SEATED, 1);
    await fillThroughM8(opp, s);
    await m8.withdrawSeatMemberAction({ seatId: s, opportunityId: opp, expectedOrganizationId: SEATED, reason: 'first' });

    expect(await m8.withdrawSeatMemberAction({ seatId: s, opportunityId: opp, reason: 'second' })).toEqual({
      ok: false,
      code: 'SEAT_NOT_MEMBER',
    });
    expect((await seatRow(s)).withdrawalReason).toBe('first');
  });

  test('B2: a blank withdrawal reason is refused by the action and the seat is not changed', async () => {
    const opp = await opportunity('blank reason');
    const s = await seat(opp);
    await candidate(s, SEATED, 1);
    await fillThroughM8(opp, s);
    const before = await seatRow(s);

    expect(
      await m8.withdrawSeatMemberAction({ seatId: s, opportunityId: opp, expectedOrganizationId: SEATED, reason: '   ' }),
    ).toEqual({ ok: false, code: 'INVALID_INPUT' });
    expect(await seatRow(s)).toEqual(before);
  });

  test('B5: a declined seat cannot be withdrawn: refused as not a member, nothing written', async () => {
    const opp = await opportunity('declined withdrawal');
    const s = await seat(opp);
    await candidate(s, SEATED, 1);
    // A decline keeps the organisation on the seat (seat-transitions.ts), so the seat still names one.
    await admin!.consortiumSeat.update({ where: { id: s }, data: { status: 'DECLINED', organizationId: SEATED } });

    expect(
      await m8.withdrawSeatMemberAction({ seatId: s, opportunityId: opp, expectedOrganizationId: SEATED, reason: 'declined' }),
    ).toEqual({ ok: false, code: 'SEAT_NOT_MEMBER' });
    expect(await seatRow(s)).toMatchObject({ status: 'DECLINED', withdrawnAt: null, withdrawalReason: null });
  });

  // K1 (CRW NG-390): the re-run of G1 after a withdrawal files its decision but never moves the stage.
  // The optional seat is not a critical seat, so the critical seats still carry G1 and the re-run passes.
  async function criticalFilledWithOptionalMember(opportunityId: string): Promise<string> {
    const s = await seat(opportunityId);
    await candidate(s, SEATED, 1);
    await candidate(s, BACKUP, 2);
    await fillThroughM8(opportunityId, s);
    await m8.recordSeatNdaAction({ seatId: s, opportunityId, expectedOrganizationId: SEATED });
    const optional = await admin!.consortiumSeat.create({
      data: { tenantId, opportunityId, roleKey: 'optional', required: false },
      select: { id: true },
    });
    await candidate(optional.id, OPTIONAL, 1);
    await m8.inviteCandidateToSeat(optional.id, OPTIONAL, opportunityId);
    await m8.confirmSeatAssignment(optional.id, opportunityId);
    return optional.id;
  }

  test('K1 a: at G2, withdrawing the optional seat member leaves the stage at G2 (it does not move back to G1)', async () => {
    const opp = await opportunity('optional withdrawal at G2');
    const optionalSeat = await criticalFilledWithOptionalMember(opp);
    expect(await evaluateGate(opp, 'G1', tenantId)).toEqual({ passed: true, reasons: [] });
    await admin!.opportunity.update({ where: { id: opp }, data: { stage: 'G2' } });

    expect(
      await m8.withdrawSeatMemberAction({
        seatId: optionalSeat,
        opportunityId: opp,
        expectedOrganizationId: OPTIONAL,
        reason: 'optional member leaves',
      }),
    ).toEqual({ ok: true });
    expect(await stage(opp)).toBe('G2');
  });

  test('K1 b: at G0 (G1 never run), a withdrawal does not pass G1 for the user: stage stays G0, no G1 decision is filed', async () => {
    const opp = await opportunity('optional withdrawal at G0');
    const optionalSeat = await criticalFilledWithOptionalMember(opp);

    expect(
      await m8.withdrawSeatMemberAction({
        seatId: optionalSeat,
        opportunityId: opp,
        expectedOrganizationId: OPTIONAL,
        reason: 'optional member leaves',
      }),
    ).toEqual({ ok: true });
    expect(await stage(opp)).toBe('G0');
    expect(await decisions(opp)).toEqual([]);
  });

  // NG-437 (NG-390 follow-up, B6): the withdrawal and the G1 re-run share one `withTenant` transaction.
  // If the re-run fails, the whole withdrawal must roll back: no seat change, no NDA clear, no new
  // decision. A re-run moved out of the transaction would leave the withdrawal committed and fail here.
  test('NG-437: a failing G1 re-run rolls the withdrawal back as a whole (seat, decisions and stage unchanged)', async () => {
    const opp = await opportunity('withdrawal rollback when recheck fails');
    const s = await seat(opp);
    await candidate(s, SEATED, 1);
    await candidate(s, BACKUP, 2);
    await fillThroughM8(opp, s);
    await m8.recordSeatNdaAction({ seatId: s, opportunityId: opp, expectedOrganizationId: SEATED });
    expect(await evaluateGate(opp, 'G1', tenantId)).toEqual({ passed: true, reasons: [] });
    const seatBefore = await seatRow(s);
    const decisionsBefore = await decisions(opp);
    const stageBefore = await stage(opp);
    expect(seatBefore).toMatchObject({ status: 'CONFIRMED', withdrawnAt: null, ndaSignedAt: expect.any(Date) });

    state.failRecheck = true;
    try {
      await expect(
        m8.withdrawSeatMemberAction({ seatId: s, opportunityId: opp, expectedOrganizationId: SEATED, reason: 'recheck fails' }),
      ).rejects.toThrow('NG-437 injected G1 re-run failure');
    } finally {
      state.failRecheck = false;
    }

    expect(await seatRow(s)).toEqual(seatBefore);
    expect(await decisions(opp)).toEqual(decisionsBefore);
    expect(await stage(opp)).toBe(stageBefore);
  });

  const latestDecision = async (opportunityId: string) =>
    admin!.gateDecision.findFirst({
      where: { opportunityId, gate: 'G1' },
      orderBy: [{ decidedAt: 'desc' }, { id: 'desc' }],
      select: { passed: true, inputs: true },
    });
});
