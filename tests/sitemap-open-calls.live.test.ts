import type { PrismaClient } from '@prisma/client';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { createDbClient, prisma } from '@/lib/db';
import { OPEN_ELIGIBILITY } from '@/lib/adapters/schemas/common';
import { envValue } from './helpers/dotenv';
import { assertAppOwnerRole, isGithubActions, skipOrFailInCi, usedDatabaseName } from './helpers/live-db-role';
import { requireId } from './helpers/teardown-guard';

/**
 * NG-660 (B-1) — the sitemap's open-call list against the real database.
 *
 * The unit test in tests/sitemap-open-calls.test.ts only checks that the sitemap asks Prisma
 * for the shared `notPastDeadlineWhere` fragment; it cannot see the rows that come back. Here
 * `sitemap()` runs its own query on real Topic rows: a past deadline, a deadline equal to
 * `now`, a future one, no deadline, a stored FORTHCOMING, and a stored CLOSED.
 *
 * Mutants this must catch: the deadline filter removed from src/app/sitemap.ts, and `gte` → `lt`
 * in src/lib/call-display.ts (the boundary row AT_NOW would drop out).
 *
 * `.live`: skips locally when Postgres is unreachable, fails in CI.
 */

vi.mock('@/lib/blog', () => ({ getBlogPosts: async () => [] }));
vi.mock('@/lib/app-url', () => ({ appUrl: () => 'https://example.test' }));

import sitemap from '@/app/sitemap';

const ADMIN_URL = envValue('DATABASE_URL');
const admin: PrismaClient | undefined = ADMIN_URL ? createDbClient(ADMIN_URL) : undefined;
const dbReachable =
  admin !== undefined && (await admin.$queryRaw`SELECT 1`.then(() => true).catch(() => false));

const SUITE = 'sitemap open calls live test';
if (dbReachable) await assertAppOwnerRole(prisma, SUITE);
else skipOrFailInCi(SUITE, 'Postgres is unreachable (`docker compose up -d`)');

// B-5 (NG-660): the suite writes programme/call/topic rows. It refuses the shared local "fabrika"
// database (locally only; CI runs on a throwaway database), the same guard as the route's live test.
const DB_NAME = dbReachable && admin ? await usedDatabaseName(prisma, admin, SUITE) : undefined;
const SHARED = DB_NAME === 'fabrika' && !isGithubActions();
if (SHARED) skipOrFailInCi(SUITE, 'refusing to write fixtures into the shared "fabrika" database');
const HAS_DB = DB_NAME !== undefined && !SHARED;

const db = () => admin as PrismaClient;

const RUN = `NG660S${Date.now().toString(36).toUpperCase()}`;
const CALL = `${RUN}-CALL`;
const NOW = new Date('2026-12-30T12:00:00.000Z');
const TOPIC_PREFIX = `/calls/topic/${RUN}-`;

type Fixture = {
  name: string;
  status: 'OPEN' | 'FORTHCOMING' | 'CLOSED';
  deadline: string | null;
  expectedInSitemap: boolean;
};

const FIXTURES: Fixture[] = [
  { name: 'PAST_OPEN', status: 'OPEN', deadline: '2026-06-01T12:00:00.000Z', expectedInSitemap: false },
  { name: 'PAST_FORTH', status: 'FORTHCOMING', deadline: '2026-06-15T12:00:00.000Z', expectedInSitemap: false },
  { name: 'AT_NOW', status: 'OPEN', deadline: '2026-12-30T12:00:00.000Z', expectedInSitemap: true },
  { name: 'FUTURE', status: 'OPEN', deadline: '2027-03-01T12:00:00.000Z', expectedInSitemap: true },
  { name: 'FUTURE_FORTH', status: 'FORTHCOMING', deadline: '2027-03-01T12:00:00.000Z', expectedInSitemap: false },
  { name: 'NO_DEADLINE', status: 'OPEN', deadline: null, expectedInSitemap: true },
  { name: 'STORED_CLOSED', status: 'CLOSED', deadline: null, expectedInSitemap: false },
  { name: 'FUTURE_CLOSED', status: 'CLOSED', deadline: '2027-03-01T12:00:00.000Z', expectedInSitemap: false },
];

/** Topic identifiers of this run that appear in the sitemap, de-duplicated and sorted. */
function sitemapTopicIds(urls: string[]): string[] {
  const ids = new Set<string>();
  for (const url of urls) {
    const at = url.indexOf(TOPIC_PREFIX);
    if (at === -1) continue;
    ids.add(decodeURIComponent(url.slice(at + '/calls/topic/'.length)));
  }
  return [...ids].sort();
}

describe.skipIf(!HAS_DB)('sitemap: open calls on the real database', () => {
  let callId = '';

  beforeAll(async () => {
    await db().programme.upsert({
      where: { id: RUN },
      update: {},
      create: { id: RUN, name: `NG660 sitemap ${RUN}`, sourceKey: 'sedia' },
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
          eligibility: OPEN_ELIGIBILITY,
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
    if (!HAS_DB) return;
    if (callId) {
      await db().topic.deleteMany({ where: { callId: requireId(callId, 'callId') } });
      await db().call.deleteMany({ where: { id: requireId(callId, 'callId') } });
    }
    await db().programme.deleteMany({ where: { id: requireId(RUN, 'programme id') } });
    await db().$disconnect();
  });

  it('lists the open topics whose deadline has not passed, including a deadline equal to now and no deadline', async () => {
    const entries = await sitemap();
    const found = sitemapTopicIds(entries.map((e) => e.url));

    const expected = FIXTURES.filter((f) => f.expectedInSitemap).map((f) => `${RUN}-${f.name}`).sort();
    expect(found).toEqual(expected);
  });

  it('keeps passed-deadline, FORTHCOMING and CLOSED topics out of the sitemap', async () => {
    const entries = await sitemap();
    const found = sitemapTopicIds(entries.map((e) => e.url));

    for (const f of FIXTURES.filter((x) => !x.expectedInSitemap)) {
      expect(found).not.toContain(`${RUN}-${f.name}`);
    }
  });

  it('every listed topic has a tr and an en URL', async () => {
    const entries = await sitemap();
    const urls = entries.map((e) => e.url);

    for (const name of ['AT_NOW', 'FUTURE', 'NO_DEADLINE']) {
      expect(urls).toContain(`https://example.test/tr/calls/topic/${RUN}-${name}`);
      expect(urls).toContain(`https://example.test/en/calls/topic/${RUN}-${name}`);
    }
  });
});
