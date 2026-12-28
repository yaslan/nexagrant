import { beforeEach, describe, expect, it, vi } from 'vitest';

// NG-648 D-2: the open-calls loader reads topics and their calls. These tests pin both reads to one
// REPEATABLE READ transaction, so a call deleted in between can never leave a topic without its call.
const { findMany, transaction } = vi.hoisted(() => ({
  findMany: vi.fn(),
  transaction: vi.fn(),
}));

vi.mock('@/lib/db', () => ({
  prisma: { $transaction: transaction },
  withTenant: vi.fn(),
}));

import { loadOpenCalls } from './call-fit-data';

const NOW = new Date('2026-12-28T00:00:00Z');

beforeEach(() => {
  findMany.mockReset();
  transaction.mockReset();
  transaction.mockImplementation(async (fn: (tx: unknown) => Promise<unknown>) => fn({ topic: { findMany } }));
});

describe('loadOpenCalls (NG-648 D-2)', () => {
  it('reads the topics inside one REPEATABLE READ transaction', async () => {
    findMany.mockResolvedValue([]);

    await loadOpenCalls(NOW);

    expect(transaction).toHaveBeenCalledTimes(1);
    expect(transaction.mock.calls[0]?.[1]).toMatchObject({ isolationLevel: 'RepeatableRead' });
    expect(findMany).toHaveBeenCalledTimes(1);
  });

  it('maps the call title and applicant types of each topic', async () => {
    findMany.mockResolvedValue([
      {
        identifier: 'T-1',
        title: 'Tourism pathway',
        keywords: ['turizm'],
        description: null,
        eligibility: {},
        trl: null,
        deadlines: [{ at: '2027-01-15T14:00:00Z', tz: 'Europe/Brussels' }],
        call: { title: 'Call A', eligibleApplicantTypes: ['SME'] },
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
});
