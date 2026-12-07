import { describe, expect, test } from 'vitest';
import { CONCEPT_SECTION_CONCURRENCY, mapWithConcurrency } from './bounded-concurrency';

const tick = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/** The slot a failed item gets for a string result; the helper never puts the thrown value in it. */
const failedAt = (item: number, index: number) => `failed-${item}@${index}`;
/** The slot a failed item gets for a numeric result. */
const failedNumber = (_item: number, index: number) => -1 - index;
const noReport = () => () => undefined;

describe('CONCEPT_SECTION_CONCURRENCY (NG-474)', () => {
  test('is 3, the limit the card asks for', () => {
    expect(CONCEPT_SECTION_CONCURRENCY).toBe(3);
  });
});

describe('mapWithConcurrency (NG-474)', () => {
  test('never has more than `limit` calls in flight', async () => {
    let inFlight = 0;
    let peak = 0;
    const items = Array.from({ length: 10 }, (_, i) => i);

    await mapWithConcurrency(
      items,
      3,
      async (n) => {
        inFlight += 1;
        peak = Math.max(peak, inFlight);
        await tick(5 + (n % 3) * 4);
        inFlight -= 1;
        return n;
      },
      noReport,
      failedNumber
    );

    expect(peak).toBe(3);
  });

  test('returns results in input order, not completion order', async () => {
    // The first item is the slowest, so it finishes last.
    const delays = [40, 5, 20, 1, 10];
    const out = await mapWithConcurrency(
      delays,
      3,
      async (ms) => {
        await tick(ms);
        return ms;
      },
      noReport,
      failedNumber
    );

    expect(out).toEqual([40, 5, 20, 1, 10]);
  });

  test('a limit larger than the list runs everything at once and still returns all', async () => {
    const out = await mapWithConcurrency([1, 2], 10, async (n) => n * 2, noReport, failedNumber);
    expect(out).toEqual([2, 4]);
  });

  test('an empty list resolves to an empty array without calling the worker', async () => {
    let calls = 0;
    const out = await mapWithConcurrency<number, number>(
      [],
      3,
      async (n) => {
        calls += 1;
        return n;
      },
      noReport,
      failedNumber
    );
    expect(out).toEqual([]);
    expect(calls).toBe(0);
  });

  test('a worker that throws on one item does not reject the map or lose the other results', async () => {
    // Item 2 throws after items 0 and 1 have already produced text (and, in the real
    // caller, already spent their credit). Those results must still come back.
    const out = await mapWithConcurrency(
      [0, 1, 2, 3],
      3,
      async (n) => {
        await tick(2);
        if (n === 2) throw new Error('boom');
        return `section-${n}`;
      },
      noReport,
      failedAt
    );

    expect(out).toEqual(['section-0', 'section-1', 'failed-2@2', 'section-3']);
  });

  test('the reporter gets the thrown value for its index; the slot comes from failed, not from it', async () => {
    const items = ['a', 'b', 'c'];
    const seen: Array<{ index: number; message: string }> = [];
    const out = await mapWithConcurrency(
      items,
      2,
      async (item) => {
        if (item === 'b') throw new Error('provider body with secrets');
        return item.toUpperCase();
      },
      (index) => (reason) => {
        seen.push({ index, message: reason instanceof Error ? reason.message : '' });
      },
      (item) => `CODE_ONLY-${item}`
    );

    expect(out).toEqual(['A', 'CODE_ONLY-b', 'C']);
    expect(seen).toEqual([{ index: 1, message: 'provider body with secrets' }]);
    expect(JSON.stringify(out)).not.toContain('provider body');
  });

  test('a limit that is not a positive integer is refused', async () => {
    await expect(mapWithConcurrency([1], 0, async (n) => n, noReport, failedNumber)).rejects.toThrow(RangeError);
    await expect(mapWithConcurrency([1], 1.5, async (n) => n, noReport, failedNumber)).rejects.toThrow(RangeError);
  });
});
