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
const BORROWED_ELSEWHERE = ['Bolu', 'Sinop'];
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
});
