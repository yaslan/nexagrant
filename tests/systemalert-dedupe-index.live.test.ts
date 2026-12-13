import pg from 'pg';
import { PrismaClient, type Prisma } from '@prisma/client';
import { PrismaPg } from '@prisma/adapter-pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { prisma } from '@/lib/db';
import { recordAlert, type AlertDbClient } from '@/lib/observability/system-alert';
import { isThrowawayDbName, skipOrFailInCi } from './helpers/live-db-role';

/**
 * NG-562 (review NG-551 Ö-2): the partial expression index
 * `SystemAlert_dedupeKey_open_idx` must be the one the planner picks for the
 * dedupe lookup of recordAlert. The index only matches the SQL Prisma renders for
 * `meta: { path, equals }` and only because the adapter sends unnamed statements
 * (src/lib/db.ts). A Prisma or adapter update can change either and make the
 * index silently unused; no other test would notice.
 *
 * What this suite does, with no hand-written SQL for the lookup:
 *   1. Runs the real recordAlert on a client that records Prisma's own query
 *      events. The SELECT whose SQL names "resolvedAt" IS NULL is the dedupe
 *      lookup (findOpenDuplicate).
 *   2. Replays that captured SQL with its captured parameters through a plain
 *      pg connection, as an unnamed statement (the way the adapter sends it), under
 *      EXPLAIN (FORMAT JSON). Plan = the planner's choice with these values.
 *   3. Asserts the index is a node of that plan.
 *
 * Own data: the suite inserts 20 000 open rows over 400 dedupe keys under a run-
 * unique source, then ANALYZEs, so the planner has a reason to prefer the index
 * over the backward createdAt scan (no enable_seqscan switch needed). Writes only
 * on a throwaway database (`isThrowawayDbName`), and deletes its own rows.
 * Skips locally without a DB, fails in CI.
 */

const SUITE = 'systemalert-dedupe-index.live';
const INDEX_NAME = 'SystemAlert_dedupeKey_open_idx';
const DB_URL = process.env.DATABASE_URL;
const RUN = Boolean(DB_URL);

if (!RUN) {
  skipOrFailInCi(SUITE, 'DATABASE_URL is not set');
}

function databaseNameOf(url: string): string {
  return decodeURIComponent(new URL(url).pathname.replace(/^\//, ''));
}

if (RUN && !isThrowawayDbName(databaseNameOf(DB_URL as string))) {
  throw new Error(
    `${SUITE}: refusing to write on database "${databaseNameOf(DB_URL as string)}": not a test or isolated-gate database ` +
      '(the shared dev database is "fabrika"). Point DATABASE_URL at `fabrika_test_ng<number>`.',
  );
}

const RUN_ID = `ng562${Date.now().toString(36)}`;
const SOURCE = `${RUN_ID}-src`;
const NEW_KEY = `${RUN_ID}-not-seen-before`;
const ROWS = 20_000;
const KEYS = 400;

interface CapturedQuery {
  sql: string;
  params: string;
}

/** A Prisma client wired like createDbClient (same adapter, same unnamed statements), plus query events. */
function capturingClient(captured: CapturedQuery[]): PrismaClient {
  const pool = new pg.Pool({ connectionString: DB_URL });
  const client = new PrismaClient({
    adapter: new PrismaPg(pool),
    log: [{ emit: 'event', level: 'query' }],
  });
  client.$on('query', (event: Prisma.QueryEvent) => {
    captured.push({ sql: event.query, params: event.params });
  });
  return client;
}

/** Every node of an EXPLAIN (FORMAT JSON) plan, depth first. */
function planNodes(node: Record<string, unknown>): Array<Record<string, unknown>> {
  const children = Array.isArray(node.Plans) ? (node.Plans as Array<Record<string, unknown>>) : [];
  return [node, ...children.flatMap(planNodes)];
}

describe.skipIf(!RUN)('SystemAlert dedupe lookup uses SystemAlert_dedupeKey_open_idx (NG-562)', () => {
  let raw: pg.Client;
  const captured: CapturedQuery[] = [];
  let dedupeSql = '';
  let dedupeParams: unknown[] = [];
  let plan: Record<string, unknown> = {};

  beforeAll(async () => {
    raw = new pg.Client({ connectionString: DB_URL });
    await raw.connect();
    await prisma.$executeRawUnsafe(
      `INSERT INTO "SystemAlert" (id, level, source, message, meta, "createdAt")
       SELECT $1::text || g, 'warn', $2::text, 'bulk',
              jsonb_build_object('alertDedupeKey', $1::text || 'key-' || (g % ${KEYS})),
              now() - (g || ' seconds')::interval
         FROM generate_series(1, ${ROWS}) AS g`,
      RUN_ID,
      SOURCE,
    );
    await prisma.$executeRawUnsafe('ANALYZE "SystemAlert"');
  }, 120_000);

  afterAll(async () => {
    await prisma.$executeRawUnsafe('DELETE FROM "SystemAlert" WHERE source = $1', SOURCE);
    await raw?.end();
  });

  it('captures the dedupe SELECT that Prisma actually sends for a new dedupe key', async () => {
    const client = capturingClient(captured);
    try {
      const result = await recordAlert(
        { level: 'warn', source: SOURCE, message: 'ng562 probe', dedupeKey: NEW_KEY },
        { client: client as unknown as AlertDbClient },
      );
      expect(result.status).toBe('recorded');
    } finally {
      await client.$disconnect();
    }

    const lookups = captured.filter(
      (q) => /^SELECT/.test(q.sql) && q.sql.includes('"SystemAlert"') && q.sql.includes('"resolvedAt" IS NULL'),
    );
    expect(lookups, 'exactly one dedupe lookup SELECT').toHaveLength(1);
    const lookup = lookups[0] as CapturedQuery;
    dedupeSql = lookup.sql;
    dedupeParams = JSON.parse(lookup.params) as unknown[];

    // The shape the index expression depends on: meta #> ARRAY[$n]::text[], cast to jsonb, equal to a jsonb parameter.
    // Prisma renders it without spaces: ("meta"#>ARRAY[$3]::text[])::jsonb::jsonb = $4 (whitespace tolerant here).
    expect(dedupeSql).toMatch(/"meta"\s*#>\s*ARRAY\[\$\d+\]::text\[\]\s*\)::jsonb::jsonb\s*=\s*\$\d+/);
    // The jsonb parameter carries the key as JSON text: "<key>".
    expect(dedupeParams).toContain(JSON.stringify(NEW_KEY));
  });

  it('plans the captured dedupe lookup with SystemAlert_dedupeKey_open_idx', async () => {
    expect(dedupeSql, 'captured SQL from the previous test').not.toBe('');

    // Unnamed statement (no `name`), as @prisma/adapter-pg sends it: the planner sees the values.
    const res = await raw.query(`EXPLAIN (FORMAT JSON) ${dedupeSql}`, dedupeParams as unknown[]);
    const root = (res.rows[0] as Record<string, unknown>)['QUERY PLAN'] as Array<{ Plan: Record<string, unknown> }>;
    plan = root[0]?.Plan ?? {};
    // NG562_PRINT_PLAN=1 prints the plan for a report; off by default.
    if (process.env.NG562_PRINT_PLAN === '1') process.stdout.write(`PLAN ${JSON.stringify(plan)}\n`);

    const indexNames = planNodes(plan)
      .map((n) => n['Index Name'])
      .filter((v): v is string => typeof v === 'string');
    // Sanity: the plan is for this table, not a stray query.
    expect(JSON.stringify(plan)).toContain('SystemAlert');
    expect(indexNames, `plan:\n${JSON.stringify(plan, null, 2)}`).toContain(INDEX_NAME);
  });
});
