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
 * one result per item, in the SAME order as `items` (not completion order).
 *
 * A worker that throws does not reject the map and does not stop the other items.
 * For that item, `reporterFor(index)` gives a reporter, and the thrown value is
 * passed to it as a side effect only (log it, record a code). The slot is then
 * filled by `failed(item, index)`, which does not see the thrown value. So the
 * result is `R[]` and never carries the raw error: the caller turns the error
 * into a code in the reporter and reads that code back in `failed`.
 *
 * The reporter is made from the index alone (not `(item, index, reason)`) on
 * purpose: a caught value handed to a callback marks all of that callback's
 * parameters as carrying it, and the index must stay clean to key the code.
 * The contract is enforced here, not only by the caller's comments.
 */
export async function mapWithConcurrency<T, R>(
  items: readonly T[],
  limit: number,
  worker: (item: T) => Promise<R>,
  reporterFor: (index: number) => (reason: unknown) => void,
  failed: (item: T, index: number) => R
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
      try {
        results[job.index] = await worker(job.item);
      } catch (reason) {
        reporterFor(job.index)(reason);
        results[job.index] = failed(job.item, job.index);
      }
    }
  };

  const runners = Array.from({ length: Math.min(limit, items.length) }, () => runner());
  await Promise.all(runners);
  return results;
}
