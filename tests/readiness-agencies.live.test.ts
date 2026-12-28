import { afterAll, describe, expect, test, vi } from 'vitest';

/**
 * NG-636 — the scorecard's agency list read from a real Postgres: as `fabrika_app` (NOBYPASSRLS),
 * the role the public page runs under, and after an unpublish. The unpublish happens inside a
 * transaction that is always rolled back, so parallel files never see it.
 */
const { rlsUrl: RLS_URL, ownerUrl: OWNER_URL } = await vi.hoisted(async () => {
  const { readFileSync, existsSync } = await import('node:fs');
  const { resolve } = await import('node:path');
  const path = resolve(process.cwd(), '.env');
  const read = (key: string): string | undefined => {
    if (!existsSync(path)) return undefined;
    for (const line of readFileSync(path, 'utf8').split('\n')) {
      const t = line.trim();
      const i = t.indexOf('=');
      if (i > 0 && t.slice(0, i) === key) return t.slice(i + 1).replace(/^["']|["']$/g, '') || undefined;
    }
    return undefined;
  };
  const ownerUrl = process.env.DATABASE_URL ?? read('DATABASE_URL');
  const rlsUrl = process.env.DATABASE_URL_RLS_TEST ?? read('DATABASE_URL_RLS_TEST');
  if (rlsUrl) process.env.DATABASE_URL = rlsUrl;
  return { rlsUrl, ownerUrl };
});

import { createDbClient, prisma } from '@/lib/db';
import { TR_PROVINCES } from '@/lib/readiness/provinces';
import { loadPublishedAgencies } from '@/lib/readiness/published-agencies';
import { READINESS_QUESTIONS, type ReadinessAnswers } from '@/lib/readiness/questions';
import { recommendationCount, scoreReadiness } from '@/lib/readiness/score';
import { listPublishedRegionalPrograms } from '@/lib/regional-programs/store';
import { REGIONAL_PROGRAM_SEED } from '../prisma/regional-programs-seed';
import { assertRlsSubjectRole, requireRlsTestUrl, skipOrFailInCi } from './helpers/live-db-role';

const SUITE = 'readiness agencies test';
const admin = createDbClient(OWNER_URL ?? 'postgresql://localhost:5432/unset');
const HAS_DB =
  requireRlsTestUrl(RLS_URL, SUITE) !== undefined &&
  Boolean(OWNER_URL) &&
  (await admin.$queryRaw`SELECT 1`.then(() => true).catch(() => false));
if (RLS_URL && !OWNER_URL) skipOrFailInCi(SUITE, 'DATABASE_URL (owner connection) is not set', 'Provide DATABASE_URL for the owner connection.');
else if (RLS_URL && !HAS_DB) skipOrFailInCi(SUITE, 'Postgres is unreachable');
if (HAS_DB) await assertRlsSubjectRole(prisma, SUITE);

/** tests/regional-programs.live.test.ts borrows these two from their agency while it runs. */
const BORROWED_ELSEWHERE = ['Kocaeli', 'Balıkesir'];
const answers: ReadinessAnswers = Object.fromEntries(READINESS_QUESTIONS.map((q) => [q.id, 2 as const]));
class Rollback extends Error {}

describe.skipIf(!HAS_DB)('NG-636 scorecard agencies (live)', () => {
  afterAll(async () => {
    await Promise.all([admin.$disconnect(), prisma.$disconnect()]);
  });

  test('fabrika_app reads the list and every province gets its own agency', async () => {
    const agencies = await loadPublishedAgencies();
    expect(Object.keys(agencies[0]!).sort()).toEqual(['abbreviation', 'agencyKey', 'nameEn', 'nameTr', 'officialUrl', 'provinces']);
    for (const province of TR_PROVINCES.filter((p) => !BORROWED_ELSEWHERE.includes(p))) {
      const owner = REGIONAL_PROGRAM_SEED.find((a) => a.provinces.includes(province))!;
      expect(scoreReadiness(answers, 'municipality', { province, agencies }).agency?.agencyKey, province).toBe(owner.agencyKey);
    }
  });

  test('an unpublished agency is no longer suggested; the catalogue takes its place', async () => {
    let seen: Awaited<ReturnType<typeof loadPublishedAgencies>> = [];
    await admin
      .$transaction(async (tx) => {
        await tx.regionalProgram.update({ where: { agencyKey: 'doka' }, data: { published: false } });
        seen = await loadPublishedAgencies(() => listPublishedRegionalPrograms(tx));
        throw new Rollback();
      })
      .catch((e: unknown) => {
        if (!(e instanceof Rollback)) throw e;
      });
    expect(seen.length).toBeGreaterThan(0);
    expect(seen.map((a) => a.agencyKey)).not.toContain('doka');
    const r = scoreReadiness(answers, 'municipality', { province: 'Trabzon', agencies: seen });
    expect(r.agency).toBeNull();
    expect(recommendationCount(r)).toBe(3);
  });

  // The timeout must stay inside the read's own transaction: a session-wide setting would ride the
  // pooled connection into unrelated queries and cancel them after 2 s.
  test('the read leaves no statement_timeout behind on the pooled connections', async () => {
    const read = () => prisma.$queryRaw<{ v: string }[]>`SELECT current_setting('statement_timeout') AS v, pg_sleep(0.05)::text`;
    const before = (await read())[0]!.v;
    expect(before).not.toBe('2s');
    await Promise.all(Array.from({ length: 10 }, () => loadPublishedAgencies()));
    const after = await Promise.all(Array.from({ length: 10 }, read));
    expect(new Set(after.map((rows) => rows[0]!.v))).toEqual(new Set([before]));
  });

  // NG-636 N-1: a registry read stuck behind a lock must give up AND free its pool connection.
  // Before the fix the 3 s race only released the page: the stuck reads kept the shared pool, so an
  // unrelated query failed with "timeout exceeded when trying to connect" while the lock was held.
  test('a locked registry read gives up and leaves the shared pool free for unrelated queries', async () => {
    let release!: () => void;
    const released = new Promise<void>((resolve) => (release = resolve));
    const holder = admin.$transaction(
      async (tx) => {
        await tx.$executeRaw`LOCK TABLE "RegionalProgram" IN ACCESS EXCLUSIVE MODE`;
        await released;
      },
      { timeout: 60_000, maxWait: 10_000 },
    );
    try {
      await new Promise((resolve) => setTimeout(resolve, 300));
      const started = Date.now();
      // 12 page loads at once: more than the default pool size (10).
      const loads = await Promise.all(Array.from({ length: 12 }, () => loadPublishedAgencies()));
      expect(loads.every((list) => list.length === 0)).toBe(true);
      expect(Date.now() - started).toBeLessThan(6_000);
      // While the lock is still held, an unrelated query must still get a connection.
      const unrelated = await prisma.$queryRaw<{ ok: number }[]>`SELECT 1 AS ok`;
      expect(unrelated[0]?.ok).toBe(1);
    } finally {
      release();
      await holder;
    }
  }, 60_000);
});
