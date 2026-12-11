import { afterAll, beforeAll, describe, expect, test } from 'vitest';
import type { PrismaClient } from '@prisma/client';
import { createDbClient } from '@/lib/db';
import { errorMessage } from '@/lib/errors';
import { cutAlertDedupeKey } from '@/lib/llm';
import { recordAlert, type AlertDbClient } from '@/lib/observability/system-alert';
import { envValue } from './helpers/dotenv';
import { skipOrFailInCi } from './helpers/live-db-role';

/**
 * NG-534 — the llm-call-cut alert against the real SystemAlert table.
 *
 * A burst of cut calls for one module and purpose writes one row per UTC hour, not one per call. The unit
 * test pins the key; this file asks Postgres how many rows the same key leaves behind. Only the rows this
 * run wrote are counted and removed (unique module names), so a shared local database is left as it was.
 *
 * Scope: the rows are written through `recordAlert` with the key `cutAlertDedupeKey` builds. The cut path
 * itself (generateCompletion → alertCutCall) is pinned by the unit test in llm.total-limit.test.ts; a live
 * generateCompletion run needs a tenant with credits and a provider double, and is not wired here.
 */

const ADMIN_URL = envValue('DATABASE_URL');
const SUITE = 'llm-call-cut dedupe live test';
const RUN = `LIVE-CUT-${process.pid}-${Date.now()}`;
const MODULE = `${RUN}-A`;
/** Five other module/purpose pairs written in between (S3): the same source, different keys. */
const OTHERS = ['B1', 'B2', 'B3', 'B4', 'B5'].map((s) => `${RUN}-${s}`);
const PURPOSE = 'dedupe-live';

let db: PrismaClient | undefined;
let ready = false;

beforeAll(async () => {
  if (!ADMIN_URL) {
    skipOrFailInCi(SUITE, 'DATABASE_URL is not set');
    return;
  }
  db = createDbClient(ADMIN_URL);
  try {
    await db.$queryRaw`SELECT 1`;
    ready = true;
  } catch (error) {
    skipOrFailInCi(SUITE, `database unreachable: ${errorMessage(error)}`);
  }
});

afterAll(async () => {
  if (db && ready) {
    // Every module this run used starts with RUN; no other run's rows match.
    await db.systemAlert.deleteMany({
      where: { source: 'llm-call-cut', meta: { path: ['module'], string_starts_with: RUN } },
    });
  }
  await db?.$disconnect();
});

function alertFor(module: string, key: string) {
  return {
    level: 'warn' as const,
    source: 'llm-call-cut',
    message: 'A provider call was cut by the total time limit; it has no AiUsageLog row',
    meta: { module, purpose: PURPOSE, provider: 'anthropic', model: 'live-test' },
    dedupeKey: key,
  };
}

describe('llm-call-cut → SystemAlert (real Postgres, NG-534)', () => {
  test('cuts in one UTC hour leave one row; the next UTC hour opens a second one', async (ctx) => {
    if (!ready || !db) return ctx.skip();
    const alertDb = db as unknown as AlertDbClient;
    const countRows = (key: string) =>
      db!.systemAlert.count({
        where: { source: 'llm-call-cut', meta: { path: ['alertDedupeKey'], equals: key } },
      });

    const hour1 = cutAlertDedupeKey({ module: MODULE, purpose: PURPOSE }, new Date('2026-12-11T14:05:00Z'));
    const hour1Late = cutAlertDedupeKey({ module: MODULE, purpose: PURPOSE }, new Date('2026-12-11T14:59:59Z'));
    const hour2 = cutAlertDedupeKey({ module: MODULE, purpose: PURPOSE }, new Date('2026-12-11T15:00:00Z'));
    expect(hour1).toBe(hour1Late);
    expect(hour2).not.toBe(hour1);

    const first = await recordAlert(alertFor(MODULE, hour1), { client: alertDb });
    const second = await recordAlert(alertFor(MODULE, hour1Late), { client: alertDb });
    const third = await recordAlert(alertFor(MODULE, hour1), { client: alertDb });

    expect(first.status).toBe('recorded');
    expect(second).toMatchObject({ deduped: true });
    expect(third).toMatchObject({ deduped: true });
    expect(await countRows(hour1)).toBe(1);

    await recordAlert(alertFor(MODULE, hour2), { client: alertDb });
    expect(await countRows(hour2)).toBe(1);
    expect(await countRows(hour1)).toBe(1);
  });

  test('S3: A, five other pairs in the same source, then A again still leaves one row for A', async (ctx) => {
    if (!ready || !db) return ctx.skip();
    const alertDb = db as unknown as AlertDbClient;
    const at = new Date('2026-12-11T16:10:00Z');
    const keyA = cutAlertDedupeKey({ module: MODULE, purpose: PURPOSE }, at);
    const countA = () =>
      db!.systemAlert.count({
        where: { source: 'llm-call-cut', meta: { path: ['alertDedupeKey'], equals: keyA } },
      });

    await recordAlert(alertFor(MODULE, keyA), { client: alertDb });
    for (const other of OTHERS) {
      const key = cutAlertDedupeKey({ module: other, purpose: PURPOSE }, at);
      await recordAlert(alertFor(other, key), { client: alertDb });
    }
    const again = await recordAlert(alertFor(MODULE, keyA), { client: alertDb });

    expect(again).toMatchObject({ deduped: true, repeatCount: 2 });
    expect(await countA()).toBe(1);
  });
});
