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

import { findOrphanReservations, refundOrphanReservation, type ReservationDebit } from './ai-reservation-reconcile';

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
