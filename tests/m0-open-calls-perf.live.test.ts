/**
 * NG-648 — GET /api/m0/open-calls under load, over real HTTP, against the isolated database.
 *
 * `.live`: needs DATABASE_URL and DATABASE_URL_RLS_TEST (`pnpm db:setup`). The 1064 open calls are the
 * unique rows of the 27.12.2026 SEDIA snapshot (scripts/m0-measure/fixtures), written as OPEN topics with a
 * deadline in 2027 so the production loader returns all of them. The session, the tenant and the module
 * gate are stubbed as in m0-open-calls.live.test.ts; the route, the service, the loader, withTenant and RLS
 * are real.
 *
 * What it measures, per run (5 runs, a new user each run so the per-user request limit is not part of it):
 *   - db_ms: the loader alone (loadOpenCalls) and score_ms: scoreOpenCalls alone, on the same rows;
 *   - a1_ms: the first page (cold request); a2_ms: the next page, sent while a second, cheap request is in flight;
 *   - b_ms: that second request (`?page=abc`, answered with 400 before any call is read);
 *   - loop_max_ms / loop_p99_ms: the event loop delay of the process while the two pages were served.
 * With NG648_LABEL=<name> it also writes scripts/m0-measure/results-ng648/live-<name>.json (no file otherwise).
 */
import http from 'node:http';
import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { AddressInfo } from 'node:net';
import { monitorEventLoopDelay, performance } from 'node:perf_hooks';
import { afterAll, beforeAll, describe, expect, test, vi } from 'vitest';
import { NextRequest } from 'next/server';
import type { PrismaClient } from '@prisma/client';
import { createDbClient } from '@/lib/db';
import { envValue } from './helpers/dotenv';
import { assertRlsSubjectRole, requireRlsTestUrl, skipOrFailInCi } from './helpers/live-db-role';
import { presentIds } from './helpers/teardown-guard';

const SUITE = 'm0-open-calls-perf.live';
const RLS_URL = envValue('DATABASE_URL_RLS_TEST');
const ADMIN_URL = envValue('DATABASE_URL');
const RUN = `ng648p-${Date.now().toString(36)}`;
const PROGRAMME = `${RUN}-PROG`;
const RUNS = 5;
const FUTURE = '2027-09-01T15:00:00.000Z';
const LABEL = process.env.NG648_LABEL ?? '';

const ctx = vi.hoisted(() => ({ tenantId: '', userId: '' }));

vi.mock('@/lib/db', async (importOriginal) => {
  const real = await importOriginal<typeof import('@/lib/db')>();
  const { envValue: readEnv } = await import('./helpers/dotenv');
  const url = readEnv('DATABASE_URL_RLS_TEST');
  if (!url) return real;
  const client = real.createDbClient(url);
  return {
    ...real,
    prisma: client,
    withTenant: <T,>(tenantId: string, cb: Parameters<typeof real.withTenant<T>>[1]) =>
      real.withTenantOn(client, tenantId, cb),
  };
});

vi.mock('@/lib/tenant', async (importOriginal) => {
  const real = await importOriginal<typeof import('@/lib/tenant')>();
  return {
    ...real,
    requireTenantApi: async () => ({
      ok: true,
      scope: { tenantId: ctx.tenantId, userId: ctx.userId, role: 'MEMBER' },
    }),
  };
});

vi.mock('@/lib/modules/access', async (importOriginal) => {
  const real = await importOriginal<typeof import('@/lib/modules/access')>();
  return {
    ...real,
    assertModuleAccess: async (moduleId: string) => ({ moduleId }),
  };
});

interface SnapshotTopic {
  identifier: string;
  title: string;
  keywords: unknown[];
  description?: string | null;
  eligibility?: Record<string, unknown> | null;
  trl?: number | null;
  callTitle?: string;
}

let rls: PrismaClient | undefined;
let admin: PrismaClient | undefined;
let server: http.Server | undefined;
let base = '';
let ready = false;
let dbConnected = false;
let skipReason = '';
let tenantId = '';
let topicCount = 0;

async function seedTenant(): Promise<string> {
  const profiles = JSON.parse(
    readFileSync(join(dirname(fileURLToPath(import.meta.url)), '../scripts/m0-measure/profiles.json'), 'utf8'),
  ) as { profiles: Array<{ id: string; country: string; orgType: string; trlRange: [number, number]; keywords: { tr: string[] } }> };
  const p1 = profiles.profiles.find((p) => p.id === 'P1-universite');
  if (!p1) throw new Error('P1-universite profile missing from scripts/m0-measure/profiles.json');
  const t = await admin!.tenant.create({
    data: { name: `${RUN} tenant`, slug: `${RUN}-tenant`, country: p1.country, kind: 'ORGANIZATION', orgType: p1.orgType as never },
    select: { id: true },
  });
  // NG-629: a paid plan, so the list carries every reason (a free plan's rows are locked until opened).
  await admin!.subscription.create({ data: { tenantId: t.id, planId: 'pro', status: 'ACTIVE' } });
  await admin!.tenantProfile.create({
    data: {
      tenantId: t.id,
      capabilities: `${RUN} capabilities`,
      keywords: p1.keywords.tr,
      naceCodes: [],
      trlRange: [p1.trlRange[0], p1.trlRange[1]],
      preferredRoles: [],
    },
  });
  return t.id;
}

async function seedCalls(): Promise<void> {
  const snapshot = JSON.parse(
    readFileSync(join(dirname(fileURLToPath(import.meta.url)), '../scripts/m0-measure/fixtures/sedia-open-full-2026-12-27.json'), 'utf8'),
  ) as { topics: SnapshotTopic[] };
  const unique = [...new Map(snapshot.topics.map((t) => [t.identifier, t])).values()];
  await admin!.programme.upsert({
    where: { id: PROGRAMME },
    update: {},
    create: { id: PROGRAMME, name: `${RUN} programme`, sourceKey: `${RUN}-src` },
  });
  await admin!.call.createMany({
    data: unique.map((t, i) => ({
      id: `${RUN}-c${i}`,
      programmeId: PROGRAMME,
      callIdentifier: `${RUN}-C${i}`,
      title: t.callTitle ?? `${RUN} call ${i}`,
    })),
  });
  await admin!.topic.createMany({
    data: unique.map((t, i) => ({
      id: `${RUN}-t${i}`,
      callId: `${RUN}-c${i}`,
      identifier: `${RUN}-${t.identifier}`,
      title: t.title,
      status: 'OPEN' as const,
      keywords: t.keywords.filter((k): k is string => typeof k === 'string'),
      description: t.description ?? null,
      eligibility: (t.eligibility ?? {}) as object,
      trl: t.trl ?? null,
      deadlines: [{ stage: 1, at: FUTURE, tz: 'Europe/Brussels' }],
      nextDeadlineAt: new Date(FUTURE),
    })),
  });
  topicCount = unique.length;
}

function handle(req: http.IncomingMessage, res: http.ServerResponse) {
  import('@/app/api/m0/open-calls/route').then(async ({ GET }) => {
    const url = new URL(req.url ?? '/', 'http://127.0.0.1');
    const response = await GET(new NextRequest(url, { method: req.method ?? 'GET' }));
    res.writeHead(response.status, {
      'content-type': response.headers.get('content-type') ?? 'application/json',
      ...(response.headers.get('retry-after') ? { 'retry-after': response.headers.get('retry-after') as string } : {}),
    });
    res.end(await response.text());
  }).catch((e: unknown) => {
    res.writeHead(500, { 'content-type': 'text/plain' });
    res.end(String(e));
  });
}

async function getJson(query: string) {
  const res = await fetch(`${base}/api/m0/open-calls${query}`);
  return { status: res.status, body: (await res.json()) as Record<string, unknown> };
}

const median = (xs: number[]) => {
  const s = [...xs].sort((a, b) => a - b);
  return s[Math.floor(s.length / 2)] ?? NaN;
};

beforeAll(async () => {
  const rlsUrl = requireRlsTestUrl(RLS_URL, SUITE);
  if (!ADMIN_URL) skipOrFailInCi(SUITE, 'DATABASE_URL is not set');
  if (!rlsUrl || !ADMIN_URL) {
    skipReason = 'DATABASE_URL_RLS_TEST / DATABASE_URL not set. Run `pnpm db:setup`.';
    return;
  }
  rls = createDbClient(rlsUrl);
  admin = createDbClient(ADMIN_URL);
  try {
    await rls.$connect();
    await assertRlsSubjectRole(rls, SUITE);
    dbConnected = true;
  } catch (e) {
    skipReason = `database unavailable: ${e instanceof Error ? e.message : String(e)}`;
    skipOrFailInCi(SUITE, skipReason);
    return;
  }
  tenantId = await seedTenant();
  await seedCalls();
  server = http.createServer(handle);
  await new Promise<void>((resolve) => server!.listen(0, '127.0.0.1', () => resolve()));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  ready = true;
});

afterAll(async () => {
  await new Promise<void>((resolve) => (server ? server.close(() => resolve()) : resolve()));
  if (dbConnected && admin) {
    await admin.topic.deleteMany({ where: { identifier: { startsWith: RUN } } });
    await admin.call.deleteMany({ where: { callIdentifier: { startsWith: RUN } } });
    await admin.programme.deleteMany({ where: { id: PROGRAMME } });
    await admin.tenant.deleteMany({ where: { id: { in: presentIds([tenantId]) } } });
  }
  await rls?.$disconnect();
  await admin?.$disconnect();
});

describe('GET /api/m0/open-calls under load (live, real HTTP, NG-648)', () => {
  test('1000+ open calls: per-run timings, a second request during a page, event loop delay', async () => {
    if (!ready) {
      expect(skipReason).not.toBe('');
      return;
    }
    expect(topicCount).toBeGreaterThanOrEqual(1000);
    const { loadOpenCalls, loadTenantProfile } = await import('@/modules/m0/server/call-fit-data');
    const { profileGate, scoreOpenCalls } = await import('@/modules/m0/server/call-fit');

    const runs: Array<Record<string, number | string>> = [];
    for (let r = 1; r <= RUNS; r++) {
      ctx.tenantId = tenantId;
      ctx.userId = `${RUN}-u${r}`;

      // Split of one request: the loader, then the scorer, on the same rows.
      const t0 = performance.now();
      const calls = await loadOpenCalls(new Date());
      const dbMs = performance.now() - t0;
      const gate = profileGate(await loadTenantProfile(tenantId));
      if (!gate.ok) throw new Error(`profile not ready: ${gate.status}`);
      const t1 = performance.now();
      const scored = scoreOpenCalls(gate.profile, calls, new Date().toISOString());
      const scoreMs = performance.now() - t1;
      // NG-648 N-2: the stability check looks at this run's own rows only. Their scores depend on the call
      // alone, so they match in every run whatever the other suites write in between.
      const ownScored = scored.items
        .filter((i) => i.identifier.startsWith(RUN))
        .map((i) => [i.identifier, i.score, i.status, i.recommended, i.countedCriteria]);
      const ownScoredSha256 = createHash('sha256').update(JSON.stringify(ownScored)).digest('hex');

      // Two pages over HTTP. The second page is sent together with a cheap request.
      const monitor = monitorEventLoopDelay({ resolution: 1 });
      monitor.enable();
      const t2 = performance.now();
      const first = await getJson('?page=1&pageSize=20');
      const a1 = performance.now() - t2;

      const t3 = performance.now();
      const pagePromise = getJson('?page=2&pageSize=20');
      const tb = performance.now();
      const cheap = getJson('?page=abc');
      const [second, cheapRes] = await Promise.all([pagePromise, cheap]);
      const a2 = performance.now() - t3;
      const b = performance.now() - tb;
      monitor.disable();

      expect(first.status).toBe(200);
      expect(second.status).toBe(200);
      expect(cheapRes.status).toBe(400);
      // The catalogue is shared with the other live suites, which insert and delete their own OPEN topics while
      // this run reads. So: this run's rows must all be in the loaded list (counted by their RUN prefix, not by the
      // catalogue size), and the HTTP total can only be at least that many.
      const ownRows = calls.filter((c) => c.identifier.startsWith(RUN)).length;
      expect(ownRows).toBe(topicCount);
      const total = first.body.total as number;
      expect(total).toBeGreaterThanOrEqual(topicCount);
      const page2Total = second.body.total as number;
      const pageHash = createHash('sha256')
        .update(JSON.stringify(second.body.items))
        .digest('hex');

      runs.push({
        run: r,
        db_ms: Math.round(dbMs),
        score_ms: Math.round(scoreMs),
        scored_items: scored.items.length,
        a1_ms: Math.round(a1),
        a2_ms: Math.round(a2),
        b_ms: Math.round(b),
        loop_max_ms: Math.round(monitor.max / 1e6),
        loop_p99_ms: Math.round(monitor.percentile(99) / 1e6),
        total,
        page2_total: page2Total,
        own_rows: ownRows,
        totalPages: first.body.totalPages as number,
        recommendedCount: first.body.recommendedCount as number,
        page2_sha256: pageHash,
        own_scored_sha256: ownScoredSha256,
        own_scored_count: ownScored.length,
      });
    }

    const summary = {
      calls: topicCount,
      runs: RUNS,
      median: {
        db_ms: median(runs.map((x) => Number(x.db_ms))),
        score_ms: median(runs.map((x) => Number(x.score_ms))),
        a1_ms: median(runs.map((x) => Number(x.a1_ms))),
        a2_ms: median(runs.map((x) => Number(x.a2_ms))),
        b_ms: median(runs.map((x) => Number(x.b_ms))),
        loop_max_ms: median(runs.map((x) => Number(x.loop_max_ms))),
      },
      worst: {
        loop_max_ms: Math.max(...runs.map((x) => Number(x.loop_max_ms))),
        b_ms: Math.max(...runs.map((x) => Number(x.b_ms))),
      },
      distinct_page2_hashes: new Set(runs.map((x) => x.page2_sha256)).size,
      snapshots: new Set(runs.map((x) => `${x.total}/${x.page2_total}`)).size,
    };
    console.log(`NG648_PERF ${JSON.stringify(summary)}`);
    if (LABEL) {
      const dir = join(dirname(fileURLToPath(import.meta.url)), '../scripts/m0-measure/results-ng648');
      mkdirSync(dir, { recursive: true });
      writeFileSync(join(dir, `live-${LABEL}.json`), JSON.stringify({ label: LABEL, summary, runs }, null, 2));
    }
    // Stable input, stable output: this run's own rows score the same in every run. The HTTP page 2 is not compared:
    // it moves with the catalogue the other suites write to, so a check on it can be red without any fault here.
    expect(runs).toHaveLength(RUNS);
    for (const x of runs) expect(x.own_scored_count).toBe(topicCount);
    expect(new Set(runs.map((x) => x.own_scored_sha256)).size).toBe(1);
  }, 600_000);
});
