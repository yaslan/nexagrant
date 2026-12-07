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
 * the results in the SAME order as `items` (not in completion order).
 *
 * `worker` must not throw: a rejection would reject the whole map. The concept-note
 * caller catches every section error inside the worker and returns it as a value.
 */
export async function mapWithConcurrency<T, R>(
  items: readonly T[],
  limit: number,
  worker: (item: T) => Promise<R>
): Promise<R[]> {
  if (!Number.isInteger(limit) || limit < 1) {
    throw new RangeError(`concurrency limit must be a positive integer, got ${limit}`);
  }
  const results: R[] = new Array<R>(items.length);
  const queue = items.map((item, index) => ({ item, index }));

  const runner = async (): Promise<void> => {
    for (;;) {
      const job = queue.shift();
      if (!job) return;
      results[job.index] = await worker(job.item);
    }
  };

  const runners = Array.from({ length: Math.min(limit, items.length) }, () => runner());
  await Promise.all(runners);
  return results;
}
