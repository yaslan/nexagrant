import { beforeEach, afterEach, describe, expect, it, vi } from 'vitest';
import { notPastDeadlineWhere } from '@/lib/call-display';

/**
 * NG-660 — the sitemap lists only open calls whose deadline has not passed.
 *
 * NG-653 fixed the public list and the API with one rule (src/lib/call-display.ts).
 * The sitemap still asked for `status: 'OPEN'` alone, so a topic whose deadline had
 * passed but whose stored status lagged stayed in the sitemap. The expected `where`
 * is built from the shared rule, so the sitemap cannot drift to a private copy.
 */

const { findMany } = vi.hoisted(() => ({ findMany: vi.fn() }));

vi.mock('@/lib/db', () => ({ prisma: { topic: { findMany } } }));
vi.mock('@/lib/blog', () => ({ getBlogPosts: async () => [] }));
vi.mock('@/lib/app-url', () => ({ appUrl: () => 'https://example.test' }));

import sitemap from '@/app/sitemap';

const NOW = new Date('2026-12-30T12:00:00.000Z');

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(NOW);
  findMany.mockReset();
  findMany.mockResolvedValue([]);
});

afterEach(() => {
  vi.useRealTimers();
});

describe('sitemap: open calls', () => {
  it('asks the database for OPEN topics whose deadline has not passed (shared rule)', async () => {
    await sitemap();

    expect(findMany).toHaveBeenCalledTimes(1);
    const arg = findMany.mock.calls[0]?.[0] as { where: unknown };
    expect(arg.where).toEqual({ status: 'OPEN', ...notPastDeadlineWhere(NOW) });
  });

  it('puts an open topic with no deadline in the sitemap, and lists what the query returns', async () => {
    findMany.mockResolvedValue([{ identifier: 'HORIZON-OPEN-NODL', updatedAt: NOW }]);

    const entries = await sitemap();
    const urls = entries.map((e) => e.url);

    expect(urls).toContain('https://example.test/tr/calls/topic/HORIZON-OPEN-NODL');
    expect(urls).toContain('https://example.test/en/calls/topic/HORIZON-OPEN-NODL');
  });
});
