import { afterAll, beforeAll, describe, expect, test, vi } from 'vitest';

/**
 * NG-635 — bölgesel programlar (ajanslar) ve il eşlemesi. Gerçek Postgres, gerçek Prisma, `fabrika_app`
 * rolü (NOBYPASSRLS), mock yok. Testlerin kullandığı işlevler fabrika_app altında koşar; sayım ve
 * fikstür işlemleri owner rolünden yapılır (tests/province-lead-route.live.test.ts ile aynı desen).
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

import { PROVINCE_ROUTE_AUDIT } from '@/core/contracts/lead-routing';
import { REGIONAL_PROGRAM_AUDIT } from '@/core/contracts/regional-programs';
import { createDbClient, prisma } from '@/lib/db';
import {
  addProvinceToProgram,
  bulkRouteRegionalProgram,
  listRegionalPrograms,
  removeProvinceFromProgram,
  setRegionalProgramLink,
  setRegionalProgramPublished,
} from '@/lib/regional-programs/store';
import { seedRegionalPrograms } from '../prisma/regional-programs-seed';
import { assertRlsSubjectRole, requireRlsTestUrl, skipOrFailInCi } from './helpers/live-db-role';

const SUITE = 'regional programs test';
const admin = createDbClient(OWNER_URL ?? 'postgresql://localhost:5432/unset');
const HAS_DB =
  requireRlsTestUrl(RLS_URL, SUITE) !== undefined &&
  Boolean(OWNER_URL) &&
  (await admin.$queryRaw`SELECT 1`.then(() => true).catch(() => false));
if (RLS_URL && !OWNER_URL) skipOrFailInCi(SUITE, 'DATABASE_URL (owner connection) is not set', 'Provide DATABASE_URL for the fixture/owner connection.');
else if (RLS_URL && !HAS_DB) skipOrFailInCi(SUITE, 'Postgres is unreachable');
if (HAS_DB) await assertRlsSubjectRole(prisma, SUITE);

const RUN = Math.random().toString(36).slice(2, 10);
const ACTOR = `admin-ng635-${RUN}`;
/** Test-only Düzey 2 code (`TR` + two alphanumerics): unique, never a real one. */
const FIXTURE_NUTS2 = `TR${RUN.slice(0, 2).toUpperCase()}`;
const FIXTURE_KEY = `ng635-${RUN}`;
/** The two provinces the fixture agency borrows from the seed for add/remove/route tests. */
const BORROWED = ['Bolu', 'Sinop'] as const;
const ISTANBUL = 'İstanbul';
const NOW = new Date('2026-12-28T00:00:00Z');
const T: Record<'a' | 'b' | 'nom', string> = { a: '', b: '', nom: '' };
let fixtureId = '';

const M18_PILOT = { moduleStates: { create: { moduleId: 'M18', status: 'PILOT' as const, changedBy: 'test fixture (NG-635)' } } };

async function auditOf(type: string, target: string) {
  return admin.auditEvent.findMany({ where: { type, target, actorId: ACTOR } });
}

describe.skipIf(!HAS_DB)('NG-635 regional programs (live)', () => {
  beforeAll(async () => {
    // The fixture agency takes two seeded provinces for the duration of the file; afterAll puts them back.
    await admin.provinceLeadRoute.deleteMany({ where: { province: { in: [...BORROWED] } } });
    await admin.regionalProgramProvince.deleteMany({ where: { province: { in: [...BORROWED] } } });
    const fixture = await admin.regionalProgram.create({
      data: { agencyKey: FIXTURE_KEY, nameTr: `Test ${RUN}`, nameEn: `Test ${RUN}`, abbreviation: 'NG635', nuts2Code: FIXTURE_NUTS2, updatedBy: ACTOR },
    });
    fixtureId = fixture.id;
    const mk = (key: keyof typeof T, orgType: 'CONSULTANCY' | 'SME', withM18: boolean) =>
      admin.tenant
        .create({ data: { ...(withM18 ? M18_PILOT : {}), name: `ng635-${key}-${RUN}`, slug: `ng635-${key}-${RUN}`, country: 'TR', orgType, kind: 'ORGANIZATION' } })
        .then((t) => (T[key] = t.id));
    await Promise.all([mk('a', 'CONSULTANCY', true), mk('b', 'CONSULTANCY', true), mk('nom', 'SME', false)]);
  });

  afterAll(async () => {
    await admin.auditEvent.deleteMany({ where: { actorId: ACTOR } });
    await admin.provinceLeadRoute.deleteMany({ where: { province: { in: [...BORROWED] } } });
    await admin.regionalProgramProvince.deleteMany({ where: { province: { in: [...BORROWED] } } });
    await admin.regionalProgram.deleteMany({ where: { agencyKey: FIXTURE_KEY } });
    await admin.tenant.deleteMany({ where: { slug: { startsWith: `ng635-` } } });
    // The seed gives the borrowed provinces back to their agencies (and keeps everything else as it is).
    await seedRegionalPrograms(admin);
    await admin.$disconnect();
    await prisma.$disconnect();
  });

  test('the seed holds 26 agencies and 81 provinces, each mapped exactly once', async () => {
    const agencies = await admin.regionalProgram.count({ where: { agencyKey: { not: FIXTURE_KEY } } });
    expect(agencies).toBe(26);
    const mapped = await admin.regionalProgramProvince.count();
    // The fixture holds the borrowed provinces only while the file runs; before any test changes it the
    // count is 81. Here (after beforeAll) the seed's count is 81 minus the two borrowed.
    expect(mapped).toBe(81 - BORROWED.length);
    const distinct = await admin.regionalProgramProvince.findMany({ select: { province: true } });
    expect(new Set(distinct.map((r) => r.province)).size).toBe(distinct.length);
  });

  test('the agency list carries provinces and verification fields', async () => {
    const rows = await listRegionalPrograms(admin);
    const istka = rows.find((r) => r.agencyKey === 'istka');
    expect(istka?.provinces).toEqual([ISTANBUL]);
    expect(istka?.nuts2Code).toBe('TR10');
    expect(rows.find((r) => r.agencyKey === 'ahiler')?.published).toBe(false);
  });

  test('a province already mapped is refused with the owner, never moved silently', async () => {
    const res = await addProvinceToProgram({ programId: fixtureId, province: ISTANBUL }, ACTOR);
    expect(res).toMatchObject({ ok: false, error: 'province_already_mapped' });
    if (!res.ok) expect(res.programId).not.toBe(fixtureId);
    const still = await admin.regionalProgramProvince.findUnique({ where: { province: ISTANBUL } });
    expect(still?.programId).not.toBe(fixtureId);
  });

  test('a raw SQL insert of a mapped province is rejected by the UNIQUE index', async () => {
    await expect(
      admin.$executeRaw`INSERT INTO "RegionalProgramProvince" (id, province, "programId") VALUES (${`raw-${RUN}`}, ${ISTANBUL}, ${fixtureId})`
    ).rejects.toThrow();
  });

  test('an unknown province spelling is refused before any write', async () => {
    const res = await addProvinceToProgram({ programId: fixtureId, province: 'Istanbul' }, ACTOR);
    expect(res).toEqual({ ok: false, error: 'province_invalid' });
  });

  test('adding a free province writes its audit row with the change', async () => {
    const res = await addProvinceToProgram({ programId: fixtureId, province: BORROWED[0] }, ACTOR);
    expect(res.ok).toBe(true);
    if (res.ok) expect(res.value.provinces).toEqual([BORROWED[0]]);
    expect(await auditOf(REGIONAL_PROGRAM_AUDIT.provinceAdded, FIXTURE_KEY)).toHaveLength(1);
  });

  test('two concurrent inserts of the same free province: exactly one passes', async () => {
    const province = BORROWED[1];
    const [x, y] = await Promise.all([
      addProvinceToProgram({ programId: fixtureId, province }, ACTOR),
      addProvinceToProgram({ programId: fixtureId, province }, ACTOR),
    ]);
    const oks = [x, y].filter((r) => r.ok).length;
    expect(oks).toBe(1);
    const failed = [x, y].find((r) => !r.ok);
    expect(failed).toMatchObject({ ok: false, error: 'province_already_mapped' });
    expect(await admin.regionalProgramProvince.count({ where: { province } })).toBe(1);
    // One audit row for the one change; the refused insert wrote none.
    expect(await auditOf(REGIONAL_PROGRAM_AUDIT.provinceAdded, FIXTURE_KEY)).toHaveLength(2);
  });

  test('removing a province deletes only its mapping and audits it', async () => {
    const res = await removeProvinceFromProgram({ province: BORROWED[1] }, ACTOR);
    expect(res.ok).toBe(true);
    expect(await admin.regionalProgramProvince.findUnique({ where: { province: BORROWED[1] } })).toBeNull();
    expect(await auditOf(REGIONAL_PROGRAM_AUDIT.provinceRemoved, FIXTURE_KEY)).toHaveLength(1);
    const again = await removeProvinceFromProgram({ province: BORROWED[1] }, ACTOR);
    expect(again).toEqual({ ok: false, error: 'province_not_mapped' });
  });

  test('publishing without a link or a verification date is refused', async () => {
    const res = await setRegionalProgramPublished({ programId: fixtureId, published: true }, ACTOR);
    expect(res).toEqual({ ok: false, error: 'not_verified', programId: fixtureId });
    expect(await auditOf(REGIONAL_PROGRAM_AUDIT.publishedChanged, FIXTURE_KEY)).toHaveLength(0);
  });

  test('a link is stored only when it is https and answered 200', async () => {
    expect(
      await setRegionalProgramLink({ programId: fixtureId, officialUrl: 'http://x.gov.tr', verifiedAt: NOW, verifiedHttpStatus: 200 }, ACTOR)
    ).toEqual({ ok: false, error: 'invalid_url', programId: fixtureId });
    expect(
      await setRegionalProgramLink({ programId: fixtureId, officialUrl: 'https://x.gov.tr/destek', verifiedAt: NOW, verifiedHttpStatus: 404 }, ACTOR)
    ).toEqual({ ok: false, error: 'not_verified', programId: fixtureId });
    const ok = await setRegionalProgramLink(
      { programId: fixtureId, officialUrl: 'https://x.gov.tr/destek', verifiedAt: NOW, verifiedHttpStatus: 200, verificationNote: 'test' },
      ACTOR
    );
    expect(ok.ok).toBe(true);
    expect(await auditOf(REGIONAL_PROGRAM_AUDIT.linkChanged, FIXTURE_KEY)).toHaveLength(1);
  });

  test('with a verified link the agency can be published, then unpublished', async () => {
    const on = await setRegionalProgramPublished({ programId: fixtureId, published: true }, ACTOR);
    expect(on).toMatchObject({ ok: true, value: { published: true } });
    const off = await setRegionalProgramPublished({ programId: fixtureId, published: false }, ACTOR);
    expect(off).toMatchObject({ ok: true, value: { published: false } });
    expect(await auditOf(REGIONAL_PROGRAM_AUDIT.publishedChanged, FIXTURE_KEY)).toHaveLength(2);
  });

  test('the table is closed outside system scope: an ordinary read sees no rows', async () => {
    const seen = await prisma.regionalProgram.count();
    expect(seen).toBe(0);
    const seenMap = await prisma.regionalProgramProvince.count();
    expect(seenMap).toBe(0);
  });

  test('bulk route: preview writes nothing, apply fills the empty provinces only', async () => {
    const preview = await bulkRouteRegionalProgram({ programId: fixtureId, targetTenantId: T.a, overwrite: false, apply: false }, ACTOR);
    expect(preview).toMatchObject({ ok: true, value: { applied: 0 } });
    expect(await admin.provinceLeadRoute.count({ where: { province: { in: [...BORROWED] } } })).toBe(0);

    const applied = await bulkRouteRegionalProgram({ programId: fixtureId, targetTenantId: T.a, overwrite: false, apply: true }, ACTOR);
    expect(applied).toMatchObject({ ok: true, value: { applied: 1 } });
    const routes = await admin.provinceLeadRoute.findMany({ where: { province: { in: [...BORROWED] } } });
    expect(routes.map((r) => r.province)).toEqual([BORROWED[0]]);
    expect(await auditOf(PROVINCE_ROUTE_AUDIT.set, BORROWED[0])).toHaveLength(1);
  });

  test('bulk route: overwrite is an explicit choice and moves only other-target routes', async () => {
    // Now BORROWED[0] points to T.a; add BORROWED[1] to the fixture again and route it to T.a.
    await addProvinceToProgram({ programId: fixtureId, province: BORROWED[1] }, ACTOR);
    await admin.provinceLeadRoute.create({ data: { province: BORROWED[1], targetTenantId: T.b, active: true, updatedBy: ACTOR } });
    const noOverwrite = await bulkRouteRegionalProgram({ programId: fixtureId, targetTenantId: T.a, overwrite: false, apply: true }, ACTOR);
    expect(noOverwrite).toMatchObject({ ok: true, value: { applied: 0 } });
    const over = await bulkRouteRegionalProgram({ programId: fixtureId, targetTenantId: T.a, overwrite: true, apply: true }, ACTOR);
    expect(over).toMatchObject({ ok: true, value: { applied: 1 } });
    const moved = await admin.provinceLeadRoute.findFirst({ where: { province: BORROWED[1], active: true } });
    expect(moved?.targetTenantId).toBe(T.a);
    expect(await auditOf(PROVINCE_ROUTE_AUDIT.moved, BORROWED[1])).toHaveLength(1);
  });

  test('bulk route refuses a tenant that cannot take leads (no M18 row = OFF)', async () => {
    const res = await bulkRouteRegionalProgram({ programId: fixtureId, targetTenantId: T.nom, overwrite: true, apply: true }, ACTOR);
    expect(res).toEqual({ ok: false, error: 'tenant_ineligible' });
    // Nothing was written for the refused route.
    expect(await admin.provinceLeadRoute.count({ where: { targetTenantId: T.nom } })).toBe(0);
  });

  test('the seed rerun keeps admin changes: a changed name stays, mapped provinces are not moved back', async () => {
    const istka = await admin.regionalProgram.findUniqueOrThrow({ where: { agencyKey: 'istka' } });
    await admin.regionalProgram.update({ where: { id: istka.id }, data: { nameTr: 'Yönetici Adı (test)' } });
    try {
      // Bolu and Sinop are now mapped to the fixture agency: the seed must skip them, not take them back.
      const r = await seedRegionalPrograms(admin);
      expect(r.agenciesAdded).toBe(0);
      expect(r.provincesAdded).toBe(0);
      expect(r.provincesSkipped).toBe(BORROWED.length);
      const bolu = await admin.regionalProgramProvince.findUniqueOrThrow({ where: { province: 'Bolu' } });
      expect(bolu.programId).toBe(fixtureId);
      const after = await admin.regionalProgram.findUniqueOrThrow({ where: { agencyKey: 'istka' } });
      expect(after.nameTr).toBe('Yönetici Adı (test)');
    } finally {
      await admin.regionalProgram.update({ where: { id: istka.id }, data: { nameTr: istka.nameTr } });
    }
  });
});
