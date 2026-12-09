import type { JobHelpers } from 'graphile-worker';
import { FANOUT_SCHEDULED_JOB_ID, type ScheduledSince } from '@/lib/calls/call-changes';

/**
 * NG-423 — the job's `known_since` from graphile-worker's `_private_known_crontabs`, read on the
 * WORKER's own connection (`helpers.withPgClient`, JOBS_DATABASE_URL, role `fabrika_jobs`).
 *
 * Not Prisma: the schema is owned by `fabrika_jobs`; the app role `fabrika_app` has no USAGE on
 * `graphile_worker`, so a Prisma read fails with "permission denied" and the never-ok alert could
 * never fire (NG-423 review K1). No grant is added for it.
 *
 * Lives in the job layer so `call-changes.ts` does not depend on the worker: the task passes the
 * reader in (`scheduledSinceFrom(helpers)`).
 */
export async function knownSinceOf(
  helpers: Pick<JobHelpers, 'withPgClient'>,
  jobId: string = FANOUT_SCHEDULED_JOB_ID
): Promise<Date | null> {
  const { rows } = await helpers.withPgClient((client) =>
    client.query<{ known_since: Date }>(
      'select known_since from graphile_worker._private_known_crontabs where identifier = $1',
      [jobId]
    )
  );
  const at = rows[0]?.known_since;
  return at ? new Date(at) : null;
}

/** The reader `alertIfFanoutStale` takes, bound to one job run's worker connection. */
export function scheduledSinceFrom(
  helpers: Pick<JobHelpers, 'withPgClient'>,
  jobId: string = FANOUT_SCHEDULED_JOB_ID
): ScheduledSince {
  return () => knownSinceOf(helpers, jobId);
}
