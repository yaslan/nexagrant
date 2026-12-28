/**
 * Manual Eurostars entry (NG-652, option E): an operator copies call dates from
 * an official notice into a JSON file; this script writes them through the same
 * K1 upsert the nightly job uses.
 *
 *   pnpm jobs:eurostars-manual -- --file scripts/eurostars-manual.example.json --dry-run
 *   pnpm jobs:eurostars-manual -- --file <path-to-calls.json>
 *
 * File shape: a JSON array of
 *   { "callNumber": 11, "deadlineAt": "2026-09-10T14:00:00+02:00",
 *     "sourceUrl": "https://..." }
 *
 * All-or-nothing: if any entry fails validation the whole file is rejected and
 * nothing is written. Deadlines need an explicit time and offset; the script never
 * fills in an hour. Idempotent: the upsert is keyed on `EUROSTARS-CALL-<n>`, so
 * re-running the same file changes no rows.
 */
import 'dotenv/config';

import { readFileSync } from 'fs';
import { EurostarsAdapter } from '../src/lib/adapters/eurostars';
import { adapterOk } from '../src/lib/adapters/schemas/common';
import { ManualEurostarsCallSchema } from '../src/lib/adapters/schemas/eurostars';
import type { EurostarsTopic } from '../src/lib/adapters/schemas/eurostars';
import { syncK1Topics } from '../src/lib/jobs/tasks/k1-daily-calls';

function flagValue(name: string): string | undefined {
  const idx = process.argv.indexOf(`--${name}`);
  return idx >= 0 ? process.argv[idx + 1] : undefined;
}

async function main() {
  const file = flagValue('file');
  const dryRun = process.argv.includes('--dry-run');
  if (!file) {
    console.error('[eurostars-manual] --file <path> is required');
    process.exit(2);
  }

  let raw: unknown;
  try {
    raw = JSON.parse(readFileSync(file, 'utf8'));
  } catch (error) {
    console.error(`[eurostars-manual] cannot read JSON from ${file}: ${String(error)}`);
    process.exit(2);
  }
  if (!Array.isArray(raw) || raw.length === 0) {
    console.error('[eurostars-manual] file must be a non-empty JSON array of calls');
    process.exit(2);
  }

  // Validate every entry before touching the DB: one bad entry rejects the file.
  const problems: string[] = [];
  const entries = raw.map((item, i) => {
    const parsed = ManualEurostarsCallSchema.safeParse(item);
    if (!parsed.success) {
      problems.push(`#${i}: ${parsed.error.issues.map((x) => x.message).join('; ')}`);
      return null;
    }
    return parsed.data;
  });
  if (problems.length > 0) {
    console.error(`[eurostars-manual] rejected, nothing written:\n  ${problems.join('\n  ')}`);
    process.exit(1);
  }

  const adapter = new EurostarsAdapter();
  const now = new Date();
  const topics: EurostarsTopic[] = [];
  for (const entry of entries) {
    const topic = entry ? adapter.topicFromManualCall(entry, now) : null;
    if (!topic) {
      console.error(`[eurostars-manual] normalisation failed for call ${entry?.callNumber}`);
      process.exit(1);
    }
    topics.push(topic);
  }

  for (const t of topics) {
    console.log(
      `[eurostars-manual] ${t.identifier} deadline=${t.nextDeadlineAt} status=${t.status} source=${t.sourceUrl}`
    );
  }

  if (dryRun) {
    console.log(`[eurostars-manual] dry-run: ${topics.length} call(s) validated, nothing written`);
    return;
  }

  const result = await syncK1Topics([adapterOk('eurostars', topics)]);
  console.log(`[eurostars-manual] written: ${JSON.stringify(result)}`);
}

main().catch((error) => {
  console.error('[eurostars-manual] failed:', error);
  process.exit(1);
});
