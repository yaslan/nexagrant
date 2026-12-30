/**
 * Logic of the manual Eurostars entry (NG-652), with the writer injected.
 *
 * The CLI wrapper (`eurostars-manual.ts`) passes the real `syncK1Topics`; the tests pass a stub and
 * check that a dry run, a rejected file or a refused target never reaches it.
 */
import 'dotenv/config';

import { EurostarsAdapter } from '../src/lib/adapters/eurostars';
import { adapterOk, type AdapterResult } from '../src/lib/adapters/schemas/common';
import {
  ManualEurostarsCallSchema,
  type EurostarsTopic,
  type ManualEurostarsCall,
} from '../src/lib/adapters/schemas/eurostars';

export type SyncOptions = { resolveSourceAlerts?: boolean; fromManualEntry?: boolean };
export type SyncResult = {
  success: boolean;
  inserted: number;
  updated: number;
  errors?: Array<{ identifier: string; message: string }>;
};

export type ManualDeps = {
  readFile: (path: string) => string;
  databaseUrl: string | undefined;
  sync: (sources: AdapterResult<EurostarsTopic>[], options: SyncOptions) => Promise<SyncResult>;
  now: () => Date;
  log: (line: string) => void;
  err: (line: string) => void;
};

export type Args =
  | { ok: true; file: string; apply: boolean; confirmDb: string | undefined }
  | { ok: false; reason: string };

/** Strict: an unknown flag is an error, never ignored (a typo such as `--dryrun` must not write). */
export function parseArgs(argv: string[]): Args {
  let file: string | undefined;
  let apply = false;
  let confirmDb: string | undefined;
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]!;
    // `pnpm jobs:eurostars-manual -- --file …` hands pnpm's separator to the script: it is not a flag.
    if (arg === '--') continue;
    if (arg === '--apply') apply = true;
    else if (arg === '--dry-run') apply = false;
    else if (arg === '--file' || arg === '--confirm-db') {
      const value = argv[i + 1];
      if (value === undefined || value.startsWith('--')) return { ok: false, reason: `${arg} needs a value` };
      if (arg === '--file') file = value;
      else confirmDb = value;
      i += 1;
    } else {
      return { ok: false, reason: `unknown argument ${arg}` };
    }
  }
  if (!file) return { ok: false, reason: '--file <path> is required' };
  return { ok: true, file, apply, confirmDb };
}

export type Target =
  | { ok: true; display: string; dbName: string; isLocal: boolean }
  | { ok: false; reason: string };

/** Query keys that let libpq connect somewhere other than the URL's host and database. */
const REDIRECT_KEYS = new Set(['host', 'hostaddr', 'service', 'dbname']);
const LOCAL_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]']);

/**
 * `host:port/db` of a connection string, for the operator to read. The user name and password are
 * never part of the result, so they cannot reach the log.
 */
export function targetOf(url: string | undefined): Target {
  if (!url) return { ok: false, reason: 'DATABASE_URL is not set' };
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return { ok: false, reason: 'DATABASE_URL cannot be parsed' };
  }
  for (const key of parsed.searchParams.keys()) {
    if (REDIRECT_KEYS.has(key.toLowerCase())) {
      return { ok: false, reason: `DATABASE_URL query parameter "${key}" can redirect the connection; remove it` };
    }
  }
  const dbName = decodeURIComponent(parsed.pathname.replace(/^\//, ''));
  if (!parsed.hostname || !dbName) return { ok: false, reason: 'DATABASE_URL has no host or database name' };
  const port = parsed.port || '5432';
  return {
    ok: true,
    display: `${parsed.hostname}:${port}/${dbName}`,
    dbName,
    isLocal: LOCAL_HOSTS.has(parsed.hostname),
  };
}

/** Validates each entry, then the whole file: one bad entry or a repeated callNumber rejects it. */
export function parseManualFile(raw: unknown): { entries: ManualEurostarsCall[]; problems: string[] } {
  if (!Array.isArray(raw) || raw.length === 0) {
    return { entries: [], problems: ['file must be a non-empty JSON array of calls'] };
  }
  const problems: string[] = [];
  const entries: ManualEurostarsCall[] = [];
  const seen = new Map<number, number>();
  raw.forEach((item, i) => {
    const parsed = ManualEurostarsCallSchema.safeParse(item);
    if (!parsed.success) {
      problems.push(`#${i}: ${parsed.error.issues.map((x) => x.message).join('; ')}`);
      return;
    }
    const earlier = seen.get(parsed.data.callNumber);
    if (earlier !== undefined) {
      problems.push(`#${i}: duplicate callNumber ${parsed.data.callNumber} (also #${earlier})`);
      return;
    }
    seen.set(parsed.data.callNumber, i);
    entries.push(parsed.data);
  });
  return { entries, problems };
}

/** Brussels wall-clock time of an instant, e.g. `2027-03-04 14:00 Europe/Brussels`. */
const BRUSSELS_WALL = new Intl.DateTimeFormat('sv-SE', {
  timeZone: 'Europe/Brussels',
  year: 'numeric',
  month: '2-digit',
  day: '2-digit',
  hour: '2-digit',
  minute: '2-digit',
  hourCycle: 'h23',
});
function brusselsWallClock(iso: string | null): string {
  return iso ? `${BRUSSELS_WALL.format(new Date(iso))} Europe/Brussels` : 'n/a';
}

/**
 * Runs the script and returns its exit code: 0 done (or dry run), 1 rejected or write failed, 2 bad
 * usage or an unsafe target. Nothing is written unless `--apply` is given and the checks pass.
 */
export async function runEurostarsManual(argv: string[], deps: ManualDeps): Promise<number> {
  const args = parseArgs(argv);
  if (!args.ok) {
    deps.err(`[eurostars-manual] ${args.reason}`);
    return 2;
  }

  let raw: unknown;
  try {
    raw = JSON.parse(deps.readFile(args.file));
  } catch (error) {
    deps.err(`[eurostars-manual] cannot read JSON from ${args.file}: ${String(error)}`);
    return 2;
  }

  const { entries, problems } = parseManualFile(raw);
  if (problems.length > 0) {
    deps.err(`[eurostars-manual] rejected, nothing written:\n  ${problems.join('\n  ')}`);
    return 1;
  }

  const target = targetOf(deps.databaseUrl);
  if (!target.ok) {
    deps.err(`[eurostars-manual] refused: ${target.reason}`);
    return 2;
  }
  deps.log(`[eurostars-manual] target: ${target.display} (${target.isLocal ? 'local' : 'REMOTE'})`);
  if (args.apply && !target.isLocal && args.confirmDb !== target.dbName) {
    deps.err(
      `[eurostars-manual] refused: target is not local; pass --confirm-db ${target.dbName} to write to it`
    );
    return 2;
  }

  const adapter = new EurostarsAdapter();
  const now = deps.now();
  const topics: EurostarsTopic[] = [];
  for (const entry of entries) {
    const topic = adapter.topicFromManualCall(entry, now);
    if (!topic) {
      deps.err(`[eurostars-manual] normalisation failed for call ${entry.callNumber}`);
      return 1;
    }
    topics.push(topic);
  }

  for (const t of topics) {
    deps.log(
      `[eurostars-manual] ${t.identifier} deadline=${t.nextDeadlineAt} (Brussels ${brusselsWallClock(t.nextDeadlineAt ?? null)}) ` +
        `status=${t.status} opens=${t.plannedOpeningDate ?? 'unknown'} source=${t.sourceUrl}`
    );
  }

  if (!args.apply) {
    deps.log(`[eurostars-manual] dry-run: ${topics.length} call(s) validated, nothing written. Add --apply to write.`);
    return 0;
  }

  let result: SyncResult;
  try {
    result = await deps.sync([adapterOk('eurostars', topics)], { resolveSourceAlerts: false, fromManualEntry: true });
  } catch (error) {
    deps.err(`[eurostars-manual] yazılamadı: ${error instanceof Error ? error.message : String(error)}`);
    return 1;
  }
  deps.log(`[eurostars-manual] result: ${JSON.stringify(result)}`);
  if (!result.success) {
    const failed = (result.errors ?? []).map((e) => `${e.identifier} (${e.message})`);
    deps.err(
      `[eurostars-manual] yazılamadı / kısmen yazıldı: inserted=${result.inserted} updated=${result.updated}; ` +
        `failed calls: ${failed.length > 0 ? failed.join(', ') : 'unknown, see result above'}`
    );
    return 1;
  }
  return 0;
}
