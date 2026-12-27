import { describe, it, expect, vi, beforeEach } from 'vitest';

/**
 * NG-498 — orphaned AI credit reservations. The pure finder decides what is an orphan; the refund
 * gate re-checks under the tenant lock and must not refund a result that was settled after the scan.
 */

const M18_REF = 'M18:eligibility:6f1c2a3e-1111-4222-8333-444455556666';
const M18_REF_2 = 'M18:eligibility:7a2d3b4f-1111-4222-8333-444455557777';
const M17_REF = 'cln0abc123:1765000000000';
const PROPOSAL_REF = 'cmproposal42';

const since = new Date('2026-12-01T00:00:00Z');
const before = new Date('2026-12-08T09:30:00Z');
const old = new Date('2026-12-05T08:00:00Z');
const young = new Date('2026-12-08T09:55:00Z');

const mockTx = vi.hoisted(() => ({
  creditLedger: { findFirst: vi.fn(), create: vi.fn() },
}));
const mockDb = vi.hoisted(() => ({
  withTenant: vi.fn(),
  prisma: { tenant: { findMany: vi.fn() } },
}));
vi.mock('@/lib/db', () => ({ withTenant: mockDb.withTenant, prisma: mockDb.prisma }));

const mockLlm = vi.hoisted(() => ({
  lockTenantCredits: vi.fn(),
  releaseAiReservation: vi.fn(),
}));
vi.mock('@/lib/llm', () => ({
  lockTenantCredits: mockLlm.lockTenantCredits,
  releaseAiReservation: mockLlm.releaseAiReservation,
}));

const mockAlert = vi.hoisted(() => ({ recordAlert: vi.fn() }));
vi.mock('@/lib/observability/system-alert', () => ({ recordAlert: mockAlert.recordAlert }));

import {
  GENERIC_SETTLE_FLOOR,
  MIN_IN_FLIGHT_MINUTES,
  RECONCILE_TAIL_MS,
  assertReconcilable,
  assertSinceAllowed,
  findOrphanReservations,
  reconcileAiReservations,
  refundOrphanReservation,
  RESERVATION_REF_PATTERNS,
  SETTLE_MARKER_FLOOR,
  settleFloor,
  type ReservationDebit,
} from './ai-reservation-reconcile';
import { LLM_CALL_TOTAL_MS, LLM_RETRY_OVERSHOOT_MS, SETTLE_LOCK_WAIT_MS } from './llm-limits';

const debit = (over: Partial<ReservationDebit> & Pick<ReservationDebit, 'refId' | 'module'>): ReservationDebit => ({
  tenantId: 't1',
  createdAt: old,
  ...over,
});

describe('findOrphanReservations (pure)', () => {
  const window = { since, before };

  it('reports an M18 debit with neither refund nor settle row as an orphan', () => {
    const orphans = findOrphanReservations([debit({ module: 'M18', refId: M18_REF })], [], window);
    expect(orphans).toEqual([expect.objectContaining({ tenantId: 't1', module: 'M18', refId: M18_REF })]);
  });

  it('does not report a reservation that was refunded (refund:M18 row)', () => {
    const orphans = findOrphanReservations(
      [debit({ module: 'M18', refId: M18_REF })],
      [{ tenantId: 't1', refId: M18_REF, reason: 'refund:M18' }],
      window,
    );
    expect(orphans).toEqual([]);
  });

  it('does not report a delivered reservation (settle:M18 row keeps its charge)', () => {
    const orphans = findOrphanReservations(
      [debit({ module: 'M18', refId: M18_REF })],
      [{ tenantId: 't1', refId: M18_REF, reason: 'settle:M18' }],
      window,
    );
    expect(orphans).toEqual([]);
  });

  it('covers M17 runs too: an M17 orphan is found, a settled M17 run is not', () => {
    const debits = [debit({ module: 'M17', refId: M17_REF }), debit({ module: 'M17', refId: 'cln0def456:1765000000001' })];
    const orphans = findOrphanReservations(debits, [{ tenantId: 't1', refId: 'cln0def456:1765000000001', reason: 'settle:M17' }], window);
    expect(orphans.map((o) => o.refId)).toEqual([M17_REF]);
  });

  it('skips an unreserved debit (usage row whose refId is a proposal id, not a reservation ref)', () => {
    const orphans = findOrphanReservations([debit({ module: 'M17', refId: PROPOSAL_REF })], [], window);
    expect(orphans).toEqual([]);
  });

  it('skips a refId that does not match the module it is booked under', () => {
    const orphans = findOrphanReservations([debit({ module: 'M17', refId: M18_REF })], [], window);
    expect(orphans).toEqual([]);
  });

  it('skips debits younger than the window end (may still be in flight)', () => {
    const orphans = findOrphanReservations([debit({ module: 'M18', refId: M18_REF, createdAt: young })], [], window);
    expect(orphans).toEqual([]);
  });

  it('skips debits before the settle-marker rollout (since): unmarked but delivered history', () => {
    const orphans = findOrphanReservations(
      [debit({ module: 'M18', refId: M18_REF, createdAt: new Date('2026-11-20T00:00:00Z') })],
      [],
      window,
    );
    expect(orphans).toEqual([]);
  });

  it('a marker of another tenant does not close this tenant\'s reservation', () => {
    const orphans = findOrphanReservations(
      [debit({ module: 'M18', refId: M18_REF, tenantId: 't1' })],
      [{ tenantId: 't2', refId: M18_REF, reason: 'settle:M18' }],
      window,
    );
    expect(orphans).toHaveLength(1);
  });

  it('is idempotent: after the refund row is written, a second scan finds nothing', () => {
    const debits = [debit({ module: 'M18', refId: M18_REF }), debit({ module: 'M18', refId: M18_REF_2 })];
    const first = findOrphanReservations(debits, [], window);
    expect(first).toHaveLength(2);
    const markers = first.map((o) => ({ tenantId: o.tenantId, refId: o.refId, reason: 'refund:M18' }));
    expect(findOrphanReservations(debits, markers, window)).toEqual([]);
  });

  it('collapses duplicate debit rows of the same reservation into one orphan', () => {
    const orphans = findOrphanReservations([debit({ module: 'M18', refId: M18_REF }), debit({ module: 'M18', refId: M18_REF })], [], window);
    expect(orphans).toHaveLength(1);
  });

  it('rejects an invalid window instead of matching nothing', () => {
    expect(() => findOrphanReservations([], [], { since: new Date('x'), before })).toThrow(/since/);
  });
});

describe('refundOrphanReservation (refund gate)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockDb.withTenant.mockImplementation((_t: string, cb: (tx: typeof mockTx) => unknown) => cb(mockTx));
  });

  const orphan = { tenantId: 't1', module: 'M18', refId: M18_REF, createdAt: old };

  it('refunds under the tenant lock when no marker exists', async () => {
    mockTx.creditLedger.findFirst.mockResolvedValue(null);
    await expect(refundOrphanReservation(orphan)).resolves.toBe('refunded');
    expect(mockLlm.lockTenantCredits).toHaveBeenCalledWith(mockTx, 't1');
    expect(mockLlm.releaseAiReservation).toHaveBeenCalledWith(mockTx, { tenantId: 't1', module: 'M18', refId: M18_REF });
  });

  it('does not refund a reservation settled after the scan (settle written meanwhile)', async () => {
    mockTx.creditLedger.findFirst.mockResolvedValueOnce({ id: 'settle-row' });
    await expect(refundOrphanReservation(orphan)).resolves.toBe('settled_meanwhile');
    expect(mockLlm.releaseAiReservation).not.toHaveBeenCalled();
  });

  it('writes nothing when a refund row already exists', async () => {
    mockTx.creditLedger.findFirst.mockResolvedValueOnce(null).mockResolvedValueOnce({ id: 'refund-row' });
    await expect(refundOrphanReservation(orphan)).resolves.toBe('already_closed');
    expect(mockLlm.releaseAiReservation).not.toHaveBeenCalled();
  });
});

describe('generic generateCompletion reservations (NG-501)', () => {
  const win = { since, before };
  const M2_REF = 'M2:Drafting section: impact:6f1c2a3e-1111-4222-8333-444455556666';
  const M10_REF = 'M10:document_generation_brief:7a2d3b4f-1111-4222-8333-444455557777';
  const PROPOSAL_UUID_REF = '9b8c7d6e-1111-4222-8333-444455558888';

  it('finds an open M2 reservation whose purpose contains spaces and a colon (crashed call)', () => {
    const orphans = findOrphanReservations([debit({ module: 'M2', refId: M2_REF })], [], win);
    expect(orphans.map((o) => o.refId)).toEqual([M2_REF]);
  });

  it('does not report a delivered M2 reservation (settle:M2 marker keeps its charge)', () => {
    const orphans = findOrphanReservations(
      [debit({ module: 'M2', refId: M2_REF })],
      [{ tenantId: 't1', refId: M2_REF, reason: 'settle:M2' }],
      win,
    );
    expect(orphans).toEqual([]);
  });

  it('does not report a refunded M6 reservation (refund:M6 row)', () => {
    const ref = 'M6:evaluation:7a2d3b4f-1111-4222-8333-444455557777';
    const orphans = findOrphanReservations(
      [debit({ module: 'M6', refId: ref })],
      [{ tenantId: 't1', refId: ref, reason: 'refund:M6' }],
      win,
    );
    expect(orphans).toEqual([]);
  });

  it('covers every module listed in the generic set (M2, M6, M7, M9, M10)', () => {
    const refs = ['M2', 'M6', 'M7', 'M9', 'M10'].map((m) => ({ module: m, refId: `${m}:purpose x:6f1c2a3e-1111-4222-8333-444455556666` }));
    const orphans = findOrphanReservations(refs.map((r) => debit(r)), [], win);
    expect(orphans.map((o) => o.module).sort()).toEqual(['M10', 'M2', 'M6', 'M7', 'M9']);
  });

  it('skips an unreserved M10 debit whose refId is a bare proposal id (no module prefix)', () => {
    const orphans = findOrphanReservations([debit({ module: 'M10', refId: PROPOSAL_UUID_REF })], [], win);
    expect(orphans).toEqual([]);
  });

  it('skips a generic refId booked under another module (M10 ref under usage:M2)', () => {
    const orphans = findOrphanReservations([debit({ module: 'M2', refId: M10_REF })], [], win);
    expect(orphans).toEqual([]);
  });

  it('a module outside the generic set is refused by the guard, not silently skipped (NG-501 Ö-3)', () => {
    expect(RESERVATION_REF_PATTERNS['K1']).toBeUndefined();
    expect(() => assertReconcilable({ modules: ['K1'], before })).toThrow(/unknown module/);
  });
});

describe('settle-marker floor per module (NG-501 B-1)', () => {
  // The dev commit that introduced the marker: eight days before it was live.
  const MARKER = new Date('2026-12-08T10:07:31Z');
  const after = new Date('2026-12-08T12:00:00Z');

  it('refuses M2 with since = the M17/M18 marker while the generic floor is unset (fail-closed)', () => {
    expect(() => assertSinceAllowed({ modules: ['M2'], since: MARKER }, null)).toThrow(/GENERIC_SETTLE_FLOOR is unset/);
  });

  it('the production floors are after the live deploy that brought the marker (NG-532)', () => {
    // efe80899: the worker, the last process of that deploy, started at this instant.
    const lastProcessStarted = new Date('2026-12-16T21:09:56.955Z');
    expect(GENERIC_SETTLE_FLOOR!.getTime()).toBeGreaterThan(lastProcessStarted.getTime());
    expect(SETTLE_MARKER_FLOOR.getTime()).toBeGreaterThan(lastProcessStarted.getTime());
  });

  it.each(['M2', 'M6', 'M7', 'M9', 'M10'])('%s: a since 1 ms before the production floor is refused, the floor itself accepted (NG-532)', (name) => {
    const justBefore = new Date(GENERIC_SETTLE_FLOOR!.getTime() - 1);
    expect(() => assertSinceAllowed({ modules: [name], since: justBefore }, GENERIC_SETTLE_FLOOR)).toThrow(/before the settle marker of/);
    expect(() => assertSinceAllowed({ modules: [name], since: GENERIC_SETTLE_FLOOR! }, GENERIC_SETTLE_FLOOR)).not.toThrow();
  });

  it('an injected generic floor is enforced: M2 before it is refused, at or after it accepted', () => {
    const injected = new Date('2026-12-09T07:44:14Z');
    expect(() => assertSinceAllowed({ modules: ['M2'], since: MARKER }, injected)).toThrow(/before the settle marker of M2/);
    expect(() => assertSinceAllowed({ modules: ['M2'], since: injected }, injected)).not.toThrow();
  });

  it('an undefined generic floor is fail-closed, not the constant (NG-510 Ö-3)', () => {
    expect(() => assertSinceAllowed({ modules: ['M2'], since: MARKER }, undefined as unknown as null)).toThrow(/GENERIC_SETTLE_FLOOR is unset/);
  });

  it.each(['M17', 'M18'])('%s: the dev commit time is refused, the marker was not live yet', (name) => {
    expect(() => assertSinceAllowed({ modules: [name], since: MARKER }, GENERIC_SETTLE_FLOOR)).toThrow(/before the settle marker of/);
  });

  it.each(['M17', 'M18'])('%s: 1 ms before the floor is refused, the floor itself accepted, with or without a generic floor', (name) => {
    const justBefore = new Date(SETTLE_MARKER_FLOOR.getTime() - 1);
    for (const generic of [GENERIC_SETTLE_FLOOR, null]) {
      expect(() => assertSinceAllowed({ modules: [name], since: justBefore }, generic)).toThrow(/before the settle marker of/);
      expect(() => assertSinceAllowed({ modules: [name], since: SETTLE_MARKER_FLOOR }, generic)).not.toThrow();
    }
  });

  it('a mixed list is refused as soon as one generic module has no floor, or a later one', () => {
    const later = new Date(SETTLE_MARKER_FLOOR.getTime() + 60_000);
    expect(() => assertSinceAllowed({ modules: ['M18', 'M10'], since: SETTLE_MARKER_FLOOR }, null)).toThrow(/M10/);
    expect(() => assertSinceAllowed({ modules: ['M18', 'M10'], since: SETTLE_MARKER_FLOOR }, later)).toThrow(/M10/);
  });

  it('with a generic floor set (after the NG-501 merge), M2 is refused before it and accepted after it', () => {
    const generic = new Date('2026-12-10T08:00:00Z');
    expect(() => assertSinceAllowed({ modules: ['M2'], since: MARKER }, generic)).toThrow(/before the settle marker of M2/);
    expect(() => assertSinceAllowed({ modules: ['M2'], since: new Date('2026-12-11T00:00:00Z') }, generic)).not.toThrow();
  });

  it('the generic floor does not leak to the M17/M18 floor', () => {
    expect(settleFloor('M18', new Date('2026-12-20T00:00:00Z'))).toEqual(SETTLE_MARKER_FLOOR);
  });

  it('an unknown module has no floor and is refused', () => {
    expect(() => assertSinceAllowed({ modules: ['K1'], since: after }, GENERIC_SETTLE_FLOOR)).toThrow(/unknown module K1/);
  });
});

describe('the reconcile run refuses an unfloored generic since before any scan (NG-510 Ö-2)', () => {
  const MARKER = new Date('2026-12-08T10:07:31Z');
  const reconcileBefore = new Date('2026-12-08T09:30:00Z');

  it('M2 with a since before the injected generic floor is refused by reconcileAiReservations, before the tenant scan', async () => {
    mockDb.prisma.tenant.findMany.mockClear();
    await expect(
      reconcileAiReservations({
        modules: ['M2'],
        since: MARKER,
        before: reconcileBefore,
        apply: false,
        genericSettleFloor: new Date('2026-12-09T07:44:14Z'),
      }),
    ).rejects.toThrow(/before the settle marker of M2/);
    expect(mockDb.prisma.tenant.findMany).not.toHaveBeenCalled();
  });

  it('M2 with genericSettleFloor undefined is refused as unset, not floored at the constant, with no scan (NG-510 Ö-3)', async () => {
    mockDb.prisma.tenant.findMany.mockClear();
    await expect(
      reconcileAiReservations({
        modules: ['M2'],
        since: MARKER,
        before: reconcileBefore,
        apply: false,
        genericSettleFloor: undefined,
      }),
    ).rejects.toThrow(/GENERIC_SETTLE_FLOOR is unset/);
    expect(mockDb.prisma.tenant.findMany).not.toHaveBeenCalled();
  });

  it('M2 with the generic floor unset (fail-closed) is refused the same way, with no scan', async () => {
    mockDb.prisma.tenant.findMany.mockClear();
    await expect(
      reconcileAiReservations({ modules: ['M2'], since: MARKER, before: reconcileBefore, apply: false, genericSettleFloor: null }),
    ).rejects.toThrow(/GENERIC_SETTLE_FLOOR is unset/);
    expect(mockDb.prisma.tenant.findMany).not.toHaveBeenCalled();
  });
});

describe('MIN_IN_FLIGHT_MINUTES is derived from the call limit (NG-510)', () => {
  it('covers the total call limit, the retry overshoot and the settle tail, rounded up to whole minutes', () => {
    expect(MIN_IN_FLIGHT_MINUTES).toBe(Math.ceil((LLM_CALL_TOTAL_MS + LLM_RETRY_OVERSHOOT_MS + RECONCILE_TAIL_MS) / 60_000));
    expect(MIN_IN_FLIGHT_MINUTES * 60_000).toBeGreaterThanOrEqual(LLM_CALL_TOTAL_MS + LLM_RETRY_OVERSHOOT_MS + RECONCILE_TAIL_MS);
  });

  it('is longer than the M17 run it must cover (MAX_RUN 5 min + 1 min stale claim)', () => {
    expect(MIN_IN_FLIGHT_MINUTES * 60_000).toBeGreaterThan((5 + 1) * 60_000);
  });
});

describe('the settle and refund lock wait is bounded inside the reconcile tail (NG-510 Ö-1)', () => {
  it('the lock-wait limit is below the tail the reconciler leaves for the writes', () => {
    expect(SETTLE_LOCK_WAIT_MS).toBeLessThan(RECONCILE_TAIL_MS);
  });

  it('a refund whose tenant-lock wait times out writes no refund (D-B1)', async () => {
    // lockTenantCredits bounds the wait itself (lock_timeout); when it gives up, the refund must not run.
    mockLlm.lockTenantCredits.mockRejectedValue(new Error('canceling statement due to lock timeout'));
    mockDb.withTenant.mockImplementation(async (_t: string, cb: (tx: unknown) => Promise<unknown>) => cb(mockTx));
    mockTx.creditLedger.findFirst.mockResolvedValue(null);
    mockLlm.releaseAiReservation.mockClear();

    await expect(
      refundOrphanReservation({ tenantId: 't1', module: 'M18', refId: M18_REF, createdAt: old }),
    ).rejects.toThrow(/lock timeout/);
    expect(mockLlm.releaseAiReservation).not.toHaveBeenCalled();
  });
});
