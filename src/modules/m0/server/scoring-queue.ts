/**
 * NG-664 — one process-wide queue for the CPU-bound open-call scoring (M0).
 *
 * Scoring is synchronous work: ~200 ms of CPU per request over 1064 calls. With 300 requests at once, the old code
 * ran all of them back to back on the event loop, so no other I/O (pool connects, transaction timers) got a turn
 * for seconds and those timers expired. `enqueue` runs one job after another, and `yieldTurn` gives the loop a
 * turn between calls, so pending I/O runs in between.
 *
 * A failed job does not block the queue: the next job starts whatever the previous one did. Nothing is shared
 * between jobs: each job gets only its own input, so one tenant's result never reaches another.
 */

let tail: Promise<void> = Promise.resolve();

/** Runs `job` after every job queued before it has settled. Its own rejection reaches only its caller. */
export function enqueue<T>(job: () => Promise<T> | T): Promise<T> {
  const run = tail.then(() => job());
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
