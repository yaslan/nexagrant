import { beforeEach, describe, expect, test, vi } from 'vitest';

/** NG-46 — the Topic.trl lookup behind the calls page: one read, fails soft. */

const mocks = vi.hoisted(() => ({
  findMany: vi.fn(),
  tenants: [] as string[],
}));

vi.mock('@/lib/db', () => ({
  withTenant: async <T,>(tenantId: string, cb: (tx: never) => Promise<T>) => {
    mocks.tenants.push(tenantId);
    return cb({ topic: { findMany: mocks.findMany } } as never);
  },
}));

import { lookupTopicTrl, withTopicTrl } from '@/lib/calls-topic-trl';

beforeEach(() => {
  mocks.findMany.mockReset();
  mocks.tenants.length = 0;
});

describe('lookupTopicTrl', () => {
  test('one tenant-scoped read of the page identifiers, duplicates and blanks dropped', async () => {
    mocks.findMany.mockResolvedValue([
      { identifier: 'A-01', trl: 4 },
      { identifier: 'B-01', trl: null },
    ]);
    const map = await lookupTopicTrl('t-1', ['A-01', 'B-01', 'A-01', '']);
    expect(mocks.tenants).toEqual(['t-1']);
    expect(mocks.findMany).toHaveBeenCalledWith({
      where: { identifier: { in: ['A-01', 'B-01'] } },
      select: { identifier: true, trl: true },
    });
    expect(map.get('A-01')).toBe(4);
    expect(map.get('B-01')).toBeNull();
  });

  test('no identifiers → no query', async () => {
    expect((await lookupTopicTrl('t-1', [])).size).toBe(0);
    expect(mocks.findMany).not.toHaveBeenCalled();
  });

  test('a failed read leaves every TRL unknown instead of failing the list', async () => {
    mocks.findMany.mockRejectedValue(new Error('column "trl" does not exist'));
    expect((await lookupTopicTrl('t-1', ['A-01'])).size).toBe(0);
  });

  test('K3-1: an already aborted signal → no query, every TRL unknown', async () => {
    const ac = new AbortController();
    ac.abort();
    expect((await lookupTopicTrl('t-1', ['A-01'], ac.signal)).size).toBe(0);
    expect(mocks.findMany).not.toHaveBeenCalled();
  });

  test('K3-1: a read still waiting when the budget fires answers "unknown" at once', async () => {
    mocks.findMany.mockReturnValue(new Promise(() => {})); // a transaction stuck on maxWait
    const ac = new AbortController();
    const pending = lookupTopicTrl('t-1', ['A-01'], ac.signal);
    ac.abort();
    expect((await pending).size).toBe(0);
  });

  test('K3-1: with a live signal the stored value still comes back', async () => {
    mocks.findMany.mockResolvedValue([{ identifier: 'A-01', trl: 5 }]);
    const map = await lookupTopicTrl('t-1', ['A-01'], new AbortController().signal);
    expect(map.get('A-01')).toBe(5);
  });
});

describe('withTopicTrl', () => {
  test('stored value or null; never a guessed number', () => {
    const out = withTopicTrl(
      [{ identifier: 'A-01' }, { identifier: 'B-01' }, { identifier: 'C-01' }],
      new Map([
        ['A-01', 7],
        ['B-01', null],
      ])
    );
    expect(out.map((t) => t.trl)).toEqual([7, null, null]);
  });
});
