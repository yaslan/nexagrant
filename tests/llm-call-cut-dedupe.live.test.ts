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
 * run wrote are counted and removed (a unique module name), so a shared local database is left as it was.
 */

const ADMIN_URL = envValue('DATABASE_URL');
const SUITE = 'llm-call-cut dedupe live test';
const MODULE = `LIVE-CUT-${process.pid}-${Date.now()}`;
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
    await db.systemAlert.deleteMany({
      where: { source: 'llm-call-cut', meta: { path: ['module'], equals: MODULE } },
    });
  }
  await db?.$disconnect();
});

function alertFor(key: string) {
  return {
    level: 'warn' as const,
    source: 'llm-call-cut',
    message: 'A provider call was cut by the total time limit; it has no AiUsageLog row',
    meta: { module: MODULE, purpose: PURPOSE, provider: 'anthropic', model: 'live-test' },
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

    const first = await recordAlert(alertFor(hour1), { client: alertDb });
    const second = await recordAlert(alertFor(hour1Late), { client: alertDb });
    const third = await recordAlert(alertFor(hour1), { client: alertDb });

    expect(first.status).toBe('recorded');
    expect(second).toMatchObject({ deduped: true });
    expect(third).toMatchObject({ deduped: true });
    expect(await countRows(hour1)).toBe(1);

    await recordAlert(alertFor(hour2), { client: alertDb });
    expect(await countRows(hour2)).toBe(1);
    expect(await countRows(hour1)).toBe(1);
  });
});
