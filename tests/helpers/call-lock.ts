import type { PrismaClient } from '@prisma/client';
import type { TenantTx } from '@/lib/db';
import { lockCallOpportunityRef } from '@/lib/k5-pipeline/call-opportunity';

/**
 * NG-666 (NG-658 Ö-9/Ö-10) — a race whose order does not depend on timing.
 *
 * Two requests started together with `Promise.all` usually do not overlap where it matters, so such a
 * test stays green with the lock removed. Here the test itself holds the call lock while the real
 * requests start, and lets go only once every one of them is seen waiting for that very lock in
 * `pg_locks`. Then they run one after the other, each after the previous one's commit.
 *
 * A request that finishes while the lock is held did not take it: the returned `waited` is false for
 * it. That is a fact about the code, the same on every run, not a lucky interleaving. A lock taken
 * after the check instead of before it shows up in the rows the caller counts.
 */
const POLL_MS = 10;
/** Only bounds a run that is broken in some third way; a passing or failing run never reaches it. */
const GIVE_UP_MS = 15_000;

export async function raceBehindCallLock<T>(
  admin: PrismaClient,
  call: { workspaceId: string; ref: string },
  requests: readonly (() => Promise<T>)[],
): Promise<{ result: T; waited: boolean }[]> {
  const running: Promise<{ result: T; waited: boolean }>[] = [];
  let released = false;
  let settled = 0;

  await admin.$transaction(
    async (tx) => {
      // The admin client's own transaction, not a tenant scope: the lock needs none, and `withTenant`
      // has no timeout option.
      await lockCallOpportunityRef(tx as unknown as TenantTx, call.workspaceId, call.ref);
      const [{ pid }] = await tx.$queryRaw<[{ pid: number }]>`SELECT pg_backend_pid() AS pid`;
      for (const request of requests) {
        running.push(
          request().then((result) => {
            settled += 1;
            return { result, waited: released };
          }),
        );
      }
      // A rejected request is reported by the caller's await below, not as an unhandled rejection.
      for (const r of running) r.catch(() => (settled += 1));

      const giveUpAt = Date.now() + GIVE_UP_MS;
      for (;;) {
        const [{ waiting }] = await tx.$queryRaw<[{ waiting: number }]>`
          SELECT count(*)::int AS waiting
          FROM pg_locks w
          JOIN pg_locks h USING (locktype, database, classid, objid, objsubid)
          WHERE w.locktype = 'advisory' AND NOT w.granted AND h.granted AND h.pid = ${pid}`;
        if (waiting + settled >= requests.length) break;
        if (Date.now() > giveUpAt) throw new Error(`only ${waiting + settled} of ${requests.length} requests reached the call lock`);
        await new Promise((resolve) => setTimeout(resolve, POLL_MS));
      }
      released = true;
    },
    { maxWait: 5_000, timeout: GIVE_UP_MS + 5_000 },
  );
  return Promise.all(running);
}
