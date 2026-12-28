import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import pg from 'pg';
import { afterAll, beforeAll, beforeEach, afterEach, describe, expect, it } from 'vitest';
import { entitlementFor, featureLimit, type NgPlanFeatureRow } from '@/lib/billing/nexagrant/entitlement';
import type { NgFeatureKey } from '@/lib/billing/nexagrant/features';
import { envValue } from './helpers/dotenv';
import { skipOrFailInCi } from './helpers/live-db-role';

/**
 * NG-657 B-1 — the release window between the migration, the new code and the catalogue seed.
 *
 * /api/v1/calls asks for `call_api` in the new code. On a catalogue without that row a paying
 * tenant gets 403, so add-ng-call-api-feature.sql writes the paid rows BEFORE the code. This runs
 * the real file against the catalogue as it was before NG-657. Everything happens in one
 * transaction that is rolled back: the database's own catalogue is not changed.
 */
const SUITE = 'ng657-call-api-transition.live';
const ADMIN_URL = envValue('DATABASE_URL');
const FILE = 'prisma/migrations/add-ng-call-api-feature';
const PAID = ['ng-basic', 'ng-enterprise', 'ng-pro'];

const up = readFileSync(resolve(__dirname, '..', `${FILE}.sql`), 'utf8');
// psql meta-commands (the guard include) are not SQL; the guard has its own test.
const down = readFileSync(resolve(__dirname, '..', `${FILE}.down.sql`), 'utf8')
  .split('\n')
  .filter((l) => !l.startsWith('\\'))
  .join('\n');

let db: pg.Client | undefined;
let ready = false;

beforeAll(async () => {
  if (!ADMIN_URL) return skipOrFailInCi(SUITE, 'DATABASE_URL is not set');
  const u = new URL(ADMIN_URL);
  u.searchParams.delete('schema');
  const client = new pg.Client({ connectionString: u.toString() });
  try {
    await client.connect();
    const { rows } = await client.query(`SELECT count(*)::int AS n FROM "NgPlan" WHERE "id" LIKE 'ng-%'`);
    if (rows[0].n !== 4) throw new Error(`the NexaGrant catalogue is not seeded (${rows[0].n} plans)`);
  } catch (e) {
    await client.end().catch(() => undefined);
    return skipOrFailInCi(SUITE, e instanceof Error ? e.message : String(e));
  }
  db = client;
  ready = true;
});
afterAll(() => db?.end());

beforeEach(async (ctx) => {
  if (!ready) return ctx.skip();
  await db!.query('BEGIN');
  // The catalogue before NG-657: no call_api anywhere, no call_search on the free tier.
  await db!.query(`DELETE FROM "NgPlanFeature" WHERE "featureKey" = 'call_api'`);
  await db!.query(`DELETE FROM "NgPlanFeature" WHERE "planId" = 'ng-free' AND "featureKey" = 'call_search'`);
});
afterEach(async () => {
  if (ready) await db!.query('ROLLBACK');
});

async function matrix(): Promise<NgPlanFeatureRow[]> {
  return (await db!.query(`SELECT "planId", "featureKey", "limitValue" FROM "NgPlanFeature" ORDER BY 1, 2`)).rows;
}
async function plansWith(feature: NgFeatureKey): Promise<string[]> {
  const rows = await matrix();
  return ['ng-basic', 'ng-enterprise', 'ng-free', 'ng-pro'].filter(
    (p) => featureLimit(entitlementFor(p, rows), feature).granted
  );
}

describe('NG-657: the paid plans hold call_api before the new code runs', () => {
  it('the old catalogue closes the API door of the new code to every paid plan (the gap)', async () => {
    expect(await plansWith('call_api')).toEqual([]);
    expect(await plansWith('call_search')).toEqual(PAID);
  });

  it('the migration opens it for the paid plans only, and leaves the free tier alone', async () => {
    const before = await matrix();
    await db!.query(up);
    expect(await plansWith('call_api')).toEqual(PAID);
    // The old code opens the API with call_search: the free tier must not get it from here.
    expect(await plansWith('call_search')).toEqual(PAID);
    expect((await matrix()).filter((r) => r.featureKey !== 'call_api')).toEqual(before);
  });

  it('is re-runnable and keeps a limit that is already there', async () => {
    await db!.query(up);
    await db!.query(`UPDATE "NgPlanFeature" SET "limitValue" = 7 WHERE "planId" = 'ng-basic' AND "featureKey" = 'call_api'`);
    const once = await matrix();
    await db!.query(up);
    expect(await matrix()).toEqual(once);
  });

  it('down: removes call_api only, and refuses while the free tier still holds call_search', async () => {
    const before = await matrix();
    await db!.query(up);
    await db!.query('SAVEPOINT s');
    await db!.query(`INSERT INTO "NgPlanFeature" ("planId", "featureKey") VALUES ('ng-free', 'call_search')`);
    await expect(db!.query(down)).rejects.toThrow(/ng-free still holds call_search/);
    await db!.query('ROLLBACK TO SAVEPOINT s');
    await db!.query(down);
    await db!.query(down);
    expect(await matrix()).toEqual(before);
  });
});
