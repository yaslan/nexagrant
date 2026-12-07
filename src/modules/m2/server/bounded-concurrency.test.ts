import { describe, expect, test } from 'vitest';
import { CONCEPT_SECTION_CONCURRENCY, mapWithConcurrency } from './bounded-concurrency';

const tick = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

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

    await mapWithConcurrency(items, 3, async (n) => {
      inFlight += 1;
      peak = Math.max(peak, inFlight);
      await tick(5 + (n % 3) * 4);
      inFlight -= 1;
      return n;
    });

    expect(peak).toBe(3);
  });

  test('returns results in input order, not completion order', async () => {
    // The first item is the slowest, so it finishes last.
    const delays = [40, 5, 20, 1, 10];
    const out = await mapWithConcurrency(delays, 3, async (ms) => {
      await tick(ms);
      return ms;
    });

    expect(out).toEqual([40, 5, 20, 1, 10]);
  });

  test('a limit larger than the list runs everything at once and still returns all', async () => {
    const out = await mapWithConcurrency([1, 2], 10, async (n) => n * 2);
    expect(out).toEqual([2, 4]);
  });

  test('an empty list resolves to an empty array without calling the worker', async () => {
    let calls = 0;
    const out = await mapWithConcurrency<number, number>([], 3, async (n) => {
      calls += 1;
      return n;
    });
    expect(out).toEqual([]);
    expect(calls).toBe(0);
  });

  test('a limit that is not a positive integer is refused', async () => {
    await expect(mapWithConcurrency([1], 0, async (n) => n)).rejects.toThrow(RangeError);
    await expect(mapWithConcurrency([1], 1.5, async (n) => n)).rejects.toThrow(RangeError);
  });
});
