import type { Prisma, PrismaClient } from '@prisma/client';
import { afterAll, beforeAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createDbClient, prisma } from '@/lib/db';
import { OPEN_ELIGIBILITY, countryEligibility } from '@/lib/adapters/schemas/common';
import { envValue } from './helpers/dotenv';
import { assertAppOwnerRole, isGithubActions, skipOrFailInCi, usedDatabaseName } from './helpers/live-db-role';
import { requireId } from './helpers/teardown-guard';

/**
 * NG-660 — GET /api/v1/calls against the real database, with the deadline rule.
 *
 * The route's unit tests mock Prisma, so they cannot show that the database keeps the
 * right rows. Here the real query runs on real Topic rows: a past deadline, a deadline
 * equal to `now`, a future one, no deadline at all, and a stored CLOSED. Only the API-key
 * check is replaced (it is not what this test is about); the query is the route's own.
 *
 * `.live`: skips locally when Postgres is unreachable, fails in CI.
 */

const { authenticate, clock } = vi.hoisted(() => ({
  authenticate: vi.fn(),
  // jumpMs > 0 moves the fake clock forward while the route's query is running (see the queriedAt test).
  clock: { jumpMs: 0 },
}));
vi.mock('@/lib/api-auth', () => ({ authenticateApiKey: authenticate }));

// Wraps the real withTenant: the fake clock jumps *inside* the query, after the route took `now`.
// A second `new Date()` read after the query would then differ from `now`, so a regression is visible.
vi.mock('@/lib/db', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/db')>();
  const withTenant: typeof actual.withTenant = (tenantId, callback, options) =>
    actual.withTenant(
      tenantId,
      (tx) => {
        if (clock.jumpMs !== 0) vi.setSystemTime(Date.parse('2026-12-30T12:00:00.000Z') + clock.jumpMs);
        return callback(tx);
      },
      options,
    );
  return { ...actual, withTenant };
});

import { GET } from '@/app/api/v1/calls/route';

const ADMIN_URL = envValue('DATABASE_URL');
const admin: PrismaClient | undefined = ADMIN_URL ? createDbClient(ADMIN_URL) : undefined;
const dbReachable =
  admin !== undefined && (await admin.$queryRaw`SELECT 1`.then(() => true).catch(() => false));

const SUITE = 'calls api deadline live test';
if (dbReachable) await assertAppOwnerRole(prisma, SUITE);
else skipOrFailInCi(SUITE, 'Postgres is unreachable (`docker compose up -d`)');

// B-5 (NG-660): the suite writes programme/call/topic rows. Like tests/expert-prereg-retention.live.test.ts,
// it refuses the shared local "fabrika" database (CI runs on a throwaway database, so the guard is off there).
const DB_NAME = dbReachable && admin ? await usedDatabaseName(prisma, admin, SUITE) : undefined;
const SHARED = DB_NAME === 'fabrika' && !isGithubActions();
if (SHARED) skipOrFailInCi(SUITE, 'refusing to write fixtures into the shared "fabrika" database');
const HAS_DB = DB_NAME !== undefined && !SHARED;

const db = () => admin as PrismaClient;

/** A unique programme id doubles as the `programme=` filter, so the response holds only these rows. */
const RUN = `NG660L${Date.now().toString(36).toUpperCase()}`;
const CALL = `${RUN}-CALL`;
const NOW = new Date('2026-12-30T12:00:00.000Z');

type Fixture = {
  name: string;
  status: 'OPEN' | 'FORTHCOMING' | 'CLOSED';
  deadline: string | null;
  eligibility: Prisma.InputJsonValue;
};

const FIXTURES: Fixture[] = [
  { name: 'PAST_OPEN', status: 'OPEN', deadline: '2026-06-01T12:00:00.000Z', eligibility: OPEN_ELIGIBILITY },
  { name: 'PAST_FORTH', status: 'FORTHCOMING', deadline: '2026-06-15T12:00:00.000Z', eligibility: OPEN_ELIGIBILITY },
  { name: 'AT_NOW', status: 'OPEN', deadline: '2026-12-30T12:00:00.000Z', eligibility: OPEN_ELIGIBILITY },
  { name: 'FUTURE', status: 'OPEN', deadline: '2027-03-01T12:00:00.000Z', eligibility: OPEN_ELIGIBILITY },
  { name: 'NO_DEADLINE', status: 'OPEN', deadline: null, eligibility: OPEN_ELIGIBILITY },
  { name: 'STORED_CLOSED', status: 'CLOSED', deadline: null, eligibility: OPEN_ELIGIBILITY },
  { name: 'FUTURE_CLOSED', status: 'CLOSED', deadline: '2027-03-01T12:00:00.000Z', eligibility: OPEN_ELIGIBILITY },
  { name: 'FUTURE_DE', status: 'OPEN', deadline: '2027-03-01T12:00:00.000Z', eligibility: countryEligibility('DE', 'national call') },
];

const ids = (names: string[]) => names.map((n) => `${RUN}-${n}`).sort();

async function get(query: string): Promise<{ status: number; body: Record<string, unknown> & { data?: { topicId: string; status: string }[]; meta?: { total: number; queriedAt: string } } }> {
  const res = await GET(new Request(`https://example.test/api/v1/calls?programme=${RUN}&${query}`));
  return { status: res.status, body: (await res.json()) as never };
}

const topicIds = (body: { data?: { topicId: string }[] }) => (body.data ?? []).map((r) => r.topicId).sort();

describe.skipIf(!HAS_DB)('GET /api/v1/calls on the real database: deadline rule', () => {
  let callId = '';

  beforeAll(async () => {
    authenticate.mockResolvedValue({ authenticated: true, data: { tenantId: 'ng660-live-tenant' } });
    await db().programme.upsert({
      where: { id: RUN },
      update: {},
      create: { id: RUN, name: `NG660 ${RUN}`, sourceKey: 'sedia' },
    });
    const call = await db().call.create({ data: { programmeId: RUN, callIdentifier: CALL, title: `NG-660 ${RUN}` } });
    callId = call.id;
    for (const f of FIXTURES) {
      await db().topic.create({
        data: {
          callId,
          identifier: `${RUN}-${f.name}`,
          title: `NG-660 ${f.name}`,
          status: f.status,
          nextDeadlineAt: f.deadline === null ? null : new Date(f.deadline),
          deadlines: [],
          eligibility: f.eligibility,
        },
      });
    }
  });

  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(NOW);
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  afterAll(async () => {
    if (!dbReachable) return;
    if (callId) {
      await db().topic.deleteMany({ where: { callId: requireId(callId, 'callId') } });
      await db().call.deleteMany({ where: { id: requireId(callId, 'callId') } });
    }
    await db().programme.deleteMany({ where: { id: requireId(RUN, 'programme id') } });
    await db().$disconnect();
  });

  it('default status OPEN: a past deadline is out, a deadline equal to now and no deadline stay in', async () => {
    const { status, body } = await get('');
    expect(status).toBe(200);
    expect(topicIds(body)).toEqual(ids(['AT_NOW', 'FUTURE', 'FUTURE_DE', 'NO_DEADLINE']));
    expect(topicIds(body)).not.toContain(`${RUN}-PAST_OPEN`);
    expect(topicIds(body)).not.toContain(`${RUN}-PAST_FORTH`);
  });

  it('every returned row reports the effective status (OPEN for the kept rows)', async () => {
    const { body } = await get('');
    for (const row of body.data ?? []) expect(row.status).toBe('OPEN');
  });

  it('status=CLOSED: passed-deadline topics read CLOSED, stored CLOSED too; open future topics are out', async () => {
    const { status, body } = await get('status=CLOSED');
    expect(status).toBe(200);
    expect(topicIds(body)).toEqual(ids(['PAST_OPEN', 'PAST_FORTH', 'STORED_CLOSED', 'FUTURE_CLOSED']));
    for (const row of body.data ?? []) expect(row.status).toBe('CLOSED');
  });

  it('limit is not filled with passed-deadline rows: limit=2 returns the two earliest open-and-future rows', async () => {
    // country=TR drops FUTURE_DE, which ties with FUTURE on deadline and would make the cut ambiguous.
    const { body } = await get('limit=2&country=TR');
    expect(body.data).toHaveLength(2);
    expect(topicIds(body)).toEqual(ids(['AT_NOW', 'FUTURE']));
    expect(body.meta?.total).toBe(2);
  });

  it('the deadline rule and the country filter work together (restricted topic kept only for its country)', async () => {
    const tr = await get('country=TR');
    expect(topicIds(tr.body)).toEqual(ids(['AT_NOW', 'FUTURE', 'NO_DEADLINE']));
    expect(topicIds(tr.body)).not.toContain(`${RUN}-FUTURE_DE`);

    const de = await get('country=DE');
    expect(topicIds(de.body)).toEqual(ids(['AT_NOW', 'FUTURE', 'FUTURE_DE', 'NO_DEADLINE']));
    expect(topicIds(de.body)).not.toContain(`${RUN}-PAST_OPEN`);
  });

  it('meta.queriedAt is the instant the route took before the query, even if the clock moves during it', async () => {
    // B-2 (NG-660): the clock jumps 5 s while the query runs. queriedAt must still be the request-time `now`.
    clock.jumpMs = 5_000;
    try {
      const { status, body } = await get('');
      expect(status).toBe(200);
      // Proof the clock really moved inside the request: a second reading would now differ from NOW.
      expect(new Date().toISOString()).toBe(new Date(NOW.getTime() + 5_000).toISOString());
      expect(body.meta?.queriedAt).toBe(NOW.toISOString());
    } finally {
      clock.jumpMs = 0;
    }
  });
});
