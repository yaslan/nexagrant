/**
 * NG-652 Ö-4 — against a real database: the manual entry script, end to end.
 *
 *   1. apply a file (one call)                      → one Topic, exit 0
 *   2. apply the same file again                    → inserted 0, still one Topic, exit 0
 *   3. a K1 run where the Eurostars source answers 403 → alerts open
 *   4. apply the file again after the 403           → the 403 alerts stay OPEN (B-4),
 *                                                     and no alert row is added
 *   5. the stored deadline is 13:00Z (14:00 Brussels winter time)
 *
 * The Eurostars page is never contacted: the 403 is produced by a stub `fetch`.
 */
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { createDbClient } from '@/lib/db';
import { EurostarsAdapter } from '@/lib/adapters/eurostars';
import type { AdapterResult, BaseTopic } from '@/lib/adapters/schemas/common';
import { syncK1Topics } from '@/lib/jobs/tasks/k1-daily-calls';
import { ALERT_DEDUPE_KEY_KEY } from '@/lib/observability/system-alert';
import { runEurostarsManual, type ManualDeps, type SyncResult } from '../scripts/eurostars-manual-core';
import { suiteHasDatabase } from './helpers/database-availability';
import { requireId } from './helpers/teardown-guard';

const SUITE = 'eurostars-manual.live';
const HAS_DB = await suiteHasDatabase(SUITE);
const admin = HAS_DB ? createDbClient(process.env.DATABASE_URL ?? '') : undefined;

function db(): NonNullable<typeof admin> {
  if (!admin) throw new Error('eurostars-manual live suite: no database client');
  return admin;
}

const N = 900000 + Math.floor(Math.random() * 90000);
const ID = `EUROSTARS-CALL-${N}`;
const OFFICIAL = 'https://nif.government.bg/en/news/50';
const FILE = JSON.stringify([{ callNumber: N, deadlineAt: '2027-03-04T14:00:00+01:00', sourceUrl: OFFICIAL }]);
const STARTED = new Date();
const ALERT_KEYS = ['eurostars:fetch-failed', 'k1:source-failed:eurostars'] as const;

/** Open alert rows per dedupe key, for the two keys a Eurostars 403 raises. */
async function openAlertCounts(): Promise<Map<string, number>> {
  const rows = await db().systemAlert.findMany({
    where: { resolvedAt: null },
    select: { meta: true },
  });
  const counts = new Map<string, number>();
  for (const row of rows) {
    const key = (row.meta as Record<string, unknown> | null)?.[ALERT_DEDUPE_KEY_KEY];
    if (typeof key === 'string' && (ALERT_KEYS as readonly string[]).includes(key)) {
      counts.set(key, (counts.get(key) ?? 0) + 1);
    }
  }
  return counts;
}

function scriptDeps(captured: SyncResult[], log: string[], err: string[]): ManualDeps {
  return {
    readFile: () => FILE,
    databaseUrl: process.env.DATABASE_URL,
    sync: async (sources, options) => {
      const r = await syncK1Topics(sources as unknown as AdapterResult<BaseTopic>[], options);
      const result: SyncResult = { success: r.success, inserted: r.inserted, updated: r.updated ?? 0, errors: r.errors };
      captured.push(result);
      return result;
    },
    now: () => new Date(),
    log: (line) => log.push(line),
    err: (line) => err.push(line),
  };
}

const live = describe.skipIf(!HAS_DB);

live('manual entry against a real database (NG-652 Ö-4)', () => {
  const originalFetch = globalThis.fetch;

  beforeAll(() => {
    requireId(ID, 'call identifier');
  });

  afterAll(async () => {
    globalThis.fetch = originalFetch;
    if (!admin) return;
    for (const key of ALERT_KEYS) {
      await admin.systemAlert.deleteMany({
        where: {
          createdAt: { gte: STARTED },
          meta: { path: [ALERT_DEDUPE_KEY_KEY], equals: requireId(key, 'alert dedupe key') },
        },
      });
    }
    await admin.rawFetch.deleteMany({ where: { source: 'eurostars', key: requireId(ID, 'call identifier') } });
    await admin.topic.deleteMany({ where: { identifier: requireId(ID, 'call identifier') } });
    await admin.call.deleteMany({ where: { callIdentifier: requireId(ID, 'call identifier') } });
    await admin.$disconnect();
  });

  it('writes once, is idempotent, and keeps the 403 alert open across a manual re-run', async () => {
    const captured: SyncResult[] = [];
    const log: string[] = [];
    const err: string[] = [];

    // 1. first apply
    expect(await runEurostarsManual(['--file', 'calls.json', '--apply'], scriptDeps(captured, log, err))).toBe(0);
    expect(captured[0]?.inserted).toBe(1);
    const stored = await db().topic.findUnique({ where: { identifier: ID }, select: { nextDeadlineAt: true, sourceUrl: true } });
    expect(stored?.nextDeadlineAt?.toISOString()).toBe('2027-03-04T13:00:00.000Z');
    expect(stored?.sourceUrl).toBe(OFFICIAL);

    // 2. same file again: no new row
    expect(await runEurostarsManual(['--file', 'calls.json', '--apply'], scriptDeps(captured, log, err))).toBe(0);
    expect(captured[1]?.inserted).toBe(0);
    expect(await db().topic.count({ where: { identifier: ID } })).toBe(1);

    // 3. the nightly K1 run gets a 403 from Eurostars (stubbed here, never a real request)
    globalThis.fetch = vi.fn().mockResolvedValue({
      ok: false,
      status: 403,
      statusText: 'Forbidden',
      text: async () => '',
    }) as unknown as typeof fetch;
    const scrape = await new EurostarsAdapter().fetchEurostarsTopics({ attempts: 1 });
    expect(scrape.status).toBe('error');
    await syncK1Topics([scrape as unknown as AdapterResult<BaseTopic>]);
    globalThis.fetch = originalFetch;

    const beforeCounts = await openAlertCounts();
    expect(beforeCounts.get('eurostars:fetch-failed') ?? 0).toBeGreaterThanOrEqual(1);
    expect(beforeCounts.get('k1:source-failed:eurostars') ?? 0).toBeGreaterThanOrEqual(1);

    // 4. manual apply again after the 403: the alerts stay open, no row is added
    expect(await runEurostarsManual(['--file', 'calls.json', '--apply'], scriptDeps(captured, log, err))).toBe(0);
    const afterCounts = await openAlertCounts();
    expect(afterCounts).toEqual(beforeCounts);
    expect(await db().topic.count({ where: { identifier: ID } })).toBe(1);
    expect(err).toEqual([]);
  }, 120_000);
});
