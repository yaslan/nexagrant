import { beforeEach, describe, expect, it, vi } from 'vitest';

// NG-655: the open-calls loader is one SQL statement (topic joined to its call). These tests pin that it
// runs once, outside any transaction, and that the identifier and the clock are bound parameters.
const { queryRaw, transaction } = vi.hoisted(() => ({
  queryRaw: vi.fn(),
  transaction: vi.fn(),
}));

vi.mock('@/lib/db', () => ({
  prisma: { $queryRaw: queryRaw, $transaction: transaction },
  withTenant: vi.fn(),
}));

import { loadOpenCalls } from './call-fit-data';

const NOW = new Date('2026-12-28T00:00:00Z');

beforeEach(() => {
  queryRaw.mockReset();
  transaction.mockReset();
});

describe('loadOpenCalls (NG-655)', () => {
  it('reads topics and calls in one statement, without a transaction', async () => {
    queryRaw.mockResolvedValue([]);

    await loadOpenCalls(NOW);

    expect(queryRaw).toHaveBeenCalledTimes(1);
    expect(transaction).not.toHaveBeenCalled();
  });

  it('binds the clock and the identifier as parameters, not as text', async () => {
    queryRaw.mockResolvedValue([]);

    await loadOpenCalls(NOW, "T-1' OR '1'='1");

    const sql = queryRaw.mock.calls[0]?.[0] as { sql: string; values: unknown[] };
    expect(sql.sql).not.toContain("T-1' OR");
    expect(sql.values).toContain("T-1' OR '1'='1");
    expect(sql.values).toContain(NOW);
  });

  it('leaves the identifier out of the statement when none is given', async () => {
    queryRaw.mockResolvedValue([]);

    await loadOpenCalls(NOW);

    const sql = queryRaw.mock.calls[0]?.[0] as { sql: string; values: unknown[] };
    expect(sql.sql).not.toMatch(/t\.identifier = \$/);
    expect(sql.values).toEqual([NOW]);
  });

  it('maps the call title and applicant types of each topic', async () => {
    queryRaw.mockResolvedValue([
      {
        identifier: 'T-1',
        title: 'Tourism pathway',
        keywords: ['turizm'],
        description: null,
        eligibility: {},
        trl: null,
        deadlines: [{ at: '2027-01-15T14:00:00Z', tz: 'Europe/Brussels' }],
        callTitle: 'Call A',
        eligibleApplicantTypes: ['SME'],
      },
    ]);

    const [call] = await loadOpenCalls(NOW);

    expect(call).toMatchObject({
      identifier: 'T-1',
      callTitle: 'Call A',
      eligibleApplicantTypes: ['SME'],
      deadlineAts: ['2027-01-15T14:00:00Z'],
    });
  });

  it('shares one read between concurrent calls for the same list', async () => {
    queryRaw.mockResolvedValue([]);

    await Promise.all([loadOpenCalls(NOW), loadOpenCalls(NOW), loadOpenCalls(NOW)]);

    expect(queryRaw).toHaveBeenCalledTimes(1);
  });

  it('does not share reads for different identifiers', async () => {
    queryRaw.mockResolvedValue([]);

    await Promise.all([loadOpenCalls(NOW, 'T-1'), loadOpenCalls(NOW, 'T-2'), loadOpenCalls(NOW)]);

    expect(queryRaw).toHaveBeenCalledTimes(3);
  });

  it('caches nothing: a call after the read settled reads again', async () => {
    queryRaw.mockResolvedValue([]);

    await loadOpenCalls(NOW);
    await loadOpenCalls(NOW);

    expect(queryRaw).toHaveBeenCalledTimes(2);
  });

  it('a failed read is shared by the callers waiting on it, then forgotten', async () => {
    queryRaw.mockRejectedValueOnce(new Error('pool timeout')).mockResolvedValueOnce([]);

    const results = await Promise.allSettled([loadOpenCalls(NOW), loadOpenCalls(NOW)]);
    expect(results.map((r) => r.status)).toEqual(['rejected', 'rejected']);
    expect(queryRaw).toHaveBeenCalledTimes(1);

    await expect(loadOpenCalls(NOW)).resolves.toEqual([]);
    expect(queryRaw).toHaveBeenCalledTimes(2);
  });
});
