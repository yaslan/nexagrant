/**
 * NG-664 — one process-wide queue for the CPU-bound open-call scoring (M0).
 *
 * Scoring is synchronous work. With 300 requests at once, the old code ran all of them back to back on the
 * event loop, so no other I/O (pool connects, transaction timers) got a turn for seconds and those timers
 * expired. `enqueue` runs one job after another, and `yieldTurn` gives the loop a turn between calls, so
 * pending I/O runs in between.
 *
 * A failed job does not block the queue: the next job starts whatever the previous one did. Nothing is shared
 * between jobs: each job gets only its own input, so one tenant's result never reaches another.
 *
 * NG-667 — the queue has a bound. `takePlace` reserves one of at most `MAX_PENDING` places, synchronously, so
 * the check and the reservation cannot be split by an await. A request holds its place from the moment it is
 * admitted until its response is ready, and gives it back exactly once in a `finally`, also on error. A request
 * refused for lack of a place is answered before the call list is read.
 */

/**
 * Most requests that may hold a place at once. Chosen from the measurement in docs/agent-results/NG-667-coe-gnd-2.md:
 * 300 concurrent requests (3 rounds) all got 200 with 0 errors, so they must all be admitted; 450 concurrent got
 * 400 × 200 and 50 × 503. The bound is set at 400, above 300 and at the point where the server still answered.
 */
export const MAX_PENDING = 400;

let tail: Promise<void> = Promise.resolve();
let pending = 0;

/**
 * Takes one place, or null when `limit` places are already held. Synchronous on purpose: the caller checks and
 * reserves in the same turn. The returned function gives the place back; calling it again does nothing.
 */
export function takePlace(limit: number = MAX_PENDING): (() => void) | null {
  if (pending >= limit) return null;
  pending += 1;
  let held = true;
  return () => {
    if (!held) return;
    held = false;
    pending -= 1;
  };
}

/** Requests holding a place right now (admitted, response not yet sent). */
export function pendingCount(): number {
  return pending;
}

/**
 * Runs `job` after every job queued before it has settled. Its own rejection reaches only its caller.
 * `signal` (the request's signal): when the client has gone before this job starts, the job is skipped and the
 * promise rejects with the signal's reason. Other jobs are not affected.
 */
export function enqueue<T>(job: () => Promise<T> | T, signal?: AbortSignal): Promise<T> {
  const run = tail.then(() => {
    if (signal?.aborted) throw signal.reason;
    return job();
  });
  tail = run.then(
    () => undefined,
    () => undefined,
  );
  return run;
}

/** Resolves on the next macrotask, so timers and I/O callbacks waiting in the loop run first. */
export function yieldTurn(): Promise<void> {
  return new Promise<void>((resolve) => setImmediate(resolve));
}
