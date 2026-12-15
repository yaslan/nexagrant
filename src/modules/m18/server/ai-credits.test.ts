import { describe, it, expect, vi, beforeEach } from 'vitest';

/**
 * NG-498 — the M18 reservation writes a settle marker when the result is kept, and a refund when it is
 * not. A kept result must never be left unmarked: the reconciler would refund a delivered report.
 */

const mockAlert = vi.hoisted(() => ({ recordAlert: vi.fn() }));
vi.mock('@/lib/observability/system-alert', () => ({ recordAlert: mockAlert.recordAlert }));
vi.mock('@/lib/db', () => ({ withTenant: vi.fn() }));
vi.mock('@/lib/llm', () => ({
  creditBalanceIn: vi.fn(),
  lockTenantCredits: vi.fn(),
  releaseAiReservation: vi.fn(),
  reserveAiAction: vi.fn(),
  settleAiReservation: vi.fn(),
  resolveCredits: () => ({ credits: 2, published: true }),
}));

import { withM18Reservation } from './ai-credits';

const reservation = { refId: 'M18:eligibility:6f1c2a3e-1111-4222-8333-444455556666', credits: 2 };

describe('withM18Reservation settle and refund (NG-498)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('kept result: writes the settle marker and does not refund', async () => {
    const release = vi.fn().mockResolvedValue(undefined);
    const settle = vi.fn().mockResolvedValue(undefined);
    const value = await withM18Reservation(
      't1',
      'eligibility',
      async () => ({ keep: true, value: 'report-1' }),
      { reserve: async () => reservation, release, settle },
    );
    expect(value).toBe('report-1');
    expect(settle).toHaveBeenCalledTimes(1);
    expect(settle).toHaveBeenCalledWith('t1', reservation.refId);
    expect(release).not.toHaveBeenCalled();
  });

  it('not kept: refunds and does not write the settle marker', async () => {
    const release = vi.fn().mockResolvedValue(undefined);
    const settle = vi.fn();
    await withM18Reservation('t1', 'eligibility', async () => ({ keep: false, value: null }), {
      reserve: async () => reservation,
      release,
      settle,
    });
    expect(release).toHaveBeenCalledWith('t1', reservation.refId);
    expect(settle).not.toHaveBeenCalled();
  });

  it('a throw from deliver: refunds, rethrows, does not settle', async () => {
    const release = vi.fn().mockResolvedValue(undefined);
    const settle = vi.fn();
    await expect(
      withM18Reservation('t1', 'eligibility', async () => {
        throw new Error('provider down');
      }, { reserve: async () => reservation, release, settle }),
    ).rejects.toThrow('provider down');
    expect(release).toHaveBeenCalledTimes(1);
    expect(settle).not.toHaveBeenCalled();
  });

  it('settle keeps failing: the result is still returned and an llm-settle alert is written', async () => {
    const settle = vi.fn().mockRejectedValue(new Error('db unavailable'));
    const value = await withM18Reservation(
      't1',
      'eligibility',
      async () => ({ keep: true, value: 'report-2' }),
      { reserve: async () => reservation, release: vi.fn(), settle },
    );
    expect(value).toBe('report-2');
    expect(settle).toHaveBeenCalledTimes(3);
    expect(mockAlert.recordAlert).toHaveBeenCalledWith(
      expect.objectContaining({ level: 'error', source: 'llm-settle', dedupeKey: `llm-settle:${reservation.refId}` }),
    );
  });
});
