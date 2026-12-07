import { describe, expect, it } from 'vitest';

import { COMPARISONS_PER_SLICE, findCandidatePairs, type CandidatePairsStats } from '@/modules/m18/server/duplicate-pairs';

/**
 * NG-197. The `/duplicates` page runs the duplicate review in the request process. With the
 * NG-135 e2e data (1.000 imported rows that share their first word and differ only in a number,
 * plus the two merge rows) every row lands in one block and nearly every pair is "possibly the
 * same", so the review was one synchronous stretch of ~0.8 s on a laptop and several seconds on
 * a CI runner. While it ran, no other callback of the process ran — among them the timeout of
 * the layout's `withTenant` (Prisma `maxWait`, 2 s), which then fired before the BEGIN answer was
 * read: P2028 "Unable to start a transaction in the given time" and the page fell to the error
 * boundary (CI runs 43617581936, 43620910006, 43620964548).
 *
 * The review has to hand the event loop back while it works. The bound is pinned by COUNTS, not
 * by a wall clock (NG-412a: a ms budget failed under CPU load): the loop is handed back once per
 * COMPARISONS_PER_SLICE pair judgements, so for the e2e data the number of hand-backs is exact.
 * Removing the hand-back makes the yield count 0 and the test red.
 */

const RUN = 'ng197run';
const BULK = Array.from({ length: 1000 }, (_, i) => ({
  id: `bulk${String(i).padStart(5, '0')}`,
  name: `M18 E2E Toplu ${RUN} ${i + 1}`,
  provinceCode: '06',
  dedupeKey: `name:m18 e2e toplu ${RUN} ${i + 1}|06`,
}));
const MERGE = [
  { id: 'merge-a', name: `M18 E2E Birleşme ${RUN}`, provinceCode: null, dedupeKey: `name:m18 e2e birlesme ${RUN}|-` },
  { id: 'merge-b', name: `M18 E2E Birleşme ${RUN}`, provinceCode: '06', dedupeKey: `name:m18 e2e birlesme ${RUN}|06` },
];

describe('M18 duplicate review keeps the event loop free (NG-197)', () => {
  it('hands the loop back once per slice of comparisons on the 1.002-row e2e data', async () => {
    const stats: CandidatePairsStats = { comparisons: 0, yields: 0 };
    const pairs = await findCandidatePairs([...BULK, ...MERGE], 100, stats);

    // All 1.002 rows share the first word, so one block: every unordered pair is judged once.
    const rows = BULK.length + MERGE.length;
    expect(stats.comparisons).toBe((rows * (rows - 1)) / 2);
    // The loop is handed back exactly once per full slice — never held through a whole slice.
    expect(stats.yields).toBe(Math.floor(stats.comparisons / COMPARISONS_PER_SLICE));
    expect(stats.yields).toBeGreaterThan(0);
    // Same answer as before: the merge pair is found, the list is capped at 100.
    expect(pairs).toHaveLength(100);
    expect(pairs.some((p) => p.aId === 'merge-a' && p.bId === 'merge-b')).toBe(true);
  });
});
