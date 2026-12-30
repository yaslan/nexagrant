/**
 * Logic of the manual Eurostars entry (NG-652), with the writer injected.
 *
 * The CLI wrapper (`eurostars-manual.ts`) passes the real `syncK1Topics` through `writerSync`; the
 * tests pass a stub and check that a dry run, a rejected file or a refused target never reaches it.
 */
import 'dotenv/config';

import { EurostarsAdapter } from '../src/lib/adapters/eurostars';
import { adapterOk, type AdapterResult, type BaseTopic } from '../src/lib/adapters/schemas/common';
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
  | { ok: true; display: string; dbName: string; isLocal: boolean; label: string }
  | { ok: false; reason: string };

/** Query keys that let libpq connect somewhere other than the URL's host and database. */
const REDIRECT_KEYS = new Set(['host', 'hostaddr', 'service', 'dbname']);
const LOCAL_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]']);
/** Databases whose name starts with this prefix are test databases: `--apply` needs no `--confirm-db`. */
const TEST_DB_PREFIX = 'fabrika_test';
export const LOOPBACK_LABEL = 'loopback (tünel ya da sunucunun kendisi olabilir)';
/** The 17:00Z placeholder the scraper writes for a day-only deadline (see schemas/eurostars.ts). */
const PLACEHOLDER_UTC_HOUR = 17;

/**
 * `host:port/db` of a connection string, for the operator to read. The user name and password are
 * never part of the result, so they cannot reach the log.
 */
export function targetOf(url: string | undefined): Target {
  if (!url) return { ok: false, reason: 'DATABASE_URL is not set' };
  // Userinfo with a / ? or # before the last @ means the password is not percent-encoded; WHATWG
  // would split the URL somewhere else and the printed target could lie. Same rule as db-target.sh.
  const afterScheme = url.replace(/^[A-Za-z][A-Za-z0-9+.-]*:\/\//, '');
  const lastAt = afterScheme.lastIndexOf('@');
  if (lastAt >= 0 && /[/?#]/.test(afterScheme.slice(0, lastAt))) {
    return { ok: false, reason: 'DATABASE_URL password has an unencoded / ? or # ; percent-encode it' };
  }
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
  const isLocal = LOCAL_HOSTS.has(parsed.hostname);
  return {
    ok: true,
    display: `${parsed.hostname}:${port}/${dbName}`,
    dbName,
    isLocal,
    label: isLocal ? LOOPBACK_LABEL : 'REMOTE',
  };
}

/** The user name and password of a URL, raw and decoded: every output line has them replaced. */
export function secretsOf(url: string | undefined): string[] {
  if (!url) return [];
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return [];
  }
  const found = new Set<string>();
  for (const raw of [parsed.username, parsed.password]) {
    if (!raw) continue;
    found.add(raw);
    try {
      found.add(decodeURIComponent(raw));
    } catch {
      // A malformed escape is kept raw only.
    }
  }
  return [...found];
}

/**
 * Replaces every secret in a line. Longest first, so a password that contains a user name is whole.
 * `keep` (the printed `host:port/db`) is protected first: the user name `fabrika` is also a substring
 * of the database name `fabrika_test_ng652`, and the operator must still read the target.
 */
export function redact(text: string, secrets: readonly string[], keep = ''): string {
  const mark = '\u0000KEEP\u0000';
  let out = keep ? text.split(keep).join(mark) : text;
  for (const secret of [...secrets].sort((a, b) => b.length - a.length)) {
    out = out.split(secret).join('***');
  }
  return keep ? out.split(mark).join(keep) : out;
}

/** A line scrubber for a DATABASE_URL: the credentials go, the printed target stays readable. */
export function scrubber(url: string | undefined): (text: string) => string {
  const secrets = secretsOf(url);
  const target = targetOf(url);
  const keep = target.ok ? target.display : '';
  return (text) => redact(text, secrets, keep);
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

/** Writer result shape the script needs; `syncK1Topics` returns more, which is fine. */
export type K1WriterResult = {
  success: boolean;
  inserted: number;
  updated?: number;
  errors?: Array<{ identifier: string; message: string }>;
};

/**
 * Adapts the real K1 writer to `ManualDeps.sync`. Every option the script sets reaches the writer
 * here: `resolveSourceAlerts` (B-4) and `fromManualEntry` (Ö-1). Tests pass a spy as `write`.
 */
export function writerSync(
  write: (sources: AdapterResult<BaseTopic>[], options: SyncOptions) => Promise<K1WriterResult>
): ManualDeps['sync'] {
  return async (sources, options) => {
    const r = await write(sources as unknown as AdapterResult<BaseTopic>[], {
      resolveSourceAlerts: options.resolveSourceAlerts,
      fromManualEntry: options.fromManualEntry,
    });
    return { success: r.success, inserted: r.inserted, updated: r.updated ?? 0, errors: r.errors };
  };
}

/**
 * Runs the script and returns its exit code: 0 done (or dry run), 1 rejected or write failed, 2 bad
 * usage or an unsafe target. Nothing is written unless `--apply` is given and the checks pass.
 * Every line printed has the database user name and password replaced by `***`.
 */
export async function runEurostarsManual(argv: string[], deps: ManualDeps): Promise<number> {
  const scrub = scrubber(deps.databaseUrl);
  const log = (line: string) => deps.log(scrub(line));
  const err = (line: string) => deps.err(scrub(line));

  const args = parseArgs(argv);
  if (!args.ok) {
    err(`[eurostars-manual] ${args.reason}`);
    return 2;
  }

  let raw: unknown;
  try {
    raw = JSON.parse(deps.readFile(args.file));
  } catch (error) {
    err(`[eurostars-manual] cannot read JSON from ${args.file}: ${String(error)}`);
    return 2;
  }

  const { entries, problems } = parseManualFile(raw);
  if (problems.length > 0) {
    err(`[eurostars-manual] rejected, nothing written:\n  ${problems.join('\n  ')}`);
    return 1;
  }

  const target = targetOf(deps.databaseUrl);
  if (!target.ok) {
    err(`[eurostars-manual] refused: ${target.reason}`);
    return 2;
  }
  log(`[eurostars-manual] target: ${target.display} (${target.label})`);
  // B-2: every target needs its exact `host:port/db` as --confirm-db, except a test database.
  const testDb = target.dbName.startsWith(TEST_DB_PREFIX);
  if (args.apply && !testDb && args.confirmDb !== target.display) {
    err(`[eurostars-manual] refused: --apply needs --confirm-db ${target.display} (the target printed above)`);
    return 2;
  }

  const adapter = new EurostarsAdapter();
  const now = deps.now();
  const topics: EurostarsTopic[] = [];
  for (const entry of entries) {
    const topic = adapter.topicFromManualCall(entry, now);
    if (!topic) {
      err(`[eurostars-manual] normalisation failed for call ${entry.callNumber}`);
      return 1;
    }
    topics.push(topic);
  }

  for (const t of topics) {
    log(
      `[eurostars-manual] ${t.identifier} deadline=${t.nextDeadlineAt} (Brussels ${brusselsWallClock(t.nextDeadlineAt ?? null)}) ` +
        `status=${t.status} opens=${t.plannedOpeningDate ?? 'unknown'} source=${t.sourceUrl}`
    );
    // Ö-1b: a hand-typed 17:00Z is indistinguishable from the scraper's placeholder; say so.
    if (t.nextDeadlineAt && new Date(t.nextDeadlineAt).getUTCHours() === PLACEHOLDER_UTC_HOUR && new Date(t.nextDeadlineAt).getUTCMinutes() === 0) {
      log(
        `[eurostars-manual] uyarı: ${t.identifier} saati 17:00Z; bu saat kazıma değerinden ayırt edilemez, ` +
          `kaynak geri gelirse ezilebilir. Gerçek saati resmî duyuruda doğrulayın.`
      );
    }
  }

  if (!args.apply) {
    log(`[eurostars-manual] dry-run: ${topics.length} call(s) validated, nothing written. Add --apply to write.`);
    return 0;
  }

  let result: SyncResult;
  try {
    result = await deps.sync([adapterOk('eurostars', topics)], { resolveSourceAlerts: false, fromManualEntry: true });
  } catch (error) {
    err(`[eurostars-manual] yazılamadı: ${error instanceof Error ? error.message : String(error)}`);
    return 1;
  }
  log(`[eurostars-manual] result: ${JSON.stringify(result)}`);
  if (!result.success) {
    const failed = (result.errors ?? []).map((e) => `${e.identifier} (${e.message})`);
    err(
      `[eurostars-manual] yazılamadı / kısmen yazıldı: inserted=${result.inserted} updated=${result.updated}; ` +
        `failed calls: ${failed.length > 0 ? failed.join(', ') : 'unknown, see result above'}`
    );
    return 1;
  }
  return 0;
}
