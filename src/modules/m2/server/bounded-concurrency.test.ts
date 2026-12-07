import { describe, expect, test } from 'vitest';
import { CONCEPT_SECTION_CONCURRENCY, mapWithConcurrency } from './bounded-concurrency';

const tick = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/** The values of the fulfilled entries, in order (fails the test on a rejected one). */
function valuesOf<R>(settled: PromiseSettledResult<R>[]): R[] {
  return settled.map((entry) => {
    if (entry.status !== 'fulfilled') throw new Error(`expected fulfilled, got ${String(entry.reason)}`);
    return entry.value;
  });
}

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

    expect(valuesOf(out)).toEqual([40, 5, 20, 1, 10]);
  });

  test('a limit larger than the list runs everything at once and still returns all', async () => {
    const out = await mapWithConcurrency([1, 2], 10, async (n) => n * 2);
    expect(valuesOf(out)).toEqual([2, 4]);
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

  test('a worker that throws on one item does not reject the map or lose the other results', async () => {
    // Item 2 throws after items 0 and 1 have already produced text (and, in the real
    // caller, already spent their credit). Those results must still come back.
    const out = await mapWithConcurrency([0, 1, 2, 3], 3, async (n) => {
      await tick(2);
      if (n === 2) throw new Error('boom');
      return `section-${n}`;
    });

    expect(out.map((entry) => entry.status)).toEqual(['fulfilled', 'fulfilled', 'rejected', 'fulfilled']);
    expect(out[0]).toEqual({ status: 'fulfilled', value: 'section-0' });
    expect(out[1]).toEqual({ status: 'fulfilled', value: 'section-1' });
    expect(out[3]).toEqual({ status: 'fulfilled', value: 'section-3' });
    const rejected = out[2];
    expect(rejected?.status === 'rejected' && rejected.reason).toEqual(new Error('boom'));
  });

  test('a limit that is not a positive integer is refused', async () => {
    await expect(mapWithConcurrency([1], 0, async (n) => n)).rejects.toThrow(RangeError);
    await expect(mapWithConcurrency([1], 1.5, async (n) => n)).rejects.toThrow(RangeError);
  });
});
