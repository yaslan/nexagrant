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

/**
 * Most places one tenant may hold at once (NG-680, Ö-B). Without it, about 14 users of one tenant could fill the
 * 400 places and turn every other tenant away with 503.
 *
 * 100 is a reasoned choice, not a measured optimum: a quarter of MAX_PENDING, which leaves 300 places for the other
 * tenants. NG-667's measurement (300 concurrent requests, all 200, 0 errors) was taken without tenant separation,
 * so it does not by itself show that those 300 places serve other tenants. The per-tenant check on the compiled
 * server (docs/agent-results/NG-680-coe-gnd.md, Ö-B): tenant A with 400 concurrent requests got 200 x 100 and
 * 503 x 300 (Retry-After 7); tenant B with 40 requests, started 30 ms later, got 200 x 40. B was measured only at
 * 40 requests, not at 300.
 */
export const MAX_PENDING_PER_TENANT = 100;

let tail: Promise<void> = Promise.resolve();
let pending = 0;
/** Places held per tenant. An entry exists only while the tenant holds at least one place. */
const pendingByTenant = new Map<string, number>();

/**
 * The one admission rule (NG-695): whether `tenantId` may take a place now, under the whole-queue bound (`total`)
 * and the tenant's share (`perTenant`). `hasRoom` and `takePlace` both use it, so they cannot disagree. Reserves
 * nothing.
 */
function admits(tenantId: string, limits: { total?: number; perTenant?: number }): boolean {
  const total = limits.total ?? MAX_PENDING;
  const perTenant = limits.perTenant ?? MAX_PENDING_PER_TENANT;
  return pending < total && (pendingByTenant.get(tenantId) ?? 0) < perTenant;
}

/**
 * NG-695: an early, non-reserving check. The route calls it right after the session check, so a full queue answers
 * 503 ahead of the module, role and plan reads. It is only a refusal, never a reservation: the binding check stays
 * `takePlace`, after those reads, because another request may take the last place in between.
 */
export function hasRoom(tenantId: string, limits: { total?: number; perTenant?: number } = {}): boolean {
  return admits(tenantId, limits);
}

/**
 * Takes one place for `tenantId`, or null when the whole queue (`total`) or the tenant's share (`perTenant`) is
 * full. Synchronous on purpose: the caller checks and reserves in the same turn. The returned function gives the
 * place back; calling it again does nothing.
 */
export function takePlace(
  tenantId: string,
  limits: { total?: number; perTenant?: number } = {},
): (() => void) | null {
  if (!admits(tenantId, limits)) return null;
  const mine = pendingByTenant.get(tenantId) ?? 0;
  pending += 1;
  pendingByTenant.set(tenantId, mine + 1);
  let held = true;
  return () => {
    if (!held) return;
    held = false;
    pending -= 1;
    const left = (pendingByTenant.get(tenantId) ?? 1) - 1;
    if (left > 0) pendingByTenant.set(tenantId, left);
    else pendingByTenant.delete(tenantId);
  };
}

/** Requests holding a place right now (admitted, response not yet sent). */
export function pendingCount(): number {
  return pending;
}

/** Places one tenant holds right now. 0 once its requests have all given their places back. */
export function tenantPendingCount(tenantId: string): number {
  return pendingByTenant.get(tenantId) ?? 0;
}

/** Tenants with an entry in the counter map (0 when the bound keeps no residue). Test and measurement only. */
export function trackedTenantCount(): number {
  return pendingByTenant.size;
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
