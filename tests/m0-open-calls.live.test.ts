/**
 * NG-628 Faz B — GET /api/m0/open-calls over real HTTP against the isolated database.
 *
 * `.live`: needs the NG-628 Postgres (DATABASE_URL, DATABASE_URL_RLS_TEST from `pnpm db:setup`).
 * Data is read as the RLS role (`fabrika_app`, NOBYPASSRLS), so the two-tenant isolation claims hold
 * by the database, not by the test. The session and the module gate are stubbed, because this worktree
 * has no login and M0 is "Yakında"; everything else (route, service, loader, withTenant, RLS) is real.
 * Requests go through a loopback Node HTTP server that hands each request to the route's GET handler.
 */
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, beforeEach, describe, expect, test, vi } from 'vitest';
import { NextRequest } from 'next/server';
import type { PrismaClient } from '@prisma/client';
import { createDbClient } from '@/lib/db';
import { envValue } from './helpers/dotenv';
import { assertRlsSubjectRole, requireRlsTestUrl, skipOrFailInCi } from './helpers/live-db-role';
import { presentIds } from './helpers/teardown-guard';
import { describeTriples, stableAround } from './helpers/stable-around';

const SUITE = 'm0-open-calls.live';
const RLS_URL = envValue('DATABASE_URL_RLS_TEST');
const ADMIN_URL = envValue('DATABASE_URL');
const RUN = `ng628-${Date.now().toString(36)}`;
const PROGRAMME = 'NG628-PROG';

/** The per-request identity and module state, set by each test before it calls the server. */
const ctx = vi.hoisted(() => ({ tenantId: '', role: 'MEMBER', moduleOpen: true, userSuffix: 'user' }));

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
      scope: { tenantId: ctx.tenantId, userId: `${RUN}-${ctx.userSuffix}`, role: ctx.role },
    }),
  };
});

vi.mock('@/lib/modules/access', async (importOriginal) => {
  const real = await importOriginal<typeof import('@/lib/modules/access')>();
  return {
    ...real,
    assertModuleAccess: async (moduleId: string) => {
      if (!ctx.moduleOpen) throw new real.ModuleAccessError('M0', 'OFF', 'MODULE_OFF');
      return { moduleId };
    },
  };
});

let rls: PrismaClient | undefined;
let admin: PrismaClient | undefined;
let server: http.Server | undefined;
let base = '';
let ready = false;
/** NG-634 D1: set only once the database accepted the connection; cleanup runs on this, not on the client's existence. */
let dbConnected = false;
let skipReason = '';

const ids = { a: '', b: '', noProfile: '', incomplete: '' };

const future = '2027-09-01T17:00:00.000Z';
const past = '2024-01-01T17:00:00.000Z';

async function seedTenant(tag: string, country: string, profile: { keywords: string[]; trlRange: number[] } | null) {
  const t = await admin!.tenant.create({
    data: { name: `${RUN} ${tag}`, slug: `${RUN}-${tag}`, country, kind: 'ORGANIZATION', orgType: 'SME' },
    select: { id: true },
  });
  // NG-629: a paid plan, so the list carries every reason (a free plan's rows are locked until opened).
  await admin!.subscription.create({ data: { tenantId: t.id, planId: 'pro', status: 'ACTIVE' } });
  if (profile) {
    await admin!.tenantProfile.create({
      data: {
        tenantId: t.id,
        capabilities: `${RUN} ${tag}`,
        keywords: profile.keywords,
        naceCodes: [],
        trlRange: profile.trlRange,
        preferredRoles: [],
      },
    });
  }
  return t.id;
}

async function seedCalls(): Promise<void> {
  await admin!.programme.upsert({
    where: { id: PROGRAMME },
    update: {},
    create: { id: PROGRAMME, name: `${RUN} programme`, sourceKey: `${RUN}-src` },
  });
  const call = await admin!.call.create({
    data: { programmeId: PROGRAMME, callIdentifier: `${RUN}-CALL`, title: `${RUN} call` },
    select: { id: true },
  });
  const topic = (identifier: string, title: string, o: {
    status?: 'OPEN' | 'CLOSED';
    countries?: string[];
    excluded?: string[];
    trl?: number | null;
    next?: string;
    tz?: string;
  }) =>
    admin!.topic.create({
      data: {
        callId: call.id,
        identifier,
        title,
        status: o.status ?? 'OPEN',
        keywords: [],
        eligibility: { eligibleCountries: o.countries ?? ['TR'], countriesExcluded: o.excluded ?? [] },
        trl: o.trl === undefined ? 5 : o.trl,
        deadlines: [{ stage: 1, at: o.next ?? future, tz: o.tz ?? 'Europe/Brussels' }],
        nextDeadlineAt: new Date(o.next ?? future),
      },
    });
  const jobs: Array<Promise<unknown>> = [];
  for (let i = 0; i < 12; i++) jobs.push(topic(`${RUN}-T${i}`, `Sustainable tourism pathway ${i}`, {}));
  for (let i = 0; i < 8; i++) jobs.push(topic(`${RUN}-D${i}`, `Disaster management pathway ${i}`, {}));
  for (let i = 0; i < 3; i++) jobs.push(topic(`${RUN}-X${i}`, `Tourism in Germany ${i}`, { countries: ['DE'] }));
  for (let i = 0; i < 2; i++) jobs.push(topic(`${RUN}-U${i}`, `Tourism heritage ${i}`, { trl: null }));
  // NG-634 O-1: listed for TR, but TR is on the exclusion list: blocked, never recommended.
  jobs.push(topic(`${RUN}-E0`, 'Tourism excluded for Turkey', { excluded: ['TR'] }));
  // NG-634 O-2: a Turkish agency's deadline keeps its own timezone in the answer (not the Brussels default).
  jobs.push(topic(`${RUN}-I0`, 'Tourism Turkish agency call', { tz: 'Europe/Istanbul' }));
  jobs.push(topic(`${RUN}-C0`, 'Tourism closed call', { status: 'CLOSED' }));
  jobs.push(topic(`${RUN}-P0`, 'Tourism expired call', { next: past }));
  await Promise.all(jobs);
}

function handle(req: http.IncomingMessage, res: http.ServerResponse) {
  // Loopback only: the route handler is the real one; NextRequest is built from the raw URL.
  import('@/app/api/m0/open-calls/route').then(async ({ GET }) => {
    const url = new URL(req.url ?? '/', 'http://127.0.0.1');
    const response = await GET(new NextRequest(url, { method: req.method ?? 'GET' }));
    // Every header the route set (Retry-After on 429 included); content-length is recomputed for the re-read body.
    const headers: Record<string, string> = {};
    response.headers.forEach((value, key) => {
      if (key !== 'content-length') headers[key] = value;
    });
    res.writeHead(response.status, headers);
    res.end(await response.text());
  }).catch((e: unknown) => {
    res.writeHead(500, { 'content-type': 'text/plain' });
    res.end(String(e));
  });
}

interface Item {
  identifier: string;
  status: string;
  recommended: boolean;
  score: number | null;
  unknownCriteria: string[];
  missingInfo: string[];
  countedCriteria: string[];
  deadlineTz: string;
}

async function getJson(tenantId: string, query = '') {
  ctx.tenantId = tenantId;
  const res = await fetch(`${base}/api/m0/open-calls${query}`);
  return { status: res.status, body: (await res.json()) as Record<string, unknown> };
}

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
  ids.a = await seedTenant('a', 'TR', { keywords: ['turizm', 'zeytinyağı'], trlRange: [4, 7] });
  ids.b = await seedTenant('b', 'TR', { keywords: ['afet yönetimi'], trlRange: [4, 7] });
  ids.noProfile = await seedTenant('np', 'TR', null);
  ids.incomplete = await seedTenant('inc', '', { keywords: ['turizm'], trlRange: [] });
  await seedCalls();
  server = http.createServer(handle);
  await new Promise<void>((resolve) => server!.listen(0, '127.0.0.1', () => resolve()));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  ready = true;
});

afterAll(async () => {
  await new Promise<void>((resolve) => (server ? server.close(() => resolve()) : resolve()));
  // Topics are shared (no tenantId): remove this run's rows so other specs that
  // read "the first OPEN topics" (e.g. ng582 pipeline suggestions) do not see them.
  // Ö-4: the tenants this run created go too (their profiles cascade). A setup that failed half way
  // still gets its rows removed: presentIds drops the ids never assigned, and an empty list matches nothing.
  if (dbConnected && admin) {
    await admin.topic.deleteMany({ where: { identifier: { startsWith: RUN } } });
    await admin.call.deleteMany({ where: { callIdentifier: `${RUN}-CALL` } });
    await admin.programme.deleteMany({ where: { id: PROGRAMME } });
    await admin.tenant.deleteMany({ where: { id: { in: presentIds([ids.a, ids.b, ids.noProfile, ids.incomplete]) } } });
  }
  await rls?.$disconnect();
  await admin?.$disconnect();
});

const guard = () => {
  if (!ready) return skipReason || 'not ready';
  return false;
};

describe('GET /api/m0/open-calls (live, real HTTP)', () => {
  // NG-648 B-1: the page limit is per user and per minute, and every test here reads the
  // same database as the perf suite. Each test gets a user of its own, so no test inherits
  // the requests of another one (the earlier shared user hit 429 on page 25 of the walk).
  let userSeq = 0;
  beforeEach(() => {
    userSeq += 1;
    ctx.userSuffix = `t${userSeq}`;
  });

  test('module M0 closed → 403 MODULE_OFF and no call read', async () => {
    if (guard()) return;
    ctx.moduleOpen = false;
    try {
      const r = await getJson(ids.a);
      expect(r.status).toBe(403);
      expect(r.body).toMatchObject({ error: 'forbidden', code: 'MODULE_OFF', module: 'M0' });
    } finally {
      ctx.moduleOpen = true;
    }
  });

  test('tenant without a profile → 409 profile_empty', async () => {
    if (guard()) return;
    const r = await getJson(ids.noProfile);
    expect(r.status).toBe(409);
    expect(r.body).toEqual({ error: 'profile_empty' });
  });

  test('profile without country and TRL range → 409 profile_incomplete, both fields listed', async () => {
    if (guard()) return;
    const r = await getJson(ids.incomplete);
    expect(r.status).toBe(409);
    expect(r.body).toEqual({ error: 'profile_incomplete', missing: ['country', 'trlRange'] });
  });

  test('bad paging → 400 with the offending field', async () => {
    if (guard()) return;
    expect(await getJson(ids.a, '?page=abc')).toMatchObject({ status: 400, body: { field: 'page' } });
    expect(await getJson(ids.a, '?pageSize=51')).toMatchObject({ status: 400, body: { field: 'pageSize' } });
    expect(await getJson(ids.a, '?page=2.0')).toMatchObject({ status: 400, body: { field: 'page' } });
  });

  test('tenant A: total matches open calls; recommendations first; pages cover the list once', async () => {
    if (guard()) return;
    // NG-663: the API total and the count below are two reads. Other live suites insert and delete OPEN
    // topics on this shared database, so the count can differ from the total the request saw (`expected 27
    // to be 29`). Count before the request, request, count after: a trial counts only when the count before,
    // the total the request returned, and the count after are all equal (the stableAround helper explains why
    // equal counts alone are not enough: a topic added and removed inside the window leaves them equal). A
    // permanently wrong total disagrees on every trial and fails with the triples listed.
    const countOpen = () =>
      admin!.topic.count({ where: { status: 'OPEN', OR: [{ nextDeadlineAt: null }, { nextDeadlineAt: { gt: new Date() } }] } });
    const settled = await stableAround({
      attempts: 10,
      snapshot: countOpen,
      // Each trial is its own user: the request limit (30 a minute per user) is not the thing under test.
      during: async (attempt) => {
        ctx.userSuffix = `count-${attempt}`;
        return getJson(ids.a, '?page=1&pageSize=10');
      },
      agree: ({ before, during, after }) => during.status === 200 && during.body.total === before && before === after,
      // NG-663 B-2: a trial that is refused although the count was equal before and after is the case the
      // 10-trial rule can hide (an intermittent wrong total passes when a later trial is clean). Logged with its
      // triple, so a green run still shows it; a refused trial with a moving count is normal and not logged.
      rejected: ({ before, during, after }, attempt) => {
        if (before === after) {
          console.warn(`NG-663 B-2: trial ${attempt} refused with before === after=${before}: status=${during.status} total=${String(during.body.total)} (triple: before=${before} during.total=${String(during.body.total)} after=${after})`);
        }
      },
    });
    if (!settled.ok) {
      throw new Error(`NG-663: no trial had the open-call count and the API total agree (10 trials, before/during/after):\n${describeTriples(settled.triples)}`);
    }
    console.warn(`NG-663 B-2: accepted trial ${settled.attempt} of 10`);
    const first = settled.value.during;
    const total = first.body.total as number;
    expect(total).toBe(settled.value.before);
    expect(first.body.recommendedCount).toBeGreaterThanOrEqual(12);
    expect(first.body.unknownKeywords).toEqual(['zeytinyağı']);

    // The open-call catalogue is shared by every live suite on this database, and
    // other suites insert OPEN topics while this one pages through. A walk that sees
    // a different `total` on any page is not one snapshot, so it is taken again.
    // NG-634 Ö-1: each attempt takes its own snapshot: `total` and `totalPages` come from that attempt's
    // page 1, and every later page must report the same `total`. A topic added by another suite and kept
    // is then part of the snapshot; only a change during the walk forces another attempt.
    // NG-648: the page limit is per user and per minute (route.ts, 30 requests). Each attempt walks as a user of its
    // own, so the limit of the requests above does not cut the walk, and it takes pageSize 50 (the maximum): one
    // walk costs totalPages requests, which fits 30 up to 1500 open calls. A 429 here fails the status check below.
    let all: Item[] = [];
    let walkTotal = -1;
    let stable = false;
    // NG-663: the walk is not a rate-limit test (that limit has its own suite). Once the shared catalogue
    // holds more than 25 pages (the perf and concurrency suites insert about 1064 open calls each, and the
    // four files run together), one user would exceed 30 requests a minute and the walk would stop at 429.
    // So each block of 25 pages is read as a user of its own; every request still answers 200 by the same limit.
    const WALK_PAGES_PER_USER = 25;
    for (let attempt = 1; attempt <= 5 && !stable; attempt++) {
      ctx.userSuffix = `walk-${attempt}-0`;
      const head = await getJson(ids.a, '?page=1&pageSize=50');
      expect(head.status, `attempt ${attempt}, page 1`).toBe(200);
      walkTotal = head.body.total as number;
      const pages = head.body.totalPages as number;
      all = [...(head.body.items as Item[])];
      stable = true;
      for (let p = 2; p <= pages; p++) {
        ctx.userSuffix = `walk-${attempt}-${Math.floor((p - 1) / WALK_PAGES_PER_USER)}`;
        const r = await getJson(ids.a, `?page=${p}&pageSize=50`);
        expect(r.status, `attempt ${attempt}, page ${p}`).toBe(200);
        if (r.body.total !== walkTotal) stable = false;
        all.push(...(r.body.items as Item[]));
      }
    }
    expect(stable).toBe(true);
    expect(all).toHaveLength(walkTotal);
    expect(new Set(all.map((i) => i.identifier)).size).toBe(walkTotal);

    const tourism = all.filter((i) => i.identifier.startsWith(`${RUN}-T`));
    expect(tourism).toHaveLength(12);
    expect(tourism.every((i) => i.recommended && i.status === 'scored')).toBe(true);
    const lastRecommended = all.reduce((acc, i, idx) => (i.recommended ? idx : acc), -1);
    const firstNot = all.findIndex((i) => !i.recommended);
    expect(firstNot === -1 || firstNot > lastRecommended).toBe(true);

    const x = all.find((i) => i.identifier === `${RUN}-X0`);
    expect(x?.status).toBe('country_not_eligible');
    expect(x?.recommended).toBe(false);
    const u = all.find((i) => i.identifier === `${RUN}-U0`);
    expect(u?.status).toBe('call_trl_unknown');
    expect(u?.unknownCriteria).toContain('trl');
    // NG-634: an unknown TRL no longer hides a topic match; the answer carries what is missing.
    expect(u?.recommended).toBe(true);
    expect(u?.missingInfo).toContain('call.trl');
    // NG-634 O-1: the exclusion list of the call is read through the rule of the G0 gate.
    const e = all.find((i) => i.identifier === `${RUN}-E0`);
    expect(e).toMatchObject({ status: 'country_not_eligible', recommended: false });
    // NG-634 O-2: the answer carries the timezone of the deadline's own row, not the Brussels default.
    const istanbul = all.find((i) => i.identifier === `${RUN}-I0`);
    expect(istanbul?.deadlineTz).toBe('Europe/Istanbul');
    expect(all.find((i) => i.identifier.startsWith(`${RUN}-C`))).toBeUndefined();
    expect(all.find((i) => i.identifier.startsWith(`${RUN}-P`))).toBeUndefined();
  });

  test('paging is stable: the same page twice gives the same identifiers', async () => {
    if (guard()) return;
    const a = await getJson(ids.a, '?page=2&pageSize=5');
    const b = await getJson(ids.a, '?page=2&pageSize=5');
    const ids1 = (a.body.items as Item[]).map((i) => i.identifier);
    const ids2 = (b.body.items as Item[]).map((i) => i.identifier);
    expect(ids1).toEqual(ids2);
    expect(ids1).toHaveLength(5);
  });

  test('tenant B sees only its own profile and its own recommendations', async () => {
    if (guard()) return;
    const r = await getJson(ids.b, '?page=1&pageSize=50');
    expect(r.status).toBe(200);
    expect(r.body.unknownKeywords).toEqual([]);
    const items = r.body.items as Item[];
    const recommended = items
      .filter((i) => i.recommended && i.identifier.startsWith(`${RUN}-`))
      .map((i) => i.identifier);
    expect(recommended.length).toBeGreaterThan(0);
    expect(recommended.every((id) => id.startsWith(`${RUN}-T`) || id.startsWith(`${RUN}-D`))).toBe(true);
    expect(recommended.some((id) => id.startsWith(`${RUN}-D`))).toBe(true);
  });

  test('no AI and no credit: AiUsageLog and CreditLedger get no rows for these tenants', async () => {
    if (guard()) return;
    const tenants = [ids.a, ids.b, ids.noProfile, ids.incomplete];
    const ai = await admin!.aiUsageLog.count({ where: { tenantId: { in: tenants } } });
    const credit = await admin!.creditLedger.count({ where: { tenantId: { in: tenants } } });
    expect({ ai, credit }).toEqual({ ai: 0, credit: 0 });
  });

  test('rate limit: the 31st page request in a minute → 429 with Retry-After; another user is not affected', async () => {
    if (guard()) return;
    ctx.userSuffix = 'limit-user';
    try {
      for (let i = 1; i <= 30; i += 1) {
        const r = await getJson(ids.a, '?page=1&pageSize=5');
        expect(r.status, `request ${i}`).toBe(200);
      }
      const res = await fetch(`${base}/api/m0/open-calls?page=1&pageSize=5`);
      expect(res.status).toBe(429);
      expect(Number(res.headers.get('retry-after'))).toBeGreaterThan(0);
      expect(await res.json()).toEqual({ success: false, error: 'rate_limited' });

      ctx.userSuffix = 'other-user';
      const other = await getJson(ids.a, '?page=1&pageSize=5');
      expect(other.status).toBe(200);
    } finally {
      ctx.userSuffix = 'user';
    }
  }, 120_000);
});
