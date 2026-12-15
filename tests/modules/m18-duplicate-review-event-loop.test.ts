import { describe, expect, it, vi } from 'vitest';

import { COMPARISONS_PER_SLICE, findCandidatePairs } from '@/modules/m18/server/duplicate-pairs';

/**
 * NG-197. The `/duplicates` page runs the duplicate review in the request process. With the
 * NG-135 e2e data (1.000 imported rows that share their first word and differ only in a number,
 * plus the two merge rows) every row lands in one block and nearly every pair is "possibly the
 * same", so the review was one synchronous stretch of ~0.8 s on a laptop and several seconds on
 * a CI runner. While it ran, no other callback of the process ran — among them the timeout of
 * the layout's `withTenant` (Prisma `maxWait`, 2 s), which then fired before the BEGIN answer was
 * read: P2028 "Unable to start a transaction in the given time" (CI runs 43617581936, 43620910006,
 * 43620964548).
 *
 * NG-412a (review B1/B2): the first version counted its own counter and never checked the real
 * hand-back, and a wall-clock budget failed under CPU load. Now:
 *   1. The yield is wrapped at its module boundary, and a hand-back is recorded only after it has
 *      resolved. Removing the `await` (or the call) leaves the records missing and the count red.
 *      A microtask stand-in for `setImmediate` still records every hand-back, so point 1b counts the
 *      macrotask turns separately (NG-412a B3).
 *   1b. Each hand-back has its own `setImmediate` probe, scheduled before it. The probe must have
 *      fired by the time that hand-back resolves (`firedAtMark`), so every hand-back is a real
 *      macrotask turn. A total count alone (`ticks`) is not enough: a sparse yield (a real turn on
 *      every 10th call, microtasks in between) lets the probes queue up and fire together on the
 *      real turns, and the total still matches (NG-412a B4).
 *   1c. What points 2–3 measure: the spread between slices (the ratio of the slowest slice to the
 *      median). They show that no slice is much longer than the others. They do NOT measure how
 *      long the event loop was blocked, because a hand-back that never turned the loop also shortens
 *      the slice around it. Blocking time is covered only by point 1b.
 *   2. The exact count (`floor(comparisons / COMPARISONS_PER_SLICE)`) pins the bound by counts.
 *   3. The slowest slice between two hand-backs is compared with the median slice, not with a
 *      millisecond budget. A synchronous block inside the work stretches one slice many times over
 *      the rest, and that ratio survives CPU load, which stretches every slice alike.
 */

const probe = vi.hoisted(() => ({
  marks: [] as number[],
  ticks: 0,
  firedAtMark: [] as boolean[],
}));
vi.mock('@/modules/m18/server/yield-to-event-loop', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/modules/m18/server/yield-to-event-loop')>();
  return {
    // Recorded only once the hand-back has resolved: a call whose `await` was dropped returns
    // before the event loop turns, so its mark lands after the count is read and the test is red.
    yieldToEventLoop: async () => {
      // A macrotask probe, scheduled before the hand-back. It fires only if the event loop really
      // turned (NG-412a B3): a microtask stand-in resolves the hand-back without it, leaving `ticks`
      // short of the count.
      const token = { fired: false };
      setImmediate(() => {
        token.fired = true;
        probe.ticks += 1;
      });
      await actual.yieldToEventLoop();
      probe.marks.push(performance.now());
      // Queued before the hand-back's own setImmediate, so FIFO fires it first on a real turn.
      probe.firedAtMark.push(token.fired);
    },
  };
});

/**
 * A slice may take at most this many times the median slice (see point 3 above). Measured without
 * a mutation the worst slice reached ~25x the median (GC/JIT spikes, 40 ms against 1.6 ms), so 20
 * was too tight; 100 keeps clear of those while a one-off 400 ms block still exceeds it.
 */
const SLICE_RATIO = 100;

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
  it('hands the loop back once per slice, and no slice holds it far longer than the others', async () => {
    probe.marks.length = 0;
    probe.ticks = 0;
    const start = performance.now();
    const pairs = await findCandidatePairs([...BULK, ...MERGE], 100);
    const end = performance.now();

    // All 1.002 rows share the first word, so one block: every unordered pair is judged once.
    const rows = BULK.length + MERGE.length;
    const comparisons = (rows * (rows - 1)) / 2;
    const yields = probe.marks.length;
    expect(yields).toBe(Math.floor(comparisons / COMPARISONS_PER_SLICE));
    expect(yields).toBeGreaterThan(0);
    // Each hand-back must have let a real macrotask turn (NG-412a B3).
    expect(probe.ticks).toBe(yields);
    expect(probe.firedAtMark.every(Boolean), 'a hand-back resolved before its own macrotask turn').toBe(true);

    // Work between consecutive hand-backs: start→first, …, last→end.
    const edges = [start, ...probe.marks, end];
    const slices = edges.slice(1).map((t, i) => t - edges[i]!);
    const sorted = [...slices].sort((a, b) => a - b);
    const median = sorted[Math.floor(sorted.length / 2)]!;
    const worst = sorted[sorted.length - 1]!;
    expect(worst, `worst slice ${worst.toFixed(1)} ms, median ${median.toFixed(1)} ms`).toBeLessThan(
      SLICE_RATIO * Math.max(median, 1),
    );

    // Same answer as before: the merge pair is found, the list is capped at 100.
    expect(pairs).toHaveLength(100);
    expect(pairs.some((p) => p.aId === 'merge-a' && p.bId === 'merge-b')).toBe(true);
  });
});
