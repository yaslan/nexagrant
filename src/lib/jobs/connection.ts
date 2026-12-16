import { env } from '@/lib/env';

/**
 * The job worker's own connection (its graphile_worker schema), see JOBS_DATABASE_URL.
 *
 * Lives apart from worker.ts on purpose: enqueue.ts needs it, and worker.ts imports the
 * whole task registry. Importing it from worker.ts made k1-daily-calls -> enqueue -> worker ->
 * tasks -> k1-daily-calls a cycle, which fails with "Cannot access 'k1DailyCallsTask' before
 * initialization" when the K1 module is loaded first (pnpm jobs:k1).
 */
export function jobsConnectionString(): string {
  const url = env.JOBS_DATABASE_URL ?? env.DATABASE_URL;
  if (!url) throw new Error('JOBS_DATABASE_URL / DATABASE_URL is not set: the job worker has no database.');
  return url;
}
