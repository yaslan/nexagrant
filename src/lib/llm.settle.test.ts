import { describe, it, expect, vi, beforeEach } from 'vitest';

/**
 * NG-498 (Ö-5, B-2) — `settleAiReservation`, the delivered-result marker. A debit with no marker is what
 * the reconciler refunds, so the marker must be written exactly once for a delivered result, and must not
 * be written for a reservation that was already refunded (that result is free: an alert is raised instead).
 */

const mockAlert = vi.hoisted(() => ({ recordAlert: vi.fn() }));
vi.mock('@/lib/observability/system-alert', () => ({ recordAlert: mockAlert.recordAlert }));
vi.mock('@/lib/db', () => ({ withTenant: vi.fn() }));
vi.mock('@/lib/env', () => ({ env: { ANTHROPIC_API_KEY: undefined, OPENAI_API_KEY: undefined } }));

import { settleAiReservation } from './llm';

type Row = { tenantId: string; refId: string; reason: string; delta: number };

const TENANT = 'tenant_1';
const REF = 'M18:eligibility:6f1c2a3e-1111-4222-8333-444455556666';

/** A tx double over an in-memory ledger: `findFirst` honours the where-clause fields settle uses. */
function makeTx(rows: Row[]) {
  const matches = (r: Row, where: Record<string, unknown>): boolean => {
    if ('tenantId' in where && r.tenantId !== where.tenantId) return false;
    if ('refId' in where && r.refId !== where.refId) return false;
    if ('reason' in where && r.reason !== where.reason) return false;
    const delta = where.delta as { lt?: number } | undefined;
    if (delta?.lt !== undefined && !(r.delta < delta.lt)) return false;
    return true;
  };
  return {
    rows,
    creditLedger: {
      findFirst: vi.fn(async ({ where }: { where: Record<string, unknown> }) =>
        rows.some((r) => matches(r, where)) ? { id: 'row' } : null,
      ),
      create: vi.fn(async ({ data }: { data: Row }) => {
        rows.push({ tenantId: data.tenantId, refId: data.refId, reason: data.reason, delta: data.delta });
        return { id: 'row' };
      }),
    },
  };
}

const debit: Row = { tenantId: TENANT, refId: REF, reason: 'usage:M18', delta: -2 };
const refund: Row = { tenantId: TENANT, refId: REF, reason: 'refund:M18', delta: 2 };
const params = { tenantId: TENANT, module: 'M18', refId: REF };

describe('settleAiReservation (NG-498)', () => {
  beforeEach(() => {
    mockAlert.recordAlert.mockReset();
    mockAlert.recordAlert.mockResolvedValue(undefined);
  });

  it('no debit for the reservation: no-op, no marker, no alert', async () => {
    const tx = makeTx([]);
    await settleAiReservation(tx as never, params);
    expect(tx.creditLedger.create).not.toHaveBeenCalled();
    expect(mockAlert.recordAlert).not.toHaveBeenCalled();
  });

  it('a debit and no refund: writes one zero-delta settle:M18 row for the same refId', async () => {
    const tx = makeTx([{ ...debit }]);
    await settleAiReservation(tx as never, params);
    expect(tx.creditLedger.create).toHaveBeenCalledTimes(1);
    expect(tx.rows.at(-1)).toEqual({ tenantId: TENANT, refId: REF, reason: 'settle:M18', delta: 0 });
    expect(mockAlert.recordAlert).not.toHaveBeenCalled();
  });

  it('idempotent: a second settle of the same reservation writes nothing more', async () => {
    const tx = makeTx([{ ...debit }]);
    await settleAiReservation(tx as never, params);
    await settleAiReservation(tx as never, params);
    expect(tx.creditLedger.create).toHaveBeenCalledTimes(1);
    expect(tx.rows.filter((r) => r.reason === 'settle:M18')).toHaveLength(1);
  });

  it('refund already written: no settle row (it would be a second, contradicting marker) and an llm-settle alert', async () => {
    const tx = makeTx([{ ...debit }, { ...refund }]);
    await settleAiReservation(tx as never, params);
    expect(tx.creditLedger.create).not.toHaveBeenCalled();
    expect(mockAlert.recordAlert).toHaveBeenCalledTimes(1);
    expect(mockAlert.recordAlert).toHaveBeenCalledWith(
      expect.objectContaining({ level: 'error', source: 'llm-settle', dedupeKey: `llm-settle-after-refund:${REF}` }),
    );
  });

  it('the alert failing does not turn the delivered result into an error', async () => {
    mockAlert.recordAlert.mockRejectedValue(new Error('alert table unavailable'));
    const tx = makeTx([{ ...debit }, { ...refund }]);
    await expect(settleAiReservation(tx as never, params)).resolves.toBeUndefined();
    expect(tx.creditLedger.create).not.toHaveBeenCalled();
  });

  it('a debit of another tenant with the same refId is not this reservation', async () => {
    const tx = makeTx([{ ...debit, tenantId: 'tenant_2' }]);
    await settleAiReservation(tx as never, params);
    expect(tx.creditLedger.create).not.toHaveBeenCalled();
  });
});
