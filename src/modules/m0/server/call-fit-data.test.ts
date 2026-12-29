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

  it('binds the identifier as a parameter, not as text', async () => {
    queryRaw.mockResolvedValue([]);

    await loadOpenCalls(NOW, "T-1' OR '1'='1");

    const sql = queryRaw.mock.calls[0]?.[0] as { sql: string; values: unknown[] };
    expect(sql.sql).not.toContain("T-1' OR");
    expect(sql.values).toEqual(["T-1' OR '1'='1"]);
  });

  it('leaves the identifier out of the statement when none is given', async () => {
    queryRaw.mockResolvedValue([]);

    await loadOpenCalls(NOW);

    const sql = queryRaw.mock.calls[0]?.[0] as { sql: string; values: unknown[] };
    expect(sql.sql).not.toMatch(/t\.identifier = \$/);
    expect(sql.values).toEqual([]);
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
        nextDeadlineAt: null,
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

  it('NG-664 B-3: a read shared by two clocks gives each caller the calls open at its own now', async () => {
    const earlier = new Date('2026-12-27T00:00:00Z');
    const later = new Date('2026-12-29T00:00:00Z');
    const row = (identifier: string, nextDeadlineAt: Date | null) => ({
      identifier, title: identifier, keywords: [], description: null, eligibility: {}, trl: null,
      deadlines: [], callTitle: 'Call', eligibleApplicantTypes: [], nextDeadlineAt,
    });
    // In the order the statement returns them (ORDER BY identifier).
    queryRaw.mockResolvedValue([
      row('ENDS-28', new Date('2026-12-28T00:00:00Z')),
      row('NO-DEADLINE', null),
      row('OPEN-LATE', new Date('2027-06-01T00:00:00Z')),
    ]);

    const [atEarlier, atLater] = await Promise.all([loadOpenCalls(earlier), loadOpenCalls(later)]);

    expect(queryRaw).toHaveBeenCalledTimes(1);
    expect(atEarlier.map((c) => c.identifier)).toEqual(['ENDS-28', 'NO-DEADLINE', 'OPEN-LATE']);
    expect(atLater.map((c) => c.identifier)).toEqual(['NO-DEADLINE', 'OPEN-LATE']);
  });

  it('NG-664 B-4: an empty identifier is not the whole list and does not share its read', async () => {
    queryRaw.mockResolvedValue([]);

    await Promise.all([loadOpenCalls(NOW, ''), loadOpenCalls(NOW)]);

    expect(queryRaw).toHaveBeenCalledTimes(2);
  });

  it('NG-664 B-5: callers get their own arrays, never the shared row arrays', async () => {
    const keywords = ['turizm'];
    queryRaw.mockResolvedValue([
      {
        identifier: 'T-1', title: 'T', keywords, description: null, eligibility: {}, trl: null,
        deadlines: [], callTitle: 'Call', eligibleApplicantTypes: ['SME'], nextDeadlineAt: null,
      },
    ]);

    const [a] = await loadOpenCalls(NOW);
    const [b] = await loadOpenCalls(NOW);
    (a?.keywords as string[]).push('mutated');

    expect(b?.keywords).toEqual(['turizm']);
    expect(keywords).toEqual(['turizm']);
  });

  it('NG-664: a record with a NULL keyword or applicant column does not drop the other calls', async () => {
    queryRaw.mockResolvedValue([
      {
        identifier: 'BAD', title: 'Bad', keywords: null, description: null, eligibility: {}, trl: null,
        deadlines: [], callTitle: 'Call', eligibleApplicantTypes: null, nextDeadlineAt: null,
      },
      {
        identifier: 'GOOD', title: 'Good', keywords: ['turizm'], description: null, eligibility: {}, trl: null,
        deadlines: [], callTitle: 'Call', eligibleApplicantTypes: ['SME'], nextDeadlineAt: null,
      },
    ]);

    const calls = await loadOpenCalls(NOW);

    expect(calls.map((c) => c.identifier)).toEqual(['BAD', 'GOOD']);
    expect(calls[0]?.keywords).toEqual([]);
    expect(calls[0]?.eligibleApplicantTypes).toEqual([]);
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
