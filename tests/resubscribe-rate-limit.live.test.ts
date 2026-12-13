import { afterAll, beforeAll, beforeEach, describe, expect, test, vi } from 'vitest';
import type { PrismaClient } from '@prisma/client';
import { envValue } from './helpers/dotenv';
import { assertRlsSubjectRole, assertSystemScopeRole, requireRlsTestUrl, skipOrFailInCi } from './helpers/live-db-role';
import { presentIds } from './helpers/teardown-guard';

/**
 * NG-543 — the lift POST's limit lives in the database (`RateLimitWindow`), so two app instances
 * share ONE budget. Run for real over `fabrika_app` (NOBYPASSRLS, asserted): two separate Prisma
 * clients, each with its own pool and its own server backend, stand for two instances. The route
 * handler runs against the database too; only the env, the system scope's client and the app
 * `prisma` (pointed at the fabrika_app client) are replaced.
 *
 * Covers crw5 T-1 (NG-502 review): limit reached → 429; two instances share the budget; a forged
 * token, an oversized body or a malformed form spends nothing.
 */

const SUITE = 'resubscribe-rate-limit.live';
const RLS_URL = envValue('DATABASE_URL_RLS_TEST');
const ADMIN_URL = envValue('DATABASE_URL');
const RUN = `rl-${Date.now().toString(36)}`;
const SECRET = 'live-test-secret-at-least-thirty-two-chars';
const SUBJECT_KEY = 'live-subject-key-at-least-32-characters-long';

const state = vi.hoisted(() => ({
  rls: undefined as PrismaClient | undefined,
  /** fabrika_system: the sealed system scope opens only here (ADR-0013). */
  sys: undefined as PrismaClient | undefined,
}));

vi.mock('@/lib/db', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/db')>();
  // The route's limiter uses the app `prisma`; here that is the fabrika_app client ("instance A").
  return {
    ...actual,
    get prisma() {
      return state.rls ?? actual.prisma;
    },
  };
});
vi.mock('@/lib/system-scope', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/system-scope')>();
  return {
    ...actual,
    // ADR-0013: a sealed scope is opened by fabrika_system only (the app role gets 42501).
    withSystemScope: (p: Parameters<typeof actual.withSystemScope>[0], c: string, cb: Parameters<typeof actual.withSystemScope>[2]) =>
      actual.withSystemScopeOn(state.sys!, p, c, cb),
  };
});
vi.mock('@/lib/env', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/env')>();
  const override: Record<string, unknown> = { NODE_ENV: 'production', NEXT_PUBLIC_APP_URL: 'https://app.example.invalid' };
  return {
    ...actual,
    emailOptOutSecret: () => SECRET,
    contactSubjectHashKey: () => SUBJECT_KEY,
    env: new Proxy(actual.env, { get: (t, k) => (typeof k === 'string' && k in override ? override[k] : Reflect.get(t, k)) }),
  };
});
vi.mock('@/lib/observability/system-alert', () => ({ recordAlert: vi.fn(async () => ({ status: 'recorded', id: 'a1' })) }));

const resubscribe = await import('@/app/api/email/resubscribe/route');
const { NextRequest } = await import('next/server');
const { contactSubjectHash } = await import('@/lib/email/first-contact');
const { emailOptOutHash, resubscribePayloadFor, signResubscribeToken } = await import('@/lib/email/opt-out');
const { rateLimitBucket, takeRateLimit } = await import('@/lib/rate-limit-window');
const { RESUBSCRIBE_LIFTS_PER_WINDOW, resubscribeLiftBucket, takeResubscribeLift } = await import('@/lib/email/resubscribe-limit');

let instanceB: PrismaClient | undefined;
let admin: PrismaClient | undefined;
let ready = false;
let skipReason = '';
let seq = 0;
const buckets: string[] = [];

const fresh = () => `${RUN}-${++seq}@example.invalid`;
/** A bucket name of this run, remembered for teardown. */
function bucketName(label: string): string {
  const name = `${RUN}:${label}`;
  buckets.push(rateLimitBucket(name));
  return name;
}
function liftToken(email: string, secret = SECRET): string {
  buckets.push(rateLimitBucket(resubscribeLiftBucket(emailOptOutHash(email, SECRET))));
  return signResubscribeToken(resubscribePayloadFor(email, contactSubjectHash(email, SUBJECT_KEY), SECRET), secret);
}
function lift(t: string, body = 'confirm=1&locale=tr') {
  return resubscribe.POST(
    new NextRequest(`http://localhost/api/email/resubscribe?t=${encodeURIComponent(t)}`, {
      method: 'POST',
      body,
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
    })
  );
}
/** The stored count of a token's window, read as owner; null when the token never spent anything. */
async function storedCount(email: string): Promise<number | null> {
  const bucket = rateLimitBucket(resubscribeLiftBucket(emailOptOutHash(email, SECRET)));
  const row = await admin!.rateLimitWindow.findUnique({ where: { bucket }, select: { count: true } });
  return row?.count ?? null;
}
const backendPid = async (c: PrismaClient) => (await c.$queryRaw<{ pid: number }[]>`SELECT pg_backend_pid() AS pid`)[0]?.pid;

beforeAll(async () => {
  const rlsUrl = requireRlsTestUrl(RLS_URL, SUITE);
  if (!ADMIN_URL) skipOrFailInCi(SUITE, 'DATABASE_URL is not set');
  if (!rlsUrl || !ADMIN_URL) {
    skipReason = 'DATABASE_URL_RLS_TEST / DATABASE_URL not set. Run `pnpm db:rls-role`.';
    return;
  }
  const { createDbClient: make } = await import('@/lib/db');
  const sysUrl = envValue('DATABASE_URL_SYSTEM');
  if (!sysUrl) {
    skipReason = 'DATABASE_URL_SYSTEM not set. Run `pnpm db:rls-role` (ADR-0013).';
    skipOrFailInCi(SUITE, skipReason);
    return;
  }
  state.rls = make(rlsUrl);
  state.sys = make(sysUrl);
  instanceB = make(rlsUrl);
  admin = make(ADMIN_URL);
  try {
    await state.rls.$connect();
    await state.sys.$connect();
    await instanceB.$connect();
  } catch (e) {
    skipReason = `database unavailable: ${e instanceof Error ? e.message : String(e)}`;
    skipOrFailInCi(SUITE, skipReason);
    return;
  }
  await assertRlsSubjectRole(state.rls, SUITE);
  await assertRlsSubjectRole(instanceB, SUITE);
  await assertSystemScopeRole(state.sys, SUITE);
  ready = true;
});

beforeEach((ctx) => {
  if (!ready) ctx.skip(skipReason);
});

afterAll(async () => {
  if (admin && buckets.length > 0) {
    await admin.rateLimitWindow.deleteMany({ where: { bucket: { in: presentIds(buckets) } } });
  }
  await state.rls?.$disconnect();
  await state.sys?.$disconnect();
  await instanceB?.$disconnect();
  await admin?.$disconnect();
});

describe('NG-543: takeRateLimit shares one window across instances', () => {
  test('two clients on two server backends spend ONE budget: 20 alternating takes pass, the 21st is refused on both', async () => {
    const pidA = await backendPid(state.rls!);
    const pidB = await backendPid(instanceB!);
    console.log(`[NG-543] instance A backend pid=${pidA}, instance B backend pid=${pidB}`);
    expect(pidA).not.toBe(pidB);

    const name = bucketName('shared');
    const answers: string[] = [];
    for (let i = 0; i < 20; i++) {
      const client = i % 2 === 0 ? state.rls! : instanceB!;
      answers.push(`${i % 2 === 0 ? 'A' : 'B'}:${(await takeRateLimit(name, 20, 60_000, client)) ? 'ok' : 'refused'}`);
    }
    const a21 = await takeRateLimit(name, 20, 60_000, state.rls!);
    const b22 = await takeRateLimit(name, 20, 60_000, instanceB!);
    console.log(`[NG-543] takes 1-20: ${answers.join(' ')} | 21 A:${a21 ? 'ok' : 'refused'} | 22 B:${b22 ? 'ok' : 'refused'}`);
    expect(answers.every((a) => a.endsWith(':ok'))).toBe(true);
    expect(a21).toBe(false);
    expect(b22).toBe(false);
    const row = await admin!.rateLimitWindow.findUnique({ where: { bucket: rateLimitBucket(name) } });
    console.log(`[NG-543] stored row: bucket=${row?.bucket.slice(0, 12)}… count=${row?.count}`);
    // The count stops at limit + 1; the stored key is the hash, not the name.
    expect(row?.count).toBe(21);
    expect(row?.bucket).not.toContain(RUN);
  });

  test('30 concurrent takes on two clients: exactly 20 pass (the upsert is atomic)', async () => {
    const name = bucketName('race');
    const results = await Promise.all(
      Array.from({ length: 30 }, (_, i) => takeRateLimit(name, 20, 60_000, i % 2 === 0 ? state.rls! : instanceB!))
    );
    const passed = results.filter(Boolean).length;
    console.log(`[NG-543] concurrent: ${passed} of 30 passed`);
    expect(passed).toBe(20);
  });

  test('a window older than windowMs starts again at 1', async () => {
    const name = bucketName('reset');
    for (let i = 0; i < 3; i++) expect(await takeRateLimit(name, 3, 60_000, state.rls!)).toBe(true);
    expect(await takeRateLimit(name, 3, 60_000, instanceB!)).toBe(false);
    await admin!.$executeRaw`UPDATE "RateLimitWindow" SET "windowStartedAt" = "windowStartedAt" - interval '61 seconds' WHERE "bucket" = ${rateLimitBucket(name)}`;
    expect(await takeRateLimit(name, 3, 60_000, instanceB!)).toBe(true);
    const row = await admin!.rateLimitWindow.findUnique({ where: { bucket: rateLimitBucket(name) } });
    expect(row?.count).toBe(1);
  });

  test('fabrika_app cannot delete a window (a deleted row would reset it)', async () => {
    const name = bucketName('no-delete');
    await takeRateLimit(name, 5, 60_000, state.rls!);
    await expect(
      state.rls!.$executeRaw`DELETE FROM "RateLimitWindow" WHERE "bucket" = ${rateLimitBucket(name)}`
    ).rejects.toThrow(/permission denied/i);
  });
});

describe('NG-543: the lift POST (route) spends the shared budget', () => {
  test('20 lifts pass, the 21st is 429 RESUBSCRIBE_RATE_LIMITED', async () => {
    const email = fresh();
    const t = liftToken(email);
    const statuses: number[] = [];
    for (let i = 0; i < RESUBSCRIBE_LIFTS_PER_WINDOW; i++) statuses.push((await lift(t)).status);
    const over = await lift(t);
    console.log(`[NG-543] route: 20 lifts -> ${[...new Set(statuses)].join(',')}; 21st -> ${over.status} ${JSON.stringify(await over.clone().json())}`);
    expect(statuses.every((s) => s === 200)).toBe(true);
    expect(over.status).toBe(429);
    expect(over.headers.get('retry-after')).toBe('60');
    expect(await over.json()).toMatchObject({ code: 'RESUBSCRIBE_RATE_LIMITED' });
    expect(await storedCount(email)).toBe(RESUBSCRIBE_LIFTS_PER_WINDOW + 1);
  });

  test('a budget spent on instance B refuses the route on instance A', async () => {
    const email = fresh();
    const t = liftToken(email);
    const hash = emailOptOutHash(email, SECRET);
    for (let i = 0; i < RESUBSCRIBE_LIFTS_PER_WINDOW; i++) expect(await takeResubscribeLift(hash, instanceB!)).toBe(true);
    const res = await lift(t);
    console.log(`[NG-543] route on A after 20 spends on B -> ${res.status}`);
    expect(res.status).toBe(429);
  });

  test('a forged token, an oversized body and a malformed form spend nothing; the first real lift counts 1', async () => {
    const email = fresh();
    const forged = liftToken(email, 'another-secret-another-secret-another-secret');
    const forgedStatuses: number[] = [];
    for (let i = 0; i < 25; i++) forgedStatuses.push((await lift(forged)).status);
    expect(forgedStatuses.every((s) => s === 400)).toBe(true);
    expect(await storedCount(email)).toBeNull();

    const t = liftToken(email);
    expect((await lift(t, `confirm=1&locale=${'x'.repeat(2000)}`)).status).toBe(413);
    expect((await lift(t, 'confirm=0&locale=tr')).status).toBe(400);
    expect(await storedCount(email)).toBeNull();

    expect((await lift(t)).status).toBe(200);
    const after = await storedCount(email);
    console.log(`[NG-543] 25 forged + 1 oversized + 1 malformed -> stored count before real lift: null; after one real lift: ${after}`);
    expect(after).toBe(1);
  });
});
