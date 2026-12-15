import { describe, test, expect, vi, beforeEach, afterEach } from 'vitest';
import { evaluateGate, GateOpportunityNotFoundError } from '../src/lib/gates/evaluate';
import { prisma } from '../src/lib/db';
import { clearStoredG0, computeG0FromSnapshot } from '../src/lib/scoring/g0-compute';
import { DEFAULT_GATE_RULES } from '../src/lib/scoring/defaults';
import { setAgreedBudgetShareRule, setLetterOfIntentRule, withLetterOfIntentRule } from './helpers/gate-rules';
import { loadG1ConsortiumInputs } from '../src/lib/gates/g1-consortium';
import type { TenantTx } from '../src/lib/db';

/**
 * G0 gate fixtures.
 *
 * These tests used to hand `evaluateGate` an opportunity with a `g0Score` already in the column and
 * check that the gate compared it against 70. That is the bug this suite now guards against:
 * nothing ever computed that column — it came from a seed literal or from
 * `Math.random() * 15 + 80` — so the gate was deciding on an invented number. The gate now derives
 * the score from stored evidence, and the fixtures below deliberately carry a *stale* `g0Score`
 * that disagrees with the evidence, so a regression that starts trusting the column again fails.
 *
 *   opp-pass  → stored 12, evidence scores 93 → passes
 *   opp-fail  → stored 99, evidence scores 31 → fails
 *   opp-unscored → tenant with nothing on file, no topic → no score at all
 */

const TOPIC_HIGH = {
  id: 'topic-high',
  identifier: 'HORIZON-CL5-2026-09-D4-01',
  keywords: ['hydrogen'],
  isLumpSum: true,
  isTwoStage: true,
  budgetPerProjectCents: 5_000_000_00,
  eligibility: null,
};

const TOPIC_LOW = {
  id: 'topic-low',
  identifier: 'HORIZON-CL6-2026-01-D1-01',
  keywords: ['textiles'],
  isLumpSum: false,
  isTwoStage: false,
  budgetPerProjectCents: null,
  eligibility: null,
};

const OPPORTUNITIES: Record<string, Record<string, unknown>> = {
  'opp-pass': {
    id: 'opp-pass',
    tenantId: 'tenant-1',
    topicId: 'topic-high',
    title: 'Sample Opportunity',
    stage: 'G0',
    status: 'ACTIVE',
    intendedRole: 'coordinator',
    g0Score: 12, // stale on purpose — the gate must recompute
    seats: [{ id: 'seat-1', status: 'CONFIRMED' }],
    proposal: null,
    evaluations: [{ excellence: 4.5, impact: 4.5, implementation: 4.0 }],
  },
  'opp-fail': {
    id: 'opp-fail',
    tenantId: 'tenant-1',
    topicId: 'topic-low',
    title: 'Low Score Opportunity',
    stage: 'G0',
    status: 'ACTIVE',
    intendedRole: 'partner',
    g0Score: 99, // stale on purpose
    seats: [{ id: 'seat-1', status: 'OPEN' }],
    proposal: null,
    evaluations: [{ excellence: 2.0, impact: 3.0, implementation: 2.5 }],
  },
  'opp-unscored': {
    id: 'opp-unscored',
    tenantId: 'tenant-2',
    topicId: null,
    title: 'Never scored',
    stage: 'G0',
    status: 'ACTIVE',
    intendedRole: 'partner',
    g0Score: null,
    updatedAt: new Date('2026-01-02T03:04:05.000Z'),
    seats: [],
    proposal: null,
    evaluations: [],
  },
  // NG-59 item 3: no evidence today, but a number left in the column by an earlier run (or a seed).
  'opp-stale-unscored': {
    id: 'opp-stale-unscored',
    tenantId: 'tenant-2',
    topicId: null,
    title: 'Scored once, no evidence now',
    stage: 'G0',
    status: 'ACTIVE',
    intendedRole: 'coordinator',
    g0Score: 63,
    updatedAt: new Date('2026-01-02T03:04:05.000Z'),
    seats: [],
    proposal: null,
    evaluations: [],
  },
};

/**
 * G1 fixtures. `opp-g1-ready` fills both critical roles and has a backup for each; every other
 * fixture breaks exactly one thing about it, so a failure names the condition that caught it.
 */
const SEATED = 'org-seated';
const LOI_DATE = new Date('2026-11-01T00:00:00.000Z');
/**
 * A G0 decision per G1 fixture: the fixtures below measure the seat conditions, so all of them have
 * passed G0. The `opp-g1-g0-*` ones and `opp-g1-no-g0` break this condition instead.
 */
type G0DecisionRow = { id: string; tenantId: string; opportunityId: string; passed: boolean; decidedAt: number; deletedAt: Date | null };
const g0Row = (opportunityId: string, passed: boolean, decidedAt = 1, over: Partial<G0DecisionRow> = {}): G0DecisionRow => ({
  id: `${opportunityId}-${decidedAt}`,
  tenantId: 'tenant-1',
  opportunityId,
  passed,
  decidedAt,
  deletedAt: null,
  ...over,
});
const G0_DECISIONS: G0DecisionRow[] = [
  ...[
    'opp-g1-ready',
    'opp-g1-no-seats',
    'opp-g1-no-required',
    'opp-g1-open',
    'opp-g1-invited',
    'opp-g1-nobody',
    'opp-g1-no-backup',
    'opp-g1-only-occupant',
    'opp-g1-foreign-backup',
    'opp-g1-legacy-backup',
    'opp-g1-consortium-backup',
    'opp-g1-optional-open',
    'opp-g1-two-faults',
    'opp-g1-no-loi',
    'opp-g1-no-stage',
    'opp-g1-loi-no-date',
    'opp-g1-loi-moved-back',
    'opp-g1-partner-loi',
    'opp-g1-share-agreed',
    'opp-g1-share-missing',
    'opp-g1-share-proposed',
    'opp-g1-share-leaves',
  ].map((id) => g0Row(id, true)),
  g0Row('opp-g1-g0-failed', false),
  g0Row('opp-g1-g0-pass-then-fail', true, 1),
  g0Row('opp-g1-g0-pass-then-fail', false, 2),
  g0Row('opp-g1-g0-fail-then-pass', false, 1),
  g0Row('opp-g1-g0-fail-then-pass', true, 2),
  g0Row('opp-g1-g0-erased-pass', true, 1, { deletedAt: new Date(0) }),
  g0Row('opp-g1-g0-foreign-pass', true, 1, { tenantId: 'tenant-2' }),
];
const seatRow = (id: string, over: Record<string, unknown> = {}) => ({
  id,
  roleKey: 'research',
  required: true,
  status: 'CONFIRMED',
  organizationId: `${SEATED}-${id}`,
  partnerOrgId: null,
  // NG-364: a seated member with its letter of intent on file; the G1_NO_LOI fixtures take it away.
  memberStage: 'CONFIRMED',
  loiReceivedAt: LOI_DATE,
  ...over,
});
const g1Opportunity = (id: string, seats: unknown[], intendedRole = 'partner') => ({
  id,
  tenantId: 'tenant-1',
  topicId: null,
  title: id,
  stage: 'G0',
  status: 'ACTIVE',
  intendedRole,
  g0Score: null,
  seats,
  proposal: null,
  evaluations: [],
});
Object.assign(OPPORTUNITIES, {
  'opp-g1-ready': g1Opportunity(
    'opp-g1-ready',
    [seatRow('s-coord', { roleKey: 'coordinator' }), seatRow('s-research')],
    'coordinator',
  ),
  ...Object.fromEntries(
    [
      'opp-g1-no-g0',
      'opp-g1-g0-failed',
      'opp-g1-g0-pass-then-fail',
      'opp-g1-g0-fail-then-pass',
      'opp-g1-g0-erased-pass',
      'opp-g1-g0-foreign-pass',
    ].map((id) => [id, g1Opportunity(id, [seatRow('s-research')])]),
  ),
  'opp-g1-no-seats': g1Opportunity('opp-g1-no-seats', [], 'coordinator'),
  'opp-g1-no-required': g1Opportunity('opp-g1-no-required', [seatRow('s-optional-only', { required: false })]),
  'opp-g1-open': g1Opportunity('opp-g1-open', [seatRow('s-open', { status: 'OPEN', organizationId: null })]),
  'opp-g1-invited': g1Opportunity('opp-g1-invited', [seatRow('s-invited', { status: 'INVITED', memberStage: 'LOI' })]),
  'opp-g1-nobody': g1Opportunity('opp-g1-nobody', [seatRow('s-nobody', { organizationId: null })]),
  'opp-g1-no-backup': g1Opportunity('opp-g1-no-backup', [seatRow('s-no-backup')]),
  'opp-g1-only-occupant': g1Opportunity('opp-g1-only-occupant', [seatRow('s-only-occupant')]),
  'opp-g1-foreign-backup': g1Opportunity('opp-g1-foreign-backup', [seatRow('s-foreign-backup')]),
  // K-580035=A: the only backup of a critical seat is a row an old scorer wrote.
  'opp-g1-legacy-backup': g1Opportunity('opp-g1-legacy-backup', [seatRow('s-legacy-backup')]),
  'opp-g1-consortium-backup': g1Opportunity('opp-g1-consortium-backup', [seatRow('s-consortium-backup')]),
  'opp-g1-optional-open': g1Opportunity('opp-g1-optional-open', [
    seatRow('s-research'),
    seatRow('s-optional-open', { required: false, status: 'OPEN', organizationId: null }),
  ]),
  // NG-364: letters of intent (spec §12 G1, NG-20 F11). Each is a filled research seat with a
  // backup; only the letter is broken.
  'opp-g1-no-loi': g1Opportunity('opp-g1-no-loi', [seatRow('s-no-loi', { memberStage: 'MET', loiReceivedAt: null })]),
  // A seat from before the migration: no stage, no letter.
  'opp-g1-no-stage': g1Opportunity('opp-g1-no-stage', [seatRow('s-no-stage', { memberStage: null, loiReceivedAt: null })]),
  'opp-g1-loi-no-date': g1Opportunity('opp-g1-loi-no-date', [seatRow('s-loi-no-date', { memberStage: 'LOI', loiReceivedAt: null })]),
  // The letter's date is kept when the stage goes back below LOI, but it no longer counts.
  'opp-g1-loi-moved-back': g1Opportunity('opp-g1-loi-moved-back', [seatRow('s-loi-moved-back', { memberStage: 'MET' })]),
  'opp-g1-partner-loi': g1Opportunity('opp-g1-partner-loi', [
    seatRow('s-partner-loi', { organizationId: null, partnerOrgId: 'partner-seated', memberStage: 'LOI' }),
  ]),
  'opp-g1-two-faults': g1Opportunity('opp-g1-two-faults', [
    seatRow('s-open', { status: 'OPEN', organizationId: null }),
    seatRow('s-no-backup', { roleKey: 'end_user' }),
  ]),
  // NG-33: budget share. Each is a seated research member with a letter and a backup; only the share
  // differs (see PARTNER_BUDGET_SHARES). `opp-g1-share-leaves` starts as a pass and then loses its member.
  'opp-g1-share-agreed': g1Opportunity('opp-g1-share-agreed', [seatRow('s-share-agreed')]),
  'opp-g1-share-missing': g1Opportunity('opp-g1-share-missing', [seatRow('s-share-missing')]),
  'opp-g1-share-proposed': g1Opportunity('opp-g1-share-proposed', [seatRow('s-share-proposed')]),
  'opp-g1-share-leaves': g1Opportunity('opp-g1-share-leaves', [seatRow('s-share-leaves')]),
});

// NG-100 / K-579560=A: a backup counts only when the current M8 matcher wrote the row
// (visibleSeatCandidates reads `breakdown`), so every fixture row carries a match breakdown.
const MATCH_BREAKDOWN = { topicExperience: 20, geographicBalance: 15, collabHistory: 10, rivalRisk: 0 };
// The pre-K-578751 matcher (6 keys) and the retired consortium scorer: rows no reader may use (K-580035=A).
const LEGACY_MATCH_BREAKDOWN = { topicExperience: 20, geographicBalance: 10, collabHistory: 10, relationshipWarmth: 5, centrality: 5, rivalRisk: 0 };
const CONSORTIUM_BREAKDOWN = { topicExperience: 3, networkCentrality: 2, countryDiversity: 1.5, smeBonus: 1, warmthBonus: 0, liveDemandSignal: 0 };
const SEAT_CANDIDATES = [
  { tenantId: 'tenant-1', seatId: 's-coord', organizationId: 'org-backup', partnerOrgId: null, breakdown: MATCH_BREAKDOWN },
  { tenantId: 'tenant-1', seatId: 's-research', organizationId: `${SEATED}-s-research`, partnerOrgId: null, breakdown: MATCH_BREAKDOWN },
  { tenantId: 'tenant-1', seatId: 's-research', organizationId: null, partnerOrgId: 'partner-backup', breakdown: MATCH_BREAKDOWN },
  { tenantId: 'tenant-1', seatId: 's-optional-only', organizationId: 'org-backup', partnerOrgId: null, breakdown: MATCH_BREAKDOWN },
  { tenantId: 'tenant-1', seatId: 's-open', organizationId: 'org-backup', partnerOrgId: null, breakdown: MATCH_BREAKDOWN },
  { tenantId: 'tenant-1', seatId: 's-invited', organizationId: 'org-backup', partnerOrgId: null, breakdown: MATCH_BREAKDOWN },
  { tenantId: 'tenant-1', seatId: 's-nobody', organizationId: 'org-backup', partnerOrgId: null, breakdown: MATCH_BREAKDOWN },
  { tenantId: 'tenant-1', seatId: 's-only-occupant', organizationId: `${SEATED}-s-only-occupant`, partnerOrgId: null, breakdown: MATCH_BREAKDOWN },
  { tenantId: 'tenant-2', seatId: 's-foreign-backup', organizationId: 'org-backup', partnerOrgId: null, breakdown: MATCH_BREAKDOWN },
  { tenantId: 'tenant-1', seatId: 's-legacy-backup', organizationId: `${SEATED}-s-legacy-backup`, partnerOrgId: null, breakdown: MATCH_BREAKDOWN },
  { tenantId: 'tenant-1', seatId: 's-legacy-backup', organizationId: 'org-backup', partnerOrgId: null, breakdown: LEGACY_MATCH_BREAKDOWN },
  { tenantId: 'tenant-1', seatId: 's-consortium-backup', organizationId: `${SEATED}-s-consortium-backup`, partnerOrgId: null, breakdown: MATCH_BREAKDOWN },
  { tenantId: 'tenant-1', seatId: 's-consortium-backup', organizationId: 'org-backup', partnerOrgId: null, breakdown: CONSORTIUM_BREAKDOWN },
  ...['s-no-loi', 's-no-stage', 's-loi-no-date', 's-loi-moved-back', 's-partner-loi'].map((seatId) => ({
    tenantId: 'tenant-1',
    seatId,
    organizationId: 'org-backup',
    partnerOrgId: null,
    breakdown: MATCH_BREAKDOWN,
  })),
  ...['s-share-agreed', 's-share-missing', 's-share-proposed', 's-share-leaves'].map((seatId) => ({
    tenantId: 'tenant-1',
    seatId,
    organizationId: 'org-backup',
    partnerOrgId: null,
    breakdown: MATCH_BREAKDOWN,
  })),
];

/**
 * NG-33: budget share rows. `agreedAt` null = proposed, not agreed. A seat with no row has no share.
 * The `tenant-2` row sits on a seat of `tenant-1`: it must not agree that seat.
 */
const SHARE_AGREED = { tenantId: 'tenant-1', seatId: 's-share-agreed', minCents: 100_000_00n, maxCents: 200_000_00n, agreedAt: LOI_DATE };
const PARTNER_BUDGET_SHARES = [
  SHARE_AGREED,
  { tenantId: 'tenant-1', seatId: 's-share-proposed', minCents: 100_000_00n, maxCents: 200_000_00n, agreedAt: null },
  { tenantId: 'tenant-1', seatId: 's-share-leaves', minCents: 100_000_00n, maxCents: 200_000_00n, agreedAt: LOI_DATE },
  { tenantId: 'tenant-2', seatId: 's-share-missing', minCents: 100_000_00n, maxCents: 200_000_00n, agreedAt: LOI_DATE },
];

const TENANTS: Record<string, { country: string | null; pic: string | null; settings: unknown }> = {
  // A tenant with a CORDIS record: three coordinations in the HORIZON-CL5-2026-09-D4 family and
  // 25 distinct collaborators.
  'tenant-1': { country: 'DE', pic: 'PIC-1', settings: {} },
  // A tenant with nothing on file at all.
  'tenant-2': { country: null, pic: null, settings: {} },
};

vi.mock('../src/lib/db', () => {
  // `findUnique` is kept on the mock deliberately, with NO tenant clause honoured, so that a
  // regression which goes back to `findUnique({ where: { id } })` reads another tenant's row here
  // exactly as it would in production — and the cross-tenant tests below fail instead of passing
  // on a mock that is safer than the database.
  const findUnique = vi.fn(({ where }: { where: { id: string } }) =>
    Promise.resolve(OPPORTUNITIES[where.id] ?? null),
  );
  const prisma = {
      opportunity: {
        findUnique,
        findFirst: vi.fn(({ where }: { where: { id: string; tenantId: string } }) => {
          const opp = OPPORTUNITIES[where.id];
          return Promise.resolve(opp && opp.tenantId === where.tenantId ? opp : null);
        }),
        update: vi.fn().mockResolvedValue({}),
        updateMany: vi.fn().mockResolvedValue({ count: 1 }),
      },
      tenant: {
        findUnique: vi.fn(({ where }: { where: { id: string } }) =>
          Promise.resolve(TENANTS[where.id] ?? null),
        ),
      },
      tenantProfile: { findUnique: vi.fn().mockResolvedValue(null) },
      topic: {
        findUnique: vi.fn(({ where }: { where: { id?: string; identifier?: string } }) => {
          const rows = [TOPIC_HIGH, TOPIC_LOW];
          const hit = where.id
            ? rows.find((t) => t.id === where.id)
            : rows.find((t) => t.identifier === where.identifier);
          return Promise.resolve(hit ?? null);
        }),
      },
      topicMatch: {
        // The K1 alignment row is the one with no opportunity on it; the loader reads it with
        // findFirst because Prisma cannot put `null` in a compound-unique where.
        findFirst: vi.fn(({ where }: { where: { topicId: string } }) =>
          Promise.resolve({ fitScore: where.topicId === 'topic-high' ? 95 : 20 }),
        ),
        upsert: vi.fn().mockResolvedValue({}),
      },
      topicStat: {
        findMany: vi.fn(({ where }: { where: { OR: { topicId?: string }[] } }) =>
          Promise.resolve(
            where.OR.some((c) => c.topicId === 'topic-high')
              ? [{ country: null, successRate: 16, topicId: 'topic-high' }]
              : [],
          ),
        ),
      },
      cordisParticipation: {
        findMany: vi.fn(({ where }: { where: Record<string, unknown> }) => {
          if ('projectId' in where) {
            return Promise.resolve(Array.from({ length: 25 }, (_, i) => ({ organisationId: `org-${i}` })));
          }
          return Promise.resolve(
            Array.from({ length: 3 }, (_, i) => ({
              role: 'coordinator',
              projectId: `p${i}`,
              project: { masterCall: 'HORIZON-CL5-2026-09-D4' },
            })),
          );
        }),
        // CORDIS is loaded (a row exists), so "no PIC" is a measured "no record" (FO-382).
        findFirst: vi.fn(() => Promise.resolve({ projectId: 'p0' })),
      },
      consortiumSeat: {
        findMany: vi.fn(({ where }: { where: { opportunityId: string } }) =>
          Promise.resolve(
            where.opportunityId === 'opp-pass'
              ? [
                  { roleKey: 'research', status: 'CONFIRMED' },
                  { roleKey: 'end_user', status: 'CONFIRMED' },
                ]
              : [],
          ),
        ),
      },
      seatCandidate: {
        // Honours the clauses it is given, so a query that drops `tenantId` picks up the other
        // tenant's row in `SEAT_CANDIDATES` here exactly as it would on an RLS-exempt role.
        findMany: vi.fn(({ where }: { where: { tenantId?: string; seatId: { in: string[] } } }) =>
          Promise.resolve(
            SEAT_CANDIDATES.filter(
              (c) => (!where.tenantId || c.tenantId === where.tenantId) && where.seatId.in.includes(c.seatId),
            ),
          ),
        ),
      },
      partnerBudgetShare: {
        // Same tenant rule as seatCandidate: a share row of another tenant is not returned.
        findMany: vi.fn(({ where }: { where: { tenantId?: string; seatId: { in: string[] } } }) =>
          Promise.resolve(
            PARTNER_BUDGET_SHARES.filter(
              (b) => (!where.tenantId || b.tenantId === where.tenantId) && where.seatId.in.includes(b.seatId),
            ),
          ),
        ),
      },
      gateDecision: {
        create: vi.fn().mockResolvedValue({ id: 'decision-1' }),
        // Honours the clauses it is given and picks the first row of the ordering, so a query that
        // drops `tenantId` or `deletedAt` picks up the wrong row here as it would in Postgres.
        findFirst: vi.fn(
          ({ where }: { where: { tenantId?: string; opportunityId: string; gate: string; deletedAt?: null } }) => {
            const rows = G0_DECISIONS.filter(
              (d) =>
                (!where.tenantId || d.tenantId === where.tenantId) &&
                d.opportunityId === where.opportunityId &&
                where.gate === 'G0' &&
                (where.deletedAt !== null || d.deletedAt === null),
            ).sort((a, b) => b.decidedAt - a.decidedAt);
            return Promise.resolve(rows[0] ?? null);
          },
        ),
      },
  };
  return {
    prisma,
    // The engine now runs inside the tenant's RLS context; the mock just hands the callback the
    // same client, so the per-statement `tenantId` clauses are what the tests actually measure.
    withTenant: vi.fn((_tenantId: string, cb: (tx: unknown) => unknown) => cb(prisma)),
  };
});

describe('Gate Evaluation Engine (M5)', () => {
  test('G0 gate passes when the evidence scores >= 70', async () => {
    const result = await evaluateGate('opp-pass', 'G0', 'tenant-1');
    expect(result.passed).toBe(true);
    expect(result.reasons.length).toBe(0);
  });

  test('G0 gate fails when the evidence scores < 70', async () => {
    const result = await evaluateGate('opp-fail', 'G0', 'tenant-1');
    expect(result.passed).toBe(false);
    expect(result.reasons[0]).toContain('below minimum threshold');
  });

  test('G0 gate ignores a stale g0Score column and uses the computed score', async () => {
    // Regression for the core defect: `opp-pass` carries a stored 12 (would fail) and `opp-fail` a
    // stored 99 (would pass). Both decisions must come out the other way round.
    const pass = await evaluateGate('opp-pass', 'G0', 'tenant-1');
    const fail = await evaluateGate('opp-fail', 'G0', 'tenant-1');
    expect(pass.passed).toBe(true);
    expect(fail.passed).toBe(false);

    const createCalls = vi.mocked(prisma.gateDecision.create).mock.calls as {
      data: { inputs: Record<string, unknown> };
    }[][];
    const decisions = createCalls.map((call) => call[0]!.data.inputs);
    const passInputs = decisions.find((i: Record<string, unknown>) => i.opportunityId === 'opp-pass')!;
    expect(passInputs.calculatedG0Score).toBe(93);
    // FO-382: `g0Score` now carries the score the gate used, so it cannot disagree with the
    // evidence on the same record. The stale column value is kept under `g0ScoreStored`.
    expect(passInputs.g0Score).toBe(93);
    expect(passInputs.g0ScoreStored).toBe(12);
  });

  test('G0 gate writes the score breakdown into the decision record', async () => {
    await evaluateGate('opp-pass', 'G0', 'tenant-1');
    const calls = vi.mocked(prisma.gateDecision.create).mock.calls as {
      data: { inputs: Record<string, unknown> };
    }[][];
    const last = calls[calls.length - 1]![0]!;
    const evidence = last.data.inputs.g0Evidence as Record<string, unknown>;
    expect(evidence).toBeTruthy();
    expect(evidence.contributions).toBeTruthy();
    expect(Array.isArray(evidence.sources)).toBe(true);
    expect(evidence.assessment).toBe('internal-pre-assessment');
  });

  test('G0 gate persists the computed score instead of leaving the invented one', async () => {
    await evaluateGate('opp-pass', 'G0', 'tenant-1');
    expect(prisma.opportunity.updateMany).toHaveBeenCalledWith({
      where: { id: 'opp-pass', tenantId: 'tenant-1' },
      data: { g0Score: 93 },
    });
  });

  test('G0 gate says so when there is no evidence to score the opportunity on', async () => {
    // Not a failure on merit: a tenant with no profile, no PIC and an opportunity with no topic has
    // nothing to be assessed against, and the gate must say that rather than report a number.
    const result = await evaluateGate('opp-unscored', 'G0', 'tenant-2');
    expect(result.passed).toBe(false);
    expect(result.reasons[0]).toContain('no scoring evidence');
  });

  test('G0 with no evidence files a record that says so throughout: no score, the old value kept apart (NG-59)', async () => {
    vi.mocked(prisma.gateDecision.create).mockClear();
    vi.mocked(prisma.opportunity.updateMany).mockClear();
    const result = await evaluateGate('opp-stale-unscored', 'G0', 'tenant-2');
    expect(result.passed).toBe(false);
    expect(result.reasons[0]).toContain('no scoring evidence');

    const call = vi.mocked(prisma.gateDecision.create).mock.calls.at(-1) as unknown as [{ data: { inputs: Record<string, unknown> } }];
    const inputs = call[0].data.inputs;
    expect(inputs.calculatedG0Score).toBeNull();
    expect((inputs.g0Evidence as Record<string, unknown>).score).toBeNull();
    // The score the decision shows must agree with "no evidence"; the stale 63 is only the audit trail.
    expect(inputs.g0Score).toBeNull();
    expect(inputs.g0ScoreStored).toBe(63);
    // And the column is emptied, as a rescore does (FO-384), so the board stops drawing the 63.
    // A rescore is not an edit (FO-384 B1): `updatedAt` stays what it was, guarded on the value read.
    expect(prisma.opportunity.updateMany).toHaveBeenCalledWith({
      where: { id: 'opp-stale-unscored', tenantId: 'tenant-2', updatedAt: new Date('2026-01-02T03:04:05.000Z') },
      data: { g0Score: null, updatedAt: new Date('2026-01-02T03:04:05.000Z') },
    });
  });

  test('G0 with no evidence and nothing stored writes no score at all', async () => {
    vi.mocked(prisma.opportunity.updateMany).mockClear();
    await evaluateGate('opp-unscored', 'G0', 'tenant-2');
    const call = vi.mocked(prisma.gateDecision.create).mock.calls.at(-1) as unknown as [{ data: { inputs: Record<string, unknown> } }];
    expect(call[0].data.inputs.g0Score).toBeNull();
    expect(call[0].data.inputs.g0ScoreStored).toBeNull();
    // Column already null: nothing to clear, so `@updatedAt` must not move (NG-59 review, finding 1).
    expect(prisma.opportunity.updateMany).not.toHaveBeenCalled();
  });

  test('G2 gate fails when seats are still OPEN', async () => {
    const result = await evaluateGate('opp-fail', 'G2', 'tenant-1');
    expect(result.passed).toBe(false);
    expect(result.reasons[0]).toContain('Consortium lock failed');
  });
});

/**
 * Cross-tenant isolation (CLAUDE.md §1).
 *
 * The engine used to read the opportunity with `findUnique({ where: { id } })` — no tenant clause —
 * and then write the `GateDecision` and the stage update under whatever `tenantId` it was handed.
 * Nothing in the engine stopped tenant B from evaluating, filing a decision on and *advancing the
 * stage of* tenant A's opportunity; the only thing that did was the one caller remembering to check
 * ownership first. `opp-pass` belongs to `tenant-1`, so every call below uses `tenant-2`'s id.
 */
describe('Gate Evaluation Engine — tenant isolation', () => {
  beforeEach(() => {
    vi.mocked(prisma.gateDecision.create).mockClear();
    vi.mocked(prisma.opportunity.updateMany).mockClear();
  });

  test('refuses an opportunity id belonging to another tenant', async () => {
    await expect(evaluateGate('opp-pass', 'G0', 'tenant-2')).rejects.toBeInstanceOf(
      GateOpportunityNotFoundError,
    );
  });

  test('the refusal is an error, never a silent null or a zero score', async () => {
    // A `{ passed: false }` here would read as "assessed and rejected" on screen, which is a
    // different and untrue statement from "not yours to assess".
    const outcome = await evaluateGate('opp-pass', 'G0', 'tenant-2').then(
      (r) => ({ kind: 'resolved' as const, r }),
      (e: unknown) => ({ kind: 'rejected' as const, e }),
    );
    expect(outcome.kind).toBe('rejected');
  });

  test('files no GateDecision and moves no stage on a cross-tenant call', async () => {
    await evaluateGate('opp-pass', 'G0', 'tenant-2').catch(() => {});
    expect(prisma.gateDecision.create).not.toHaveBeenCalled();
    expect(prisma.opportunity.updateMany).not.toHaveBeenCalled();
  });

  test('the error does not disclose that the id exists under another tenant', async () => {
    const err = await evaluateGate('opp-pass', 'G0', 'tenant-2').catch((e: Error) => e);
    const missing = await evaluateGate('no-such-opportunity', 'G0', 'tenant-2').catch(
      (e: Error) => e,
    );
    expect((err as Error).message.replace('opp-pass', 'X')).toBe(
      (missing as Error).message.replace('no-such-opportunity', 'X'),
    );
  });

  test('the passing stage update is tenant-scoped, not update-by-id', async () => {
    await evaluateGate('opp-pass', 'G0', 'tenant-1');
    expect(prisma.opportunity.updateMany).toHaveBeenCalledWith({
      where: { id: 'opp-pass', tenantId: 'tenant-1' },
      data: { stage: 'G0' },
    });
    // `update` by bare id is the shape that could move another tenant's row.
    expect(prisma.opportunity.update).not.toHaveBeenCalled();
  });
});

/**
 * G3 — evaluation-score gate. CLAUDE.md ("her kapı kuralı ... için birim test zorunlu")
 * asks for a unit test per gate rule and G3 had none.
 *
 * The branch these pin is the empty `evaluations` list. G3 reads the *last* element of
 * that list; under `noUncheckedIndexedAccess` that read is `T | undefined`, and the
 * tempting one-line fix (`evaluations[len - 1]!`) would send an empty list straight into
 * `Math.min(undefined, undefined, undefined)` — NaN, which compares false against every
 * threshold and files a GateDecision reading "Criterion score NaN is below minimum".
 * A proposal nobody has evaluated would be recorded as one that was evaluated and failed.
 * The guard narrows off the element instead, so an empty list keeps taking the
 * `mockEvaluation` branch it always took.
 */
describe('Gate Evaluation Engine — G3 evaluation scores', () => {
  beforeEach(() => {
    vi.mocked(prisma.gateDecision.create).mockClear();
  });

  const lastDecisionInputs = (): Record<string, unknown> => {
    const calls = vi.mocked(prisma.gateDecision.create).mock.calls as {
      data: { inputs: Record<string, unknown> };
    }[][];
    return calls[calls.length - 1]![0]!.data.inputs;
  };

  test('passes when the latest evaluation clears both thresholds', async () => {
    // 4.5 / 4.5 / 4.0 → min 4.0 (≥ 4.0) and total 13.0 (≥ 12.0).
    const result = await evaluateGate('opp-pass', 'G3', 'tenant-1');
    expect(result.passed).toBe(true);
    expect(result.reasons).toEqual([]);
    const inputs = lastDecisionInputs();
    expect(inputs.minCriterionScore).toBe(4.0);
    expect(inputs.totalScore).toBe(13.0);
  });

  test('fails and names both thresholds when the latest evaluation is short', async () => {
    // 2.0 / 3.0 / 2.5 → min 2.0 (< 4.0) and total 7.5 (< 12.0).
    const result = await evaluateGate('opp-fail', 'G3', 'tenant-1');
    expect(result.passed).toBe(false);
    expect(result.reasons.some((r) => r.includes('Criterion score 2'))).toBe(true);
    expect(result.reasons.some((r) => r.includes('below minimum required 12'))).toBe(true);
  });

  test('an unevaluated opportunity is not scored at all, not scored as NaN', async () => {
    // `opp-unscored` carries `evaluations: []`. This is the case the guard covers.
    const result = await evaluateGate('opp-unscored', 'G3', 'tenant-2');

    const inputs = lastDecisionInputs();
    expect(inputs.mockEvaluation).toBe(true);
    // Nothing was measured, so no measurement is filed.
    expect(inputs.minCriterionScore).toBeUndefined();
    expect(inputs.totalScore).toBeUndefined();
    expect(result.passed).toBe(true);
    expect(result.reasons).toEqual([]);
  });

  test('no gate reason ever reports a NaN score', async () => {
    // The exact string a `!` on the index read would produce.
    for (const [id, tenant] of [
      ['opp-pass', 'tenant-1'],
      ['opp-fail', 'tenant-1'],
      ['opp-unscored', 'tenant-2'],
    ] as const) {
      const result = await evaluateGate(id, 'G3', tenant);
      expect(result.reasons.join(' ')).not.toContain('NaN');
      const inputs = lastDecisionInputs();
      for (const key of ['minCriterionScore', 'totalScore'] as const) {
        if (inputs[key] !== undefined) expect(Number.isNaN(inputs[key] as number)).toBe(false);
      }
    }
  });
});

describe('G1 gate: G0 has to be passed first (NG-26)', () => {
  // Ships off (NG-364, owner decision 25.11.2026); these expectations are for the rule switched on.
  withLetterOfIntentRule(true);
  beforeEach(() => vi.clearAllMocks());

  test('no G0 decision: refused, filed, the stage stays, and the other faults are still reported', async () => {
    const result = await evaluateGate('opp-g1-no-g0', 'G1', 'tenant-1');

    expect(result).toEqual({
      passed: false,
      reasons: ['G0 has not been passed: no G0 decision is on file'],
      reasonDetails: [{ code: 'G1_G0_NOT_DECIDED' }],
    });
    expect(prisma.opportunity.updateMany).not.toHaveBeenCalled();
    expect(prisma.gateDecision.create).toHaveBeenCalledTimes(1);
  });

  test.each([
    ['opp-g1-g0-failed', 'G1_G0_LAST_FAILED'],
    ['opp-g1-g0-pass-then-fail', 'G1_G0_LAST_FAILED'],
    ['opp-g1-g0-erased-pass', 'G1_G0_NOT_DECIDED'],
    ['opp-g1-g0-foreign-pass', 'G1_G0_NOT_DECIDED'],
  ])('%s → %s', async (id, code) => {
    const result = await evaluateGate(id, 'G1', 'tenant-1');

    expect(result.passed).toBe(false);
    expect(result.reasonDetails).toEqual([{ code }]);
    expect(prisma.opportunity.updateMany).not.toHaveBeenCalled();
  });

  test('failed, then passed: the latest decision counts', async () => {
    expect(await evaluateGate('opp-g1-g0-fail-then-pass', 'G1', 'tenant-1')).toEqual({ passed: true, reasons: [] });
  });

  test('the decision is read in the tenant, for this opportunity and gate, newest first, skipping erased rows', async () => {
    await evaluateGate('opp-g1-ready', 'G1', 'tenant-1');
    expect(prisma.gateDecision.findFirst).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { tenantId: 'tenant-1', opportunityId: 'opp-g1-ready', gate: 'G0', deletedAt: null },
        orderBy: [{ decidedAt: 'desc' }, { id: 'desc' }],
      }),
    );
  });

  test('the other gates do not read it', async () => {
    await evaluateGate('opp-pass', 'G2', 'tenant-1');
    expect(prisma.gateDecision.findFirst).not.toHaveBeenCalled();
  });
});

describe('G1 gate: critical roles and their backups', () => {
  // Ships off (NG-364, owner decision 25.11.2026); these expectations are for the rule switched on.
  withLetterOfIntentRule(true);
  beforeEach(() => vi.clearAllMocks());

  const filed = () =>
    (prisma.gateDecision.create as unknown as { mock: { calls: [{ data: { passed: boolean; inputs: Record<string, unknown> } }][] } })
      .mock.calls[0]![0].data;

  test.each([
    ['opp-g1-no-seats', /no critical seat/i],
    ['opp-g1-no-required', /no critical seat/i],
    ['opp-g1-open', /research.*not filled.*OPEN/i],
    ['opp-g1-invited', /research.*not filled.*INVITED/i],
    ['opp-g1-nobody', /research.*not filled.*names no organisation/i],
    ['opp-g1-no-backup', /research.*no backup candidate/i],
    ['opp-g1-only-occupant', /research.*no backup candidate/i],
    ['opp-g1-foreign-backup', /research.*no backup candidate/i],
    // K-580035=A: a backup the old matcher or the retired consortium scorer wrote is not a backup.
    ['opp-g1-legacy-backup', /research.*no backup candidate/i],
    ['opp-g1-consortium-backup', /research.*no backup candidate/i],
  ])('%s is refused, files the refusal and does not move the stage', async (id, reason) => {
    const result = await evaluateGate(id, 'G1', 'tenant-1');

    expect(result.passed).toBe(false);
    expect(result.reasons.join(' | ')).toMatch(reason);
    expect(filed().passed).toBe(false);
    expect(prisma.opportunity.updateMany).not.toHaveBeenCalled();
  });

  test('every fault is reported at once, not just the first', async () => {
    const result = await evaluateGate('opp-g1-two-faults', 'G1', 'tenant-1');

    expect(result.passed).toBe(false);
    expect(result.reasons).toHaveLength(2);
    expect(result.reasons.join(' | ')).toMatch(/research.*not filled/i);
    expect(result.reasons.join(' | ')).toMatch(/end_user.*no backup candidate/i);
  });

  test('filled critical roles with a backup each pass and advance the stage', async () => {
    const result = await evaluateGate('opp-g1-ready', 'G1', 'tenant-1');

    expect(result).toEqual({ passed: true, reasons: [] });
    expect(prisma.opportunity.updateMany).toHaveBeenCalledWith({
      where: { id: 'opp-g1-ready', tenantId: 'tenant-1' },
      data: { stage: 'G1' },
    });
  });

  test('an optional seat neither blocks the gate nor stands in for a critical one', async () => {
    expect((await evaluateGate('opp-g1-optional-open', 'G1', 'tenant-1')).passed).toBe(true);
  });

  test('the checked values are filed as inputs and the coordinator check is kept', async () => {
    await evaluateGate('opp-g1-ready', 'G1', 'tenant-1');
    expect(filed().inputs).toMatchObject({
      coordinatorRoleCheck: true,
      criticalSeatsCount: 2,
      unfilledCriticalRoles: [],
      criticalRolesWithoutBackup: [],
    });

    vi.clearAllMocks();
    await evaluateGate('opp-g1-no-seats', 'G1', 'tenant-1');
    expect(filed().inputs).toMatchObject({ coordinatorRoleCheck: true, criticalSeatsCount: 0 });
  });

  test('a partner-role opportunity still does not get the coordinator marker', async () => {
    await evaluateGate('opp-g1-no-backup', 'G1', 'tenant-1');
    expect(filed().inputs).not.toHaveProperty('coordinatorRoleCheck');
  });

  test('backups are read inside the tenant', async () => {
    await evaluateGate('opp-g1-ready', 'G1', 'tenant-1');
    expect(prisma.seatCandidate.findMany).toHaveBeenCalledWith(
      expect.objectContaining({ where: expect.objectContaining({ tenantId: 'tenant-1' }) }),
    );
  });

  test('the other gates never read candidates', async () => {
    await evaluateGate('opp-pass', 'G2', 'tenant-1');
    expect(prisma.seatCandidate.findMany).not.toHaveBeenCalled();
  });
});

describe('G1 gate: a letter of intent from every critical member (NG-364, spec §12)', () => {
  // Ships off (NG-364, owner decision 25.11.2026); these expectations are for the rule switched on.
  withLetterOfIntentRule(true);
  beforeEach(() => vi.clearAllMocks());

  type Filed = { passed: boolean; ruleVersion: string; inputs: Record<string, unknown> };
  const filed = () =>
    (prisma.gateDecision.create as unknown as { mock: { calls: [{ data: Filed }][] } }).mock.calls[0]![0].data;

  test.each([
    ['opp-g1-no-loi', 'stage MET, no letter'],
    ['opp-g1-no-stage', 'a seat from before the migration'],
    ['opp-g1-loi-no-date', 'stage LOI but no date'],
    ['opp-g1-loi-moved-back', 'a letter on file but the stage moved back to MET'],
  ])('%s (%s) is refused with G1_NO_LOI, filed, and the stage stays', async (id) => {
    const result = await evaluateGate(id, 'G1', 'tenant-1');

    expect(result).toEqual({
      passed: false,
      reasons: ['Critical role research has no letter of intent on file'],
      reasonDetails: [{ code: 'G1_NO_LOI', values: { role: 'research' } }],
    });
    expect(filed()).toMatchObject({ passed: false, inputs: { criticalRolesWithoutLoi: ['research'] } });
    expect(prisma.opportunity.updateMany).not.toHaveBeenCalled();
  });

  test('a tenant-private partner with its letter passes', async () => {
    expect(await evaluateGate('opp-g1-partner-loi', 'G1', 'tenant-1')).toEqual({ passed: true, reasons: [] });
  });

  test('every critical member with a letter: passes, files an empty list and rule version 1.1', async () => {
    expect((await evaluateGate('opp-g1-ready', 'G1', 'tenant-1')).passed).toBe(true);
    expect(filed()).toMatchObject({ ruleVersion: '1.1', inputs: { criticalRolesWithoutLoi: [] } });
  });

  test('a seat that names nobody is refused once, as not filled, not again for its letter', async () => {
    const result = await evaluateGate('opp-g1-open', 'G1', 'tenant-1');
    expect(result.reasonDetails).toEqual([{ code: 'G1_SEAT_NOT_FILLED', values: { role: 'research', status: 'OPEN' } }]);
    expect(filed().inputs).toMatchObject({ criticalRolesWithoutLoi: [] });
  });

  test('the other gates keep rule version 1.0', async () => {
    await evaluateGate('opp-pass', 'G2', 'tenant-1');
    expect(filed().ruleVersion).toBe('1.0');
  });
});

describe('G1 gate: an agreed budget share from every critical member (NG-33, spec §12 G1)', () => {
  let restore: (() => void) | undefined;
  beforeEach(() => {
    vi.clearAllMocks();
    restore = setAgreedBudgetShareRule(true);
  });
  afterEach(() => {
    restore?.();
    restore = undefined;
  });

  type Filed = { passed: boolean; ruleVersion: string; inputs: Record<string, unknown> };
  const lastFiled = () =>
    (prisma.gateDecision.create as unknown as { mock: { calls: [{ data: Filed }][] } }).mock.calls.at(-1)![0].data;

  test('an agreed share: passes, files an empty list', async () => {
    expect(await evaluateGate('opp-g1-share-agreed', 'G1', 'tenant-1')).toEqual({ passed: true, reasons: [] });
    expect(lastFiled()).toMatchObject({ passed: true, inputs: { criticalRolesWithoutAgreedBudgetShare: [] } });
  });

  test.each([
    ['opp-g1-share-missing', 'no share row (a share of another tenant on the seat does not count)'],
    ['opp-g1-share-proposed', 'a share that is proposed, not agreed'],
  ])('%s (%s) is refused with G1_NO_AGREED_BUDGET_SHARE, filed, and the stage stays', async (id) => {
    const result = await evaluateGate(id, 'G1', 'tenant-1');

    expect(result).toEqual({
      passed: false,
      reasons: ['Critical role research has no agreed budget share'],
      reasonDetails: [{ code: 'G1_NO_AGREED_BUDGET_SHARE', values: { role: 'research' } }],
    });
    expect(lastFiled()).toMatchObject({ passed: false, inputs: { criticalRolesWithoutAgreedBudgetShare: ['research'] } });
    expect(prisma.opportunity.updateMany).not.toHaveBeenCalled();
  });

  test('reopening: a G1 pass whose member then leaves is refused again and filed as a fresh refusal', async () => {
    expect((await evaluateGate('opp-g1-share-leaves', 'G1', 'tenant-1')).passed).toBe(true);
    expect(lastFiled().passed).toBe(true);

    // The member withdraws: the seat goes back to OPEN with no organisation (the state a withdrawal leaves).
    const seat = (OPPORTUNITIES['opp-g1-share-leaves']!.seats as Record<string, unknown>[])[0]!;
    const before = { ...seat };
    Object.assign(seat, { status: 'OPEN', organizationId: null });
    try {
      const result = await evaluateGate('opp-g1-share-leaves', 'G1', 'tenant-1');
      expect(result).toEqual({
        passed: false,
        reasons: ['Critical role research is not filled: seat status is OPEN'],
        reasonDetails: [{ code: 'G1_SEAT_NOT_FILLED', values: { role: 'research', status: 'OPEN' } }],
      });
      expect(lastFiled()).toMatchObject({ passed: false });
    } finally {
      Object.assign(seat, before);
    }
  });

  test('the seat rules are unchanged: a filled seat with no backup is still refused as before', async () => {
    // This seat has no share either, so the share refusal comes too; the backup refusal must still be there.
    const result = await evaluateGate('opp-g1-no-backup', 'G1', 'tenant-1');
    expect(result.passed).toBe(false);
    expect(result.reasonDetails).toContainEqual({ code: 'G1_NO_BACKUP', values: { role: 'research' } });
  });
});

describe('G1 gate: the budget-share rule ships off (NG-33)', () => {
  beforeEach(() => vi.clearAllMocks());

  test('the shipped default does not require an agreed share', () => {
    expect(DEFAULT_GATE_RULES.G1.requireAgreedBudgetShareForCriticalSeats).toBe(false);
  });

  test('with the rule off, a seat with no share still passes and files no share refusal', async () => {
    expect(await evaluateGate('opp-g1-share-missing', 'G1', 'tenant-1')).toEqual({ passed: true, reasons: [] });
    const call = vi.mocked(prisma.gateDecision.create).mock.calls.at(-1) as unknown as [{ data: { inputs: Record<string, unknown> } }];
    expect(call[0].data.inputs).not.toHaveProperty('criticalRolesWithoutAgreedBudgetShare');
    expect(prisma.partnerBudgetShare.findMany).not.toHaveBeenCalled();
  });
});

describe('G1 gate: the letter-of-intent rule ships off (NG-364, owner decision 25.11.2026)', () => {
  beforeEach(() => vi.clearAllMocks());

  // Seats from before the migration carry no member stage, so a rule that started on would stop every
  // opportunity with a critical role at G1 until the NG-20 Phase 2 screen lets people enter letters.
  test('the shipped default does not require a letter', () => {
    expect(DEFAULT_GATE_RULES.G1.requireLetterOfIntentForCriticalSeats).toBe(false);
  });

  const filedInputs = () =>
    (prisma.gateDecision.create as unknown as { mock: { calls: [{ data: { inputs: Record<string, unknown> } }][] } }).mock
      .calls[0]![0].data.inputs;

  test.each(['opp-g1-no-loi', 'opp-g1-no-stage'])('%s: no letter on a critical seat passes G1 with the shipped default', async (id) => {
    expect(await evaluateGate(id, 'G1', 'tenant-1')).toEqual({ passed: true, reasons: [] });
    expect(prisma.opportunity.updateMany).toHaveBeenCalled();
    // NG-368 (Ö-3): with the rule off the decision does not record the letters it did not check.
    expect(filedInputs()).not.toHaveProperty('criticalRolesWithoutLoi');
  });

  test.each(['opp-g1-no-loi', 'opp-g1-no-stage'])('%s: the same seat is refused with G1_NO_LOI once the rule is on', async (id) => {
    const restore = setLetterOfIntentRule(true);
    try {
      expect(await evaluateGate(id, 'G1', 'tenant-1')).toEqual({
        passed: false,
        reasons: ['Critical role research has no letter of intent on file'],
        reasonDetails: [{ code: 'G1_NO_LOI', values: { role: 'research' } }],
      });
      expect(prisma.opportunity.updateMany).not.toHaveBeenCalled();
    } finally {
      restore();
    }
  });

  // The screen reads the same switch, so it shows a missing letter without calling it a blocker.
  test('the consortium screen input says whether the letter is required', async () => {
    const seat = { id: 's-1', roleKey: 'research', required: true, status: 'CONFIRMED', organizationId: 'org-1', partnerOrgId: null,
      memberStage: null, memberStageAt: null, loiReceivedAt: null, loiDocumentUrl: null };
    const tx = {
      opportunity: { findFirst: async () => ({ id: 'opp-1' }) },
      consortiumSeat: { findMany: async () => [seat] },
      seatCandidate: { findMany: async () => [] },
      // NG-390: the loader reads the tenant's G1 choices (Tenant.settings); none here = the code defaults.
      tenant: { findUnique: async () => ({ settings: null }) },
    } as unknown as TenantTx;

    expect(await loadG1ConsortiumInputs(tx, 'tenant-1', 'opp-1')).toMatchObject({
      criticalRolesWithoutLoi: ['research'],
      letterOfIntentRequired: false,
    });
    const restore = setLetterOfIntentRule(true);
    try {
      expect(await loadG1ConsortiumInputs(tx, 'tenant-1', 'opp-1')).toMatchObject({ letterOfIntentRequired: true });
    } finally {
      restore();
    }
  });

  // NG-391: the agreed-share list uses the share rows the page read; the loader reads none itself,
  // so a failed share read on the page cannot take the G1 band down with it.
  test('the consortium screen input lists unagreed shares from the rows it is given, and none when not given', async () => {
    const seat = { id: 's-1', roleKey: 'research', required: true, status: 'CONFIRMED', organizationId: 'org-1', partnerOrgId: null,
      memberStage: null, memberStageAt: null, loiReceivedAt: null, loiDocumentUrl: null };
    const tx = {
      opportunity: { findFirst: async () => ({ id: 'opp-1' }) },
      consortiumSeat: { findMany: async () => [seat] },
      seatCandidate: { findMany: async () => [] },
      // NG-390: the loader reads the tenant's G1 choices (Tenant.settings); none here = the code defaults.
      tenant: { findUnique: async () => ({ settings: null }) },
    } as unknown as TenantTx;

    expect(await loadG1ConsortiumInputs(tx, 'tenant-1', 'opp-1', [{ seatId: 's-1', agreedAt: null }])).toMatchObject({
      criticalRolesWithoutAgreedShare: ['research'],
      budgetShareRequired: false,
    });
    expect(await loadG1ConsortiumInputs(tx, 'tenant-1', 'opp-1', [{ seatId: 's-1', agreedAt: new Date('2026-11-02') }]))
      .toMatchObject({ criticalRolesWithoutAgreedShare: [] });
    expect(await loadG1ConsortiumInputs(tx, 'tenant-1', 'opp-1')).toMatchObject({ criticalRolesWithoutAgreedShare: null });
  });
});

/**
 * NG-59, PR #325 review finding 1 (TopicMatch half): clearing a stored G0 must not invent a
 * TopicMatch row just to hold a null. It nulls the per-opportunity row only if one exists.
 * The gate fixtures above all resolve to a score or to `topicId: null`, so the topic branch of
 * `clearStoredG0` is exercised here with a no-evidence computation that does carry a topic.
 */
describe('clearStoredG0 — TopicMatch branch (NG-59)', () => {
  const noEvidenceWithTopic = () =>
    computeG0FromSnapshot('tenant-2', { opportunityId: 'opp-1', topicId: 'topic-1' }, {
      tenant: { country: null, pic: null, picRegistryStatus: null },
      profile: null,
      topic: null,
      topicFitScore: null,
      baseRatePct: null,
      intendedRole: null,
      seats: [],
      cordis: null,
    });

  const fakeTx = (existing: { id: string } | null) => ({
    opportunity: {
      findFirst: vi.fn().mockResolvedValue({ updatedAt: new Date('2026-01-02T03:04:05.000Z'), g0Score: 41 }),
      updateMany: vi.fn().mockResolvedValue({ count: 1 }),
    },
    topicMatch: {
      findFirst: vi.fn().mockResolvedValue(existing),
      upsert: vi.fn().mockResolvedValue({}),
      create: vi.fn().mockResolvedValue({}),
      update: vi.fn().mockResolvedValue({}),
      updateMany: vi.fn().mockResolvedValue({ count: 1 }),
    },
  });

  test('the fixture is a topic-bearing computation with no score', () => {
    const c = noEvidenceWithTopic();
    expect(c.score).toBeNull();
    expect(c.topicId).toBe('topic-1');
  });

  test('no TopicMatch row yet: nothing is created or upserted', async () => {
    const tx = fakeTx(null);
    const cleared = await clearStoredG0(tx as never, noEvidenceWithTopic());
    expect(cleared).toBe(true);
    expect(tx.opportunity.updateMany).toHaveBeenCalled(); // the column is still emptied
    expect(tx.topicMatch.upsert).not.toHaveBeenCalled();
    expect(tx.topicMatch.create).not.toHaveBeenCalled();
    expect(tx.topicMatch.update).not.toHaveBeenCalled();
    expect(tx.topicMatch.updateMany).not.toHaveBeenCalled();
  });

  test('a TopicMatch row exists: its g0Score is set to null, nothing is created', async () => {
    const tx = fakeTx({ id: 'tm-1' });
    await clearStoredG0(tx as never, noEvidenceWithTopic());
    expect(tx.topicMatch.upsert).not.toHaveBeenCalled();
    expect(tx.topicMatch.create).not.toHaveBeenCalled();
    expect(tx.topicMatch.findFirst).toHaveBeenCalledWith(
      expect.objectContaining({ where: { tenantId: 'tenant-2', topicId: 'topic-1', opportunityId: 'opp-1' } }),
    );
    expect(tx.topicMatch.update).toHaveBeenCalledWith({
      where: { id: 'tm-1' },
      data: expect.objectContaining({ g0Score: null }),
    });
  });
});

/**
 * NG-48 (BE-07, spec §17.3): a call change sends a linked opportunity back to G0 re-approval.
 * While `g0ReapprovalRequiredAt` is set no later gate passes; a G0 pass clears it and leaves a
 * later stage where it is; a G0 refusal leaves it set.
 */
describe('G0 re-approval after a call change (NG-48)', () => {
  const FLAGGED_AT = new Date('2026-11-20T09:00:00.000Z');
  const flag = { g0ReapprovalRequiredAt: FLAGGED_AT, g0ReapprovalChangeId: 'change-1' };
  Object.assign(OPPORTUNITIES, {
    'opp-reapp-g2': { ...OPPORTUNITIES['opp-pass'], id: 'opp-reapp-g2', stage: 'G2', ...flag },
    'opp-reapp-g0': { ...OPPORTUNITIES['opp-pass'], id: 'opp-reapp-g0', stage: 'G0', ...flag },
    'opp-reapp-fail': { ...OPPORTUNITIES['opp-fail'], id: 'opp-reapp-fail', stage: 'G1', ...flag },
    'opp-reapp-g1-ready': { ...OPPORTUNITIES['opp-g1-ready'], id: 'opp-reapp-g1-ready', ...flag },
    'opp-reapp-cleared': { ...OPPORTUNITIES['opp-pass'], id: 'opp-reapp-cleared', stage: 'G2', g0ReapprovalRequiredAt: null, g0ReapprovalChangeId: null },
  });
  G0_DECISIONS.push(g0Row('opp-reapp-g1-ready', true));
  withLetterOfIntentRule(false);
  beforeEach(() => vi.clearAllMocks());
  /** The opportunity writes that are not the G0 score (`persistG0` writes `g0Score` on every scored G0). */
  const stateWrites = () =>
    vi.mocked(prisma.opportunity.updateMany).mock.calls
      .map(([arg]) => arg)
      .filter((arg) => !('g0Score' in (arg.data as Record<string, unknown>)));

  test.each(['G1', 'G2', 'G3', 'G4'] as const)('%s is refused while re-approval is pending; nothing is written but the decision', async (gate) => {
    const result = await evaluateGate(gate === 'G1' ? 'opp-reapp-g1-ready' : 'opp-reapp-g2', gate, 'tenant-1');

    expect(result.passed).toBe(false);
    expect(result.reasonDetails?.[0]).toEqual({ code: 'G0_REAPPROVAL_REQUIRED' });
    expect(prisma.opportunity.updateMany).not.toHaveBeenCalled();
    expect(prisma.gateDecision.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          passed: false,
          inputs: expect.objectContaining({ g0ReapprovalRequiredAt: FLAGGED_AT.toISOString(), g0ReapprovalChangeId: 'change-1' }),
        }),
      }),
    );
  });

  test('the same G1 opportunity without the flag passes: the flag is the only fault above', async () => {
    expect(await evaluateGate('opp-g1-ready', 'G1', 'tenant-1')).toEqual({ passed: true, reasons: [] });
  });

  test('a G0 pass past G0 clears the flag (for the change it saw) and keeps the stage', async () => {
    const result = await evaluateGate('opp-reapp-g2', 'G0', 'tenant-1');

    expect(result.passed).toBe(true);
    expect(stateWrites()).toEqual([
      {
        where: { id: 'opp-reapp-g2', tenantId: 'tenant-1', g0ReapprovalChangeId: 'change-1' },
        data: { g0ReapprovalRequiredAt: null, g0ReapprovalChangeId: null },
      },
    ]);
  });

  test('a G0 pass at G0 clears the flag and writes the stage as before', async () => {
    await evaluateGate('opp-reapp-g0', 'G0', 'tenant-1');

    expect(prisma.opportunity.updateMany).toHaveBeenCalledWith({
      where: { id: 'opp-reapp-g0', tenantId: 'tenant-1', g0ReapprovalChangeId: 'change-1' },
      data: { g0ReapprovalRequiredAt: null, g0ReapprovalChangeId: null },
    });
    expect(prisma.opportunity.updateMany).toHaveBeenCalledWith({
      where: { id: 'opp-reapp-g0', tenantId: 'tenant-1' },
      data: { stage: 'G0' },
    });
  });

  test('a G0 refusal leaves the flag set and the stage alone', async () => {
    const result = await evaluateGate('opp-reapp-fail', 'G0', 'tenant-1');

    expect(result.passed).toBe(false);
    expect(result.reasonDetails?.map((r) => r.code)).not.toContain('G0_REAPPROVAL_REQUIRED');
    expect(stateWrites()).toEqual([]);
  });

  test('without the flag a G0 pass does not touch the re-approval columns', async () => {
    await evaluateGate('opp-reapp-cleared', 'G0', 'tenant-1');
    for (const [arg] of vi.mocked(prisma.opportunity.updateMany).mock.calls) {
      expect(JSON.stringify(arg)).not.toContain('g0Reapproval');
    }
  });
});
