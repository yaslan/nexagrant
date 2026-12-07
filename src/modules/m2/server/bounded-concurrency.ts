/**
 * How many concept-note sections are drafted at the same time (NG-474).
 *
 * One constant, so the limit is changed in one place. Each section is its own
 * `generateText` call with its own AiUsageLog row and credit debit (src/lib/llm.ts),
 * so running them side by side does not share or double a debit.
 */
export const CONCEPT_SECTION_CONCURRENCY = 3;

/**
 * Runs `worker` over `items` with at most `limit` calls in flight, and resolves to
 * one settled entry per item, in the SAME order as `items` (not completion order).
 *
 * A worker that throws does not reject the map and does not stop the other items:
 * its error is returned as `{ status: 'rejected', reason }` at that item's index, and
 * the results of the items that succeeded are kept. The contract is enforced here,
 * not only by the caller's comments.
 */
export async function mapWithConcurrency<T, R>(
  items: readonly T[],
  limit: number,
  worker: (item: T) => Promise<R>
): Promise<PromiseSettledResult<R>[]> {
  if (!Number.isInteger(limit) || limit < 1) {
    throw new RangeError(`concurrency limit must be a positive integer, got ${limit}`);
  }
  const results: PromiseSettledResult<R>[] = new Array<PromiseSettledResult<R>>(items.length);
  const queue = items.map((item, index) => ({ item, index }));

  const settle = async (item: T): Promise<PromiseSettledResult<R>> => {
    try {
      return { status: 'fulfilled', value: await worker(item) };
    } catch (reason) {
      return { status: 'rejected', reason };
    }
  };

  const runner = async (): Promise<void> => {
    for (;;) {
      const job = queue.shift();
      if (!job) return;
      results[job.index] = await settle(job.item);
    }
  };

  const runners = Array.from({ length: Math.min(limit, items.length) }, () => runner());
  await Promise.all(runners);
  return results;
}
