/**
 * NG-652 review B-1, B-2, Ö-3, Ö-4: the manual-entry script itself.
 *
 * The script's logic lives in `scripts/eurostars-manual-core.ts` with the DB writer injected, so
 * these tests can prove that a dry run, a rejected file or a remote target never reaches the writer.
 */
import { readFileSync } from 'fs';
import path from 'path';
import { describe, it, expect, vi } from 'vitest';

vi.mock('../src/lib/db', () => ({
  prisma: { systemAlert: { create: vi.fn().mockResolvedValue({}) } },
}));

import {
  runEurostarsManual,
  parseArgs,
  redact,
  scrubber,
  targetOf,
  writerSync,
  type ManualDeps,
  type SyncResult,
} from '../scripts/eurostars-manual-core';

const OFFICIAL = 'https://nif.government.bg/en/news/50';
const GOOD = { callNumber: 12, deadlineAt: '2027-03-04T14:00:00+01:00', sourceUrl: OFFICIAL };
const LOCAL_URL = 'postgresql://fabrika:s3cret-pass@127.0.0.1:5829/fabrika_test_ng652';
const REMOTE_URL = 'postgresql://fabrika:s3cret-pass@db.example.com:5432/fabrika_prod';
const NOW = new Date('2026-12-30T12:00:00Z');

function harness(
  file: unknown,
  opts: { databaseUrl?: string; sync?: SyncResult } = {}
) {
  const out: string[] = [];
  const err: string[] = [];
  const sync = vi.fn(async (..._args: unknown[]): Promise<SyncResult> =>
    opts.sync ?? { success: true, inserted: 1, updated: 0, errors: [] }
  );
  const deps: ManualDeps = {
    readFile: () => (typeof file === 'string' ? file : JSON.stringify(file)),
    databaseUrl: opts.databaseUrl ?? LOCAL_URL,
    sync,
    now: () => NOW,
    log: (m) => out.push(m),
    err: (m) => err.push(m),
  };
  return { deps, sync, out, err, text: () => [...out, ...err].join('\n') };
}

describe('parseArgs (B-2: unknown flags never reach the writer)', () => {
  it('defaults to a dry run', () => {
    const a = parseArgs(['--file', 'calls.json']);
    expect(a).toMatchObject({ ok: true, file: 'calls.json', apply: false });
  });

  it('the pnpm separator `--` is skipped, so both `pnpm jobs:… -- --file x` and `pnpm jobs:… --file x` work', () => {
    expect(parseArgs(['--', '--file', 'calls.json'])).toMatchObject({ ok: true, file: 'calls.json', apply: false });
  });

  it('a typo such as --dryrun is an error, not a silent write', () => {
    expect(parseArgs(['--file', 'calls.json', '--dryrun'])).toMatchObject({ ok: false });
  });

  it('--apply and --confirm-db are accepted', () => {
    expect(parseArgs(['--file', 'c.json', '--apply', '--confirm-db', 'x'])).toMatchObject({
      ok: true,
      apply: true,
      confirmDb: 'x',
    });
  });
});

describe('targetOf (B-2: host and database shown, never the credentials)', () => {
  it('prints host:port/db and no user or password', () => {
    const t = targetOf(LOCAL_URL);
    expect(t).toMatchObject({ ok: true, display: '127.0.0.1:5829/fabrika_test_ng652', isLocal: true });
    expect(JSON.stringify(t)).not.toContain('s3cret-pass');
    expect(JSON.stringify(t)).not.toContain('fabrika:');
  });

  it('marks a remote host as non-local', () => {
    expect(targetOf(REMOTE_URL)).toMatchObject({ ok: true, isLocal: false, dbName: 'fabrika_prod' });
  });

  it('refuses a URL whose query can redirect the connection (?host=, ?dbname=)', () => {
    expect(targetOf(`${LOCAL_URL}?host=db.example.com`)).toMatchObject({ ok: false });
    expect(targetOf(`${LOCAL_URL}?dbname=fabrika_prod`)).toMatchObject({ ok: false });
  });

  it('refuses a missing URL', () => {
    expect(targetOf(undefined)).toMatchObject({ ok: false });
  });
});

describe('runEurostarsManual', () => {
  it('dry run (default) validates, prints the target and writes nothing (M9)', async () => {
    const h = harness([GOOD]);
    const code = await runEurostarsManual(['--file', 'calls.json'], h.deps);
    expect(code).toBe(0);
    expect(h.sync).not.toHaveBeenCalled();
    expect(h.text()).toContain('127.0.0.1:5829/fabrika_test_ng652');
    expect(h.text()).not.toContain('s3cret-pass');
    expect(h.text()).toContain('dry-run');
  });

  it('an unknown flag exits 2 and writes nothing, even with --apply present', async () => {
    const h = harness([GOOD]);
    expect(await runEurostarsManual(['--file', 'c.json', '--apply', '--dryrun'], h.deps)).toBe(2);
    expect(h.sync).not.toHaveBeenCalled();
  });

  it('--apply writes, and asks the writer not to resolve source alerts (B-4)', async () => {
    const h = harness([GOOD]);
    expect(await runEurostarsManual(['--file', 'c.json', '--apply'], h.deps)).toBe(0);
    expect(h.sync).toHaveBeenCalledTimes(1);
    const opts = h.sync.mock.calls[0]?.[1] as Record<string, unknown>;
    expect(opts).toMatchObject({ resolveSourceAlerts: false, fromManualEntry: true });
  });

  it('one invalid entry rejects the whole file and writes nothing (M8)', async () => {
    const bad = { callNumber: 13, deadlineAt: '2027-02-30T14:00:00+01:00', sourceUrl: OFFICIAL };
    const h = harness([GOOD, bad]);
    expect(await runEurostarsManual(['--file', 'c.json', '--apply'], h.deps)).toBe(1);
    expect(h.sync).not.toHaveBeenCalled();
    expect(h.text()).toContain('#1');
  });

  it('the same callNumber twice in one file is rejected (Ö-4 / duplicate rule)', async () => {
    const h = harness([GOOD, { ...GOOD, sourceUrl: 'https://nif.government.bg/en/news/51' }]);
    expect(await runEurostarsManual(['--file', 'c.json', '--apply'], h.deps)).toBe(1);
    expect(h.sync).not.toHaveBeenCalled();
    expect(h.text()).toContain('duplicate callNumber 12');
  });

  it('a wrong summer offset in winter is rejected and the message gives the Brussels offset', async () => {
    const h = harness([{ ...GOOD, deadlineAt: '2027-03-04T14:00:00+02:00' }]);
    expect(await runEurostarsManual(['--file', 'c.json'], h.deps)).toBe(1);
    expect(h.text()).toContain('+01:00');
  });

  it('a DB write that does not succeed exits 1 and names the calls (B-1)', async () => {
    const h = harness([GOOD], {
      sync: {
        success: false,
        inserted: 0,
        updated: 0,
        errors: [{ identifier: 'EUROSTARS-CALL-12', message: 'connection refused' }],
      },
    });
    expect(await runEurostarsManual(['--file', 'c.json', '--apply'], h.deps)).toBe(1);
    expect(h.err.join('\n')).toContain('yazılamadı');
    expect(h.err.join('\n')).toContain('EUROSTARS-CALL-12');
  });

  it('a remote target without --confirm-db is refused before any write (B-2)', async () => {
    const h = harness([GOOD], { databaseUrl: REMOTE_URL });
    expect(await runEurostarsManual(['--file', 'c.json', '--apply'], h.deps)).toBe(2);
    expect(h.sync).not.toHaveBeenCalled();
  });

  it('a remote target is written only when --confirm-db names its database', async () => {
    const h = harness([GOOD], { databaseUrl: REMOTE_URL });
    expect(await runEurostarsManual(['--file', 'c.json', '--apply', '--confirm-db', 'db.example.com:5432/fabrika_prod'], h.deps)).toBe(0);
    expect(h.sync).toHaveBeenCalledTimes(1);
  });

  it('a wrong --confirm-db name is refused', async () => {
    const h = harness([GOOD], { databaseUrl: REMOTE_URL });
    expect(await runEurostarsManual(['--file', 'c.json', '--apply', '--confirm-db', 'other'], h.deps)).toBe(2);
    expect(h.sync).not.toHaveBeenCalled();
  });

  it('the shipped example file is Call 12 at 14:00 Brussels winter time, 13:00Z (Ö-3)', async () => {
    const examplePath = path.resolve(__dirname, '..', 'scripts', 'eurostars-manual.example.json');
    const example = readFileSync(examplePath, 'utf8');
    expect(JSON.parse(example)).toEqual([GOOD]);
    const h = harness(example);
    expect(await runEurostarsManual(['--file', examplePath], h.deps)).toBe(0);
    expect(h.text()).toContain('EUROSTARS-CALL-12');
    expect(h.text()).toContain('2027-03-04T13:00:00.000Z');
    expect(h.text()).toContain('2027-03-04 14:00 Europe/Brussels');
  });
});

// NG-652 review B-2 (exact --confirm-db on every target), Ö-1b (17:00Z warning), the credential
// redaction of every printed line, and N14 (the wrapper's writerSync forwards the options).
const OWN_USER_URL = 'postgresql://ng652user:s3cret-pass@127.0.0.1:5829/fabrika';
const TEST_DB_URL = 'postgresql://ng652user:s3cret-pass@127.0.0.1:5829/fabrika_test_ng652';

describe('B-2: --apply needs --confirm-db = the printed host:port/db, except a fabrika_test database', () => {
  it('127.0.0.1/fabrika with --apply and no --confirm-db is refused: exit 2, no writer call', async () => {
    const h = harness([GOOD], { databaseUrl: OWN_USER_URL });
    expect(await runEurostarsManual(['--file', 'c.json', '--apply'], h.deps)).toBe(2);
    expect(h.sync).not.toHaveBeenCalled();
    expect(h.err.join('\n')).toContain('--confirm-db 127.0.0.1:5829/fabrika');
  });

  it('a wrong confirmation (the bare database name) is refused: exit 2, no writer call', async () => {
    const h = harness([GOOD], { databaseUrl: OWN_USER_URL });
    expect(await runEurostarsManual(['--file', 'c.json', '--apply', '--confirm-db', 'fabrika'], h.deps)).toBe(2);
    expect(h.sync).not.toHaveBeenCalled();
  });

  it('the exact host:port/db confirmation writes once', async () => {
    const h = harness([GOOD], { databaseUrl: OWN_USER_URL });
    expect(await runEurostarsManual(['--file', 'c.json', '--apply', '--confirm-db', '127.0.0.1:5829/fabrika'], h.deps)).toBe(0);
    expect(h.sync).toHaveBeenCalledTimes(1);
  });

  it('a fabrika_test database needs no confirmation', async () => {
    const h = harness([GOOD], { databaseUrl: TEST_DB_URL });
    expect(await runEurostarsManual(['--file', 'c.json', '--apply'], h.deps)).toBe(0);
    expect(h.sync).toHaveBeenCalledTimes(1);
  });

  it('a loopback target is labelled as a tunnel or the server itself, never plain "local"', () => {
    const t = targetOf(OWN_USER_URL);
    expect(t.ok && t.label).toBe('loopback (tünel ya da sunucunun kendisi olabilir)');
    expect(t.ok && t.isLocal).toBe(true);
  });
});

describe('Ö-1b: a hand-typed 17:00Z deadline is flagged as indistinguishable from the scraper placeholder', () => {
  it('prints the warning for 18:00 Brussels winter time (= 17:00Z)', async () => {
    const h = harness([{ ...GOOD, deadlineAt: '2027-03-04T18:00:00+01:00' }], { databaseUrl: TEST_DB_URL });
    expect(await runEurostarsManual(['--file', 'c.json'], h.deps)).toBe(0);
    expect(h.text()).toContain('ayırt edilemez');
    expect(h.text()).toContain('ezilebilir');
  });

  it('no warning for a deadline that is not 17:00Z', async () => {
    const h = harness([GOOD], { databaseUrl: TEST_DB_URL });
    expect(await runEurostarsManual(['--file', 'c.json'], h.deps)).toBe(0);
    expect(h.text()).not.toContain('ayırt edilemez');
  });
});

describe('credentials never reach the output (B-2 hardening)', () => {
  it('a writer error that names the user and password is printed with both replaced', async () => {
    const leaky = new Error('Authentication failed for user "ng652user" with password s3cret-pass');
    const h = harness([GOOD], {
      databaseUrl: TEST_DB_URL,
    });
    h.deps.sync = vi.fn(async () => {
      throw leaky;
    });
    expect(await runEurostarsManual(['--file', 'c.json', '--apply'], h.deps)).toBe(1);
    expect(h.text()).not.toContain('s3cret-pass');
    expect(h.text()).not.toContain('ng652user');
    expect(h.text()).toContain('***');
    expect(h.text()).toContain('127.0.0.1:5829/fabrika_test_ng652');
  });

  it('the result line (failed calls, JSON) has the user and password replaced too', async () => {
    const h = harness([GOOD], {
      databaseUrl: TEST_DB_URL,
      sync: {
        success: true,
        inserted: 1,
        updated: 0,
        errors: [{ identifier: 'EUROSTARS-CALL-12', message: 'role ng652user rejected s3cret-pass' }],
      },
    });
    expect(await runEurostarsManual(['--file', 'c.json', '--apply'], h.deps)).toBe(0);
    expect(h.out.join('\n')).not.toContain('s3cret-pass');
    expect(h.out.join('\n')).not.toContain('ng652user');
  });

  it('a percent-encoded password that is not encoded in the URL (raw / ? #) is refused, and its text is not printed', async () => {
    const raw = 'postgresql://u:12/x#ss@127.0.0.1:5829/fabrika_test_ng652';
    expect(targetOf(raw).ok).toBe(false);
    const h = harness([GOOD], { databaseUrl: raw });
    expect(await runEurostarsManual(['--file', 'c.json', '--apply'], h.deps)).toBe(2);
    expect(h.sync).not.toHaveBeenCalled();
    expect(h.text()).not.toContain('12/x');
  });

  it('redact replaces the secrets and keeps the printed target readable', () => {
    const scrub = scrubber(TEST_DB_URL);
    expect(scrub('db 127.0.0.1:5829/fabrika_test_ng652 user ng652user pw s3cret-pass')).toBe(
      'db 127.0.0.1:5829/fabrika_test_ng652 user *** pw ***'
    );
    expect(redact('plain text', [])).toBe('plain text');
  });
});

describe('N14: the wrapper forwards the sync options to the real writer', () => {
  it('writerSync passes resolveSourceAlerts and fromManualEntry through and defaults updated to 0', async () => {
    const write = vi.fn(async () => ({ success: true, inserted: 1 }));
    const sync = writerSync(write);
    const r = await sync([], { resolveSourceAlerts: false, fromManualEntry: true });
    expect(write).toHaveBeenCalledWith([], { resolveSourceAlerts: false, fromManualEntry: true });
    expect(r).toEqual({ success: true, inserted: 1, updated: 0, errors: undefined });
  });
});
