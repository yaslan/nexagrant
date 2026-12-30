/**
 * Manual Eurostars entry (NG-652, option E): an operator copies call dates from an official notice
 * into a JSON file; this script writes them through the same K1 upsert the nightly job uses.
 *
 *   pnpm jobs:eurostars-manual -- --file scripts/eurostars-manual.example.json          (dry run, default)
 *   pnpm jobs:eurostars-manual -- --file <path-to-calls.json> --apply --confirm-db <host:port/db>
 *
 * File shape: a JSON array of
 *   { "callNumber": 12, "deadlineAt": "2027-03-04T14:00:00+01:00",
 *     "opensAt": "2027-01-15T10:00:00+01:00",            (optional; omitted = unknown, never invented)
 *     "sourceUrl": "https://..." }
 *
 * Validation: the whole file is checked before anything is written. A bad entry, a repeated
 * callNumber or an offset that is not the Europe/Brussels offset on that day rejects the file.
 * Deadlines need an explicit time and offset; the script never fills in an hour.
 *
 * Writes: the DB write is per call, not one transaction. If it fails part-way, calls written before
 * the failure stay written; the script then exits 1 and names the calls that failed.
 * Re-running the same file is idempotent: the upsert is keyed on `EUROSTARS-CALL-<n>`.
 *
 * Exit codes: 0 done or dry run · 1 rejected or write failed · 2 bad usage or unsafe target.
 * The logic lives in `eurostars-manual-core.ts`; this file only wires the real writer and DB config.
 * Console output (including the writer's own logger) has the DB user name and password replaced.
 */
import 'dotenv/config';

import { readFileSync } from 'fs';
import { env } from '../src/lib/env';
import { syncK1Topics } from '../src/lib/jobs/tasks/k1-daily-calls';
import { runEurostarsManual, scrubber, writerSync } from './eurostars-manual-core';

// Patch the streams, not console.*: the writer's logger and Prisma write to process.stdout/stderr
// directly, and their error dumps carry the user name (NG-652 B-2 hardening).
const scrub = scrubber(env.DATABASE_URL);
for (const stream of [process.stdout, process.stderr]) {
  const write = stream.write.bind(stream) as (chunk: unknown, ...rest: unknown[]) => boolean;
  (stream as { write: unknown }).write = (chunk: unknown, ...rest: unknown[]) => {
    if (typeof chunk === 'string') return write(scrub(chunk), ...rest);
    if (Buffer.isBuffer(chunk)) return write(scrub(chunk.toString('utf8')), ...rest);
    return write(chunk, ...rest);
  };
}

runEurostarsManual(process.argv.slice(2), {
  readFile: (path) => readFileSync(path, 'utf8'),
  databaseUrl: env.DATABASE_URL,
  sync: writerSync(syncK1Topics),
  now: () => new Date(),
  log: (line) => console.log(line),
  err: (line) => console.error(line),
}).then(
  (code) => {
    process.exitCode = code;
  },
  (error: unknown) => {
    console.error('[eurostars-manual] failed:', error);
    process.exitCode = 1;
  }
);
