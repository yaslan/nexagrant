/**
 * NG-629 — the monthly call-fit check allowance and the M0 doors, over real HTTP on the isolated database.
 *
 * `.live`: needs DATABASE_URL and DATABASE_URL_RLS_TEST (`pnpm db:setup`). Real: requireTenantApi, the module
 * gate, the plan gate, the counter, both routes, withTenant and RLS. Stubbed: the session, and one manifest
 * field. M0 is "Yakında" in the product and stays so (owner decision: M0 opens only with a separate
 * approval), so this suite reads M0's manifest as `beta` to reach the MODULE_OFF and 200 branches; the plan
 * right comes from a grandfathered ModuleState row, not from the catalogue.
 */
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import pg from 'pg';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test, vi } from 'vitest';
import { NextRequest } from 'next/server';
import type { PrismaClient } from '@prisma/client';
import { createDbClient } from '@/lib/db';
import { istanbulMonthStart, istanbulNextMonthStart } from '@/lib/billing/nexagrant/usage';
import { envValue } from './helpers/dotenv';
import { assertRlsSubjectRole, requireRlsTestUrl, skipOrFailInCi } from './helpers/live-db-role';
import { presentIds } from './helpers/teardown-guard';

const SUITE = 'm0-call-fit-check.live';
const RLS_URL = envValue('DATABASE_URL_RLS_TEST');
const ADMIN_URL = envValue('DATABASE_URL');
const RUN = `ng629-${Date.now().toString(36)}`;
const LOADER_APP = 'ng629-loader'; // also in the db mock below, which cannot read this constant

const session = vi.hoisted(() => ({ current: null as null | { user: { id: string }; tenantId: string; role: string; isPlatformAdmin: boolean } }));

vi.mock('@/lib/auth', () => ({ auth: async () => session.current }));

vi.mock('@/modules/m0/manifest', async (importOriginal) => {
  const { m0Manifest } = await importOriginal<typeof import('@/modules/m0/manifest')>();
  return { m0Manifest: { ...m0Manifest, statusBadge: 'beta', planTiers: ['free', 'basic', 'pro', 'ultra'] } };
});

vi.mock('@/lib/db', async (importOriginal) => {
  const real = await importOriginal<typeof import('@/lib/db')>();
  const { envValue: readEnv } = await import('./helpers/dotenv');
  const url = readEnv('DATABASE_URL_RLS_TEST');
  if (!url) return real;
  const client = real.createDbClient(url, { application_name: 'ng629-loader' });
  return {
    ...real,
    prisma: client,
    withTenant: <T,>(tenantId: string, cb: Parameters<typeof real.withTenant<T>>[1]) =>
      real.withTenantOn(client, tenantId, cb),
  };
});

let rls: PrismaClient | undefined;
let admin: PrismaClient | undefined;
let server: http.Server | undefined;
let base = '';
let dbConnected = false;
let ready = false;
let skipReason = '';
const tenants: string[] = [];
let seq = 0;

type Json = Record<string, unknown>;
interface Allowance { limit: number | null; used: number; remaining: number | null; renewsAt: string }
interface Plan { ng?: string; platform?: string }

const topicId = (i: number) => `${RUN}-T${i}`;

/** A tenant with a profile, M0 on, and the given plans; the session becomes its member. */
async function tenantWith(plan: Plan, m0: 'ON' | 'OFF' = 'ON', grandfathered = true): Promise<string> {
  seq += 1;
  const { id } = await admin!.tenant.create({
    data: {
      name: `${RUN} ${seq}`, slug: `${RUN}-${seq}`, country: 'TR', kind: 'ORGANIZATION', orgType: 'SME',
      profile: { create: { capabilities: RUN, keywords: ['turizm'], naceCodes: [], trlRange: [4, 7], preferredRoles: [] } },
      moduleStates: { create: { moduleId: 'M0', status: m0, grandfathered } },
      ...(plan.ng ? { ngSubscription: { create: { planId: plan.ng, status: 'ACTIVE' } } } : {}),
      ...(plan.platform ? { subscription: { create: { planId: plan.platform, status: 'ACTIVE' } } } : {}),
    },
    select: { id: true },
  });
  tenants.push(id);
  session.current = { user: { id: `${RUN}-u${seq}` }, tenantId: id, role: 'TENANT_OWNER', isPlatformAdmin: false };
  return id;
}

async function send(method: 'GET' | 'POST', path: string, body?: unknown) {
  const res = await fetch(`${base}${path}`, { method, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
  return { status: res.status, body: (await res.json()) as Json };
}
const list = () => send('GET', '/api/m0/open-calls?pageSize=50');
const check = (identifier: string) => send('POST', '/api/m0/open-calls/check', { identifier });
const rowsOf = (tenantId: string) => admin!.callFitCheck.count({ where: { tenantId } });

async function handle(req: http.IncomingMessage, res: http.ServerResponse) {
  try {
    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(c as Buffer);
    const url = new URL(req.url ?? '/', 'http://127.0.0.1');
    const init = { method: req.method ?? 'GET', ...(chunks.length ? { body: Buffer.concat(chunks).toString() } : {}) };
    let response: Response;
    if (url.pathname === '/api/m0/open-calls') {
      response = await (await import('@/app/api/m0/open-calls/route')).GET(new NextRequest(url, init));
    } else if (url.pathname === '/api/m0/open-calls/check') {
      response = await (await import('@/app/api/m0/open-calls/check/route')).POST(new NextRequest(url, init));
    } else {
      const identifier = decodeURIComponent(url.pathname.split('/')[3] ?? '');
      const { POST } = await import('@/app/api/topics/[identifier]/summary/route');
      response = await POST(new NextRequest(url, init), { params: Promise.resolve({ identifier }) });
    }
    res.writeHead(response.status, { 'content-type': 'application/json' });
    res.end(await response.text());
  } catch (e) {
    res.writeHead(500, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ crash: e instanceof Error ? e.stack : String(e) }));
  }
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
  await admin.programme.create({ data: { id: `${RUN}-PROG`, name: RUN, sourceKey: `${RUN}-src` } });
  const call = await admin.call.create({
    data: { programmeId: `${RUN}-PROG`, callIdentifier: `${RUN}-CALL`, title: `${RUN} call` },
    select: { id: true },
  });
  await admin.topic.createMany({
    data: Array.from({ length: 12 }, (_, i) => ({
      callId: call.id,
      identifier: topicId(i),
      title: `Sustainable tourism ${i}`,
      status: i === 11 ? ('CLOSED' as const) : ('OPEN' as const),
      keywords: [],
      eligibility: { eligibleCountries: ['TR'], countriesExcluded: [] },
      trl: 5,
      deadlines: [{ stage: 1, at: '2028-09-01T17:00:00.000Z', tz: 'Europe/Brussels' }],
      nextDeadlineAt: new Date('2028-09-01T17:00:00.000Z'),
    })),
  });
  server = http.createServer((req, res) => void handle(req, res));
  await new Promise<void>((resolve) => server!.listen(0, '127.0.0.1', () => resolve()));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  ready = true;
});

afterAll(async () => {
  await new Promise<void>((resolve) => (server ? server.close(() => resolve()) : resolve()));
  if (dbConnected && admin) {
    await admin.topic.deleteMany({ where: { identifier: { startsWith: RUN } } });
    await admin.call.deleteMany({ where: { callIdentifier: { startsWith: RUN } } });
    await admin.programme.deleteMany({ where: { id: { startsWith: RUN } } });
    await admin.tenant.deleteMany({ where: { id: { in: presentIds(tenants) } } });
  }
  await rls?.$disconnect();
  await admin?.$disconnect();
});

describe('call-fit checks (live, real HTTP, real gates; M0 read as beta by the test only)', () => {
  beforeEach((ctx) => {
    if (!ready) ctx.skip(skipReason);
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  test('free plan: three calls open, the fourth is refused, the same call again is free', async () => {
    const t = await tenantWith({ ng: 'ng-free' });
    const renewsAt = istanbulNextMonthStart(new Date()).toISOString();
    for (let i = 0; i < 3; i++) {
      const r = await check(topicId(i));
      expect(r.status).toBe(200);
      expect(r.body).toMatchObject({ charged: true, allowance: { limit: 3, used: i + 1, remaining: 2 - i, renewsAt } });
      expect(r.body.item).toMatchObject({ identifier: topicId(i), locked: false, status: 'scored' });
    }
    const fourth = await check(topicId(3));
    console.log('FOURTH_CHECK', fourth.status, JSON.stringify(fourth.body));
    expect(fourth.status).toBe(403);
    expect(fourth.body).toEqual({
      error: 'Forbidden', code: 'NG_PLAN_LIMIT_REACHED', feature: 'eligibility_check',
      allowance: { limit: 3, used: 3, remaining: 0, renewsAt },
    });
    const again = await check(topicId(0));
    console.log('SAME_CALL_AGAIN', again.status, JSON.stringify({ charged: again.body.charged, allowance: again.body.allowance }));
    expect(again).toMatchObject({ status: 200, body: { charged: false, allowance: { used: 3, remaining: 0 } } });
    expect(await rowsOf(t)).toBe(3);
  });

  test('ten calls at once: exactly three pass; one call ten times at once: one check', async () => {
    const t = await tenantWith({ ng: 'ng-free' });
    const ten = await Promise.all(Array.from({ length: 10 }, (_, i) => check(topicId(i))));
    const count = (s: number) => ten.filter((r) => r.status === s).length;
    console.log('TEN_AT_ONCE', JSON.stringify({ ok: count(200), refused: count(403), rows: await rowsOf(t) }));
    expect([count(200), count(403), await rowsOf(t)]).toEqual([3, 7, 3]);

    const u = await tenantWith({ ng: 'ng-free' });
    const same = await Promise.all(Array.from({ length: 10 }, () => check(topicId(0))));
    const charged = same.filter((r) => r.body.charged === true).length;
    console.log('SAME_CALL_TEN_AT_ONCE', JSON.stringify({ ok: same.filter((r) => r.status === 200).length, charged, rows: await rowsOf(u) }));
    expect([same.every((r) => r.status === 200), charged, await rowsOf(u)]).toEqual([true, 1, 1]);
  });

  test('the month turns at 00:00 Istanbul: refused one millisecond before, a full allowance after', async () => {
    const t = await tenantWith({ ng: 'ng-free' });
    const turn = istanbulNextMonthStart(new Date());
    vi.useFakeTimers({ toFake: ['Date'], now: turn.getTime() - 60_000 });
    for (let i = 0; i < 3; i++) expect((await check(topicId(i))).status).toBe(200);
    vi.setSystemTime(turn.getTime() - 1);
    const before = await check(topicId(3));
    vi.setSystemTime(turn);
    const after = await check(topicId(3));
    const old = await check(topicId(0));
    console.log('MONTH_TURN', JSON.stringify({ turn, before: [before.status, before.body.allowance], after: [after.status, after.body.allowance], oldCallNewMonth: [old.status, old.body.charged] }));
    expect(before.status).toBe(403);
    expect(after).toMatchObject({ status: 200, body: { charged: true, allowance: { used: 1, remaining: 2 } } });
    expect(old).toMatchObject({ status: 200, body: { charged: true, allowance: { used: 2 } } });
    expect(await admin!.callFitCheck.count({ where: { tenantId: t, monthStart: istanbulMonthStart(turn) } })).toBe(2);
  });

  test.each<[string, Plan, number | null]>([
    ['ng-free', { ng: 'ng-free' }, 3],
    ['ng-basic', { ng: 'ng-basic' }, null],
    ['ng-pro', { ng: 'ng-pro' }, null],
    ['ng-enterprise', { ng: 'ng-enterprise' }, null],
    ['no plan row at all', {}, 3],
    ['platform free, no NexaGrant row', { platform: 'free' }, 3],
    ['platform basic, no NexaGrant row', { platform: 'basic' }, null],
    ['ng-free (trial over) + platform free', { ng: 'ng-free', platform: 'free' }, 3],
    ['ng-free (trial over) + platform basic', { ng: 'ng-free', platform: 'basic' }, null],
    ['ng-free (trial over) + platform pro', { ng: 'ng-free', platform: 'pro' }, null],
    ['ng-free (trial over) + platform ultra', { ng: 'ng-free', platform: 'ultra' }, null],
    ['ng-free (trial over) + platform tto-edition', { ng: 'ng-free', platform: 'tto-edition' }, null],
  ])('allowance per plan: %s', async (name, plan, limit) => {
    const t = await tenantWith(plan);
    const l = await list();
    expect(l.status).toBe(200);
    const allowance = l.body.allowance as Allowance;
    const four = [];
    for (let i = 0; i < 4; i++) four.push((await check(topicId(i))).status);
    console.log('PLAN_ALLOWANCE', JSON.stringify({ plan: name, limit: allowance.limit, list: l.status, checks: four, rows: await rowsOf(t) }));
    expect(allowance.limit).toBe(limit);
    expect(four).toEqual([200, 200, 200, limit === null ? 200 : 403]);
    expect(await rowsOf(t)).toBe(limit === null ? 0 : 3);
    const own = (l.body.items as Json[]).filter((i) => String(i.identifier).startsWith(RUN));
    expect(own.length).toBeGreaterThan(0);
    expect(own.every((i) => i.locked === (limit !== null))).toBe(true);
  });

  test('a locked row carries no verdict, score or reason; opening it unlocks it in the list; reading is free', async () => {
    const t = await tenantWith({ ng: 'ng-free' });
    const mine = async () => ((await list()).body.items as Json[]).find((i) => i.identifier === topicId(0));
    const locked = await mine();
    expect(Object.keys(locked!).sort()).toEqual(['deadline', 'deadlineTz', 'identifier', 'locked', 'missingInfo', 'recommended', 'title']);
    expect(await rowsOf(t)).toBe(0);
    await check(topicId(0));
    expect(await mine()).toMatchObject({ locked: false, status: 'scored' });
  });

  test('nothing to show uses no check: closed or unknown call 404, bad body 400', async () => {
    const t = await tenantWith({ ng: 'ng-free' });
    expect(await check(topicId(11))).toMatchObject({ status: 404, body: { error: 'call_not_open' } });
    expect((await check(`${RUN}-nope`)).status).toBe(404);
    expect((await send('POST', '/api/m0/open-calls/check', { identifier: '' })).status).toBe(400);
    expect((await send('POST', '/api/m0/open-calls/check')).status).toBe(400);
    expect(await rowsOf(t)).toBe(0);
  });

  test('one tenant\'s checks are neither seen nor counted for another (RLS role)', async () => {
    const a = await tenantWith({ ng: 'ng-free' });
    await check(topicId(0));
    const b = await tenantWith({ ng: 'ng-free' });
    expect((await list()).body.allowance).toMatchObject({ used: 0, remaining: 3 });
    const { withTenant } = await import('@/lib/db');
    expect(await withTenant(b, (tx) => tx.callFitCheck.count({ where: { tenantId: a } }))).toBe(0);
    await expect(
      withTenant(b, (tx) => tx.callFitCheck.create({ data: { tenantId: a, monthStart: new Date(), topicIdentifier: 'x' } })),
    ).rejects.toThrow(/row-level security/);
  });

  test('module door: OFF → 403 MODULE_OFF, ON → 200, ON without a plan right → 403 PLAN_UPGRADE_REQUIRED, on both routes', async () => {
    const seen: Json = {};
    for (const [name, m0, right] of [['off', 'OFF', true], ['on', 'ON', true], ['on, not in plan', 'ON', false]] as const) {
      const t = await tenantWith({ ng: 'ng-free' }, m0, right);
      const [l, c] = [await list(), await check(topicId(0))];
      seen[name] = [l.status, l.body.code ?? null, c.status, c.body.code ?? null];
      if (name !== 'on') expect(await rowsOf(t)).toBe(0);
    }
    console.log('MODULE_DOOR', JSON.stringify(seen));
    expect(seen).toEqual({
      off: [403, 'MODULE_OFF', 403, 'MODULE_OFF'],
      on: [200, null, 200, null],
      'on, not in plan': [403, 'PLAN_UPGRADE_REQUIRED', 403, 'PLAN_UPGRADE_REQUIRED'],
    });
  });

  test('M0 open does not open the AI summary: 409 PENDING_OWNER_APPROVAL, no AI log, no credit', async () => {
    const t = await tenantWith({ ng: 'ng-pro' });
    expect((await list()).status).toBe(200);
    const r = await send('POST', `/api/topics/${topicId(0)}/summary`);
    console.log('AI_SUMMARY_WITH_M0_ON', r.status, JSON.stringify(r.body));
    expect(r).toMatchObject({ status: 409, body: { error: 'ai_summary_disabled', code: 'PENDING_OWNER_APPROVAL' } });
    expect(await admin!.aiUsageLog.count({ where: { tenantId: t } })).toBe(0);
    expect(await admin!.creditLedger.count({ where: { tenantId: t } })).toBe(0);
  });

  // NG-648 D-2 / NG-629 item 12 / NG-655: the loader reads Topic joined to Call in one statement. A call deleted
  // while the loader waits must not break the list. The table lock holds the statement until the delete commits.
  test('a call deleted between the loader\'s two reads: the list still answers, with the call in it', async () => {
    const call = await admin!.call.create({
      data: { programmeId: `${RUN}-PROG`, callIdentifier: `${RUN}-RACE`, title: 'race' },
      select: { id: true },
    });
    const identifier = `${RUN}-RACE-T`;
    await admin!.topic.create({
      data: { callId: call.id, identifier, title: 'Tourism race', status: 'OPEN', keywords: [], eligibility: {}, deadlines: [] },
    });
    const { loadOpenCalls } = await import('@/modules/m0/server/call-fit-data');
    const locker = new pg.Client({ connectionString: ADMIN_URL });
    await locker.connect();
    try {
      await locker.query("BEGIN; SET LOCAL lock_timeout = '10s'");
      await locker.query('DELETE FROM "Topic" WHERE identifier = $1', [identifier]);
      await locker.query('DELETE FROM "Call" WHERE id = $1', [call.id]);
      await locker.query('LOCK TABLE "Call" IN ACCESS EXCLUSIVE MODE');
      const loading = loadOpenCalls(new Date());
      let waiting = 0;
      for (let i = 0; i < 80 && waiting === 0; i++) {
        // Not on the locker's connection: pg_stat_activity is cached for the length of a transaction.
        const r = await admin!.$queryRaw<{ n: number }[]>`
          SELECT count(*)::int AS n FROM pg_locks l JOIN pg_stat_activity a USING (pid)
           WHERE l.relation = '"Call"'::regclass AND NOT l.granted AND a.application_name = ${LOADER_APP}`;
        waiting = r[0]?.n ?? 0;
        if (waiting === 0) await new Promise((resolve) => setTimeout(resolve, 25));
      }
      await locker.query('COMMIT');
      const during = await loading;
      const after = await loadOpenCalls(new Date());
      console.log('DELETE_RACE', JSON.stringify({ waiting, during: during.some((c) => c.identifier === identifier), after: after.some((c) => c.identifier === identifier) }));
      expect(waiting).toBe(1);
      // NG-655: one statement. It waits on the Call lock and takes its snapshot after the delete committed,
      // so the list is consistent: the topic is gone together with its call, never listed without one.
      expect(during.some((c) => c.identifier === identifier)).toBe(false);
      expect(after.some((c) => c.identifier === identifier)).toBe(false);
    } finally {
      await locker.end();
    }
  }, 20_000);

  // NG-655: a Call lock held longer than the former 5 s interactive transaction timeout (P2028). The read is
  // one statement now, so it waits for the lock and answers with the topic it found after the lock.
  test('a Call table lock held 6.5 s: the list waits and answers with its topic (no transaction timeout)', async () => {
    const call = await admin!.call.create({
      data: { programmeId: `${RUN}-PROG`, callIdentifier: `${RUN}-LONG`, title: 'long lock' },
      select: { id: true },
    });
    const identifier = `${RUN}-LONG-T`;
    await admin!.topic.create({
      data: { callId: call.id, identifier, title: 'Tourism long lock', status: 'OPEN', keywords: [], eligibility: {}, deadlines: [] },
    });
    const { loadOpenCalls } = await import('@/modules/m0/server/call-fit-data');
    const locker = new pg.Client({ connectionString: ADMIN_URL });
    await locker.connect();
    try {
      await locker.query('BEGIN');
      await locker.query('LOCK TABLE "Call" IN ACCESS EXCLUSIVE MODE');
      const started = Date.now();
      const loading = loadOpenCalls(new Date()).then(
        (rows) => ({ ok: true as const, rows, ms: Date.now() - started }),
        (e: unknown) => ({ ok: false as const, error: String(e), ms: Date.now() - started }),
      );
      await new Promise((resolve) => setTimeout(resolve, 6500));
      await locker.query('COMMIT');
      const out = await loading;
      console.log('LONG_LOCK', JSON.stringify({ ok: out.ok, ms: Math.round(out.ms), found: out.ok ? out.rows.some((c) => c.identifier === identifier) : null, error: out.ok ? null : out.error }));
      expect(out.ok).toBe(true);
      if (out.ok) expect(out.rows.find((c) => c.identifier === identifier)?.callTitle).toBe('long lock');
      expect(out.ms).toBeGreaterThanOrEqual(6000);
    } finally {
      await locker.end();
    }
  }, 30_000);
});
