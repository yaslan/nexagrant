import { afterAll, beforeAll, describe, expect, test, vi } from 'vitest';
import type { LinkExpectation } from '@/core/contracts/regional-programs';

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

import type { Prisma } from '@prisma/client';
import { PROVINCE_ROUTE_AUDIT } from '@/core/contracts/lead-routing';
import { REGIONAL_PROGRAM_AUDIT } from '@/core/contracts/regional-programs';
import { createDbClient, prisma } from '@/lib/db';
import {
  addProvinceToProgram,
  bulkRouteRegionalProgram,
  listPublishedRegionalPrograms,
  listRegionalPrograms,
  removeProvinceFromProgram,
  setRegionalProgramLink,
  setRegionalProgramPublished,
} from '@/lib/regional-programs/store';
import { REGIONAL_PROGRAM_SEED, seedRegionalPrograms, type SeedAgency } from '../prisma/regional-programs-seed';
import { requireId } from './helpers/teardown-guard';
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
/** Test-only Düzey 2 codes: real ones start TR1–TR9, TRA, TRB or TRC, so TRY/TRZ never meet one. */
const FIXTURE_NUTS2 = `TRZ${RUN.slice(0, 1).toUpperCase()}`;
const SEEDED_NUTS2 = `TRY${RUN.slice(0, 1).toUpperCase()}`;
const FIXTURE_KEY = `ng635-${RUN}`;
/** A second fixture agency, the "other admin's" target in the removal race (NG-638 E-2). */
const OTHER_KEY = `ng635-other-${RUN}`;
const OTHER_NUTS2 = `TRX${RUN.slice(0, 1).toUpperCase()}`;
/** An agency the seed does not know, handed to seedRegionalPrograms() as its own list. */
const SEEDED_KEY = `ng635-seeded-${RUN}`;
const seededAgency = (provinces: readonly string[]): SeedAgency => ({
  agencyKey: SEEDED_KEY, nameTr: `Tohum ${RUN}`, nameEn: `Seeded ${RUN}`, abbreviation: null, nuts2Code: SEEDED_NUTS2,
  officialUrl: null, verifiedAt: null, verifiedHttpStatus: null, verificationNote: null, published: false, provinces,
});
/** The two provinces the fixture agency borrows from the seed for add/remove/route tests. */
// NG-637 D-4: not Bolu and Sinop. tests/province-lead-route.live.test.ts routes those two in the same database,
// and the two files run side by side. Kocaeli (MARKA) and Balıkesir (GMKA) are routed by no other live test.
const BORROWED = ['Kocaeli', 'Balıkesir'] as const;
const ISTANBUL = 'İstanbul';
const NOW = new Date('2026-12-28T00:00:00Z');
const T: Record<'a' | 'b' | 'nom', string> = { a: '', b: '', nom: '' };
let fixtureId = '';
/** province -> agency id before this file borrowed it; afterAll writes exactly this back. */
let borrowedFrom: Array<{ province: string; programId: string }> = [];

const M18_PILOT = { moduleStates: { create: { moduleId: 'M18', status: 'PILOT' as const, changedBy: 'test fixture (NG-635)' } } };

async function auditOf(type: string, target: string) {
  return admin.auditEvent.findMany({ where: { type, target, actorId: ACTOR } });
}

/** NG-650: the fixture's stored link values now, as the admin's screen would hold them (`expected` of a save). */
async function shown(): Promise<LinkExpectation> {
  const row = await admin.regionalProgram.findUniqueOrThrow({ where: { id: fixtureId }, select: { officialUrl: true, lastVerifiedAt: true, verificationNote: true } });
  return { officialUrl: row.officialUrl, lastVerifiedAt: row.lastVerifiedAt ? row.lastVerifiedAt.toISOString() : null, verificationNote: row.verificationNote };
}

describe.skipIf(!HAS_DB)('NG-635 regional programs (live)', () => {
  beforeAll(async () => {
    // The fixture agency takes two seeded provinces for the duration of the file; afterAll puts them back.
    borrowedFrom = await admin.regionalProgramProvince.findMany({ where: { province: { in: [...BORROWED] } }, select: { province: true, programId: true } });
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
    await admin.regionalProgram.deleteMany({ where: { agencyKey: { in: [FIXTURE_KEY, SEEDED_KEY, OTHER_KEY] } } });
    await admin.tenant.deleteMany({ where: { slug: { startsWith: `ng635-` } } });
    // Put back by hand: the seed no longer gives an existing agency a province (that is the fix under test).
    await admin.regionalProgramProvince.createMany({ data: borrowedFrom });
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
    expect(istka?.verifiedHttpStatus).toBe(200);
    // Not every agency has a short name: the column is nullable in this database too.
    expect(rows.find((r) => r.agencyKey === 'zafer')?.abbreviation).toBeNull();
    expect(rows.find((r) => r.agencyKey === 'karacadag')?.abbreviation).toBeNull();
  });

  test('the database holds the seed table row by row (borrowed provinces aside)', async () => {
    const rows = (await listRegionalPrograms(admin)).filter((r) => r.agencyKey !== FIXTURE_KEY);
    const shape = (nameTr: string, abbreviation: string | null, code: string, provinces: readonly string[]) => ({
      nameTr, abbreviation, code, provinces: provinces.filter((p) => !(BORROWED as readonly string[]).includes(p)).sort(),
    });
    const byCode = (a: { code: string }, b: { code: string }) => (a.code < b.code ? -1 : 1);
    expect(rows.map((r) => shape(r.nameTr, r.abbreviation, r.nuts2Code, r.provinces)).sort(byCode)).toEqual(
      REGIONAL_PROGRAM_SEED.map((a) => shape(a.nameTr, a.abbreviation, a.nuts2Code, a.provinces)).sort(byCode)
    );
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
    // Someone else touched the agency last: the add must stamp its own actor and time on it.
    const old = new Date('2026-01-01T00:00:00Z');
    await admin.regionalProgram.update({ where: { id: fixtureId }, data: { updatedBy: 'someone-else', updatedAt: old } });
    const res = await addProvinceToProgram({ programId: fixtureId, province: BORROWED[0] }, ACTOR);
    expect(res.ok).toBe(true);
    const stamped = await admin.regionalProgram.findUniqueOrThrow({ where: { id: fixtureId } });
    expect(stamped.updatedBy).toBe(ACTOR);
    expect(stamped.updatedAt.getTime()).toBeGreaterThan(old.getTime());
    if (res.ok) expect(res.value.provinces).toEqual([BORROWED[0]]);
    expect(await auditOf(REGIONAL_PROGRAM_AUDIT.provinceAdded, FIXTURE_KEY)).toHaveLength(1);
  });

  test('two concurrent inserts of the same free province: exactly one passes', async () => {
    const province = requireId(BORROWED[1], 'BORROWED[1]');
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
    const old = new Date('2026-01-01T00:00:00Z');
    await admin.regionalProgram.update({ where: { id: fixtureId }, data: { updatedBy: 'someone-else', updatedAt: old } });
    const res = await removeProvinceFromProgram({ programId: fixtureId, province: BORROWED[1] }, ACTOR);
    expect(res.ok).toBe(true);
    const stamped = await admin.regionalProgram.findUniqueOrThrow({ where: { id: fixtureId } });
    expect(stamped.updatedBy).toBe(ACTOR);
    expect(stamped.updatedAt.getTime()).toBeGreaterThan(old.getTime());
    expect(await admin.regionalProgramProvince.findUnique({ where: { province: BORROWED[1] } })).toBeNull();
    expect(await auditOf(REGIONAL_PROGRAM_AUDIT.provinceRemoved, FIXTURE_KEY)).toHaveLength(1);
    const again = await removeProvinceFromProgram({ programId: fixtureId, province: BORROWED[1] }, ACTOR);
    expect(again).toEqual({ ok: false, error: 'province_not_mapped' });
  });

  test('a province moved to another agency before the removal is not removed from it (NG-637 E-1)', async () => {
    // The admin's page still shows Kocaeli under the fixture agency. Another admin moved Kocaeli to OTHER meanwhile.
    const other = await admin.regionalProgram.upsert({
      where: { agencyKey: OTHER_KEY },
      update: {},
      create: { agencyKey: OTHER_KEY, nameTr: `Diğer ${RUN}`, nameEn: `Other ${RUN}`, abbreviation: null, nuts2Code: OTHER_NUTS2, updatedBy: ACTOR },
    });
    const province = requireId(BORROWED[0], 'BORROWED[0]');
    await admin.regionalProgramProvince.upsert({ where: { province }, update: { programId: other.id }, create: { province, programId: other.id } });
    const removedBefore = await auditOf(REGIONAL_PROGRAM_AUDIT.provinceRemoved, FIXTURE_KEY);
    const removedFromOther = await auditOf(REGIONAL_PROGRAM_AUDIT.provinceRemoved, OTHER_KEY);
    try {
      const res = await removeProvinceFromProgram({ programId: fixtureId, province }, ACTOR);
      expect(res).toEqual({ ok: false, error: 'province_not_mapped' });
      // Refused: the mapping is still OTHER's, and no removal row was written for either agency.
      expect((await admin.regionalProgramProvince.findUniqueOrThrow({ where: { province } })).programId).toBe(other.id);
      expect(await auditOf(REGIONAL_PROGRAM_AUDIT.provinceRemoved, FIXTURE_KEY)).toHaveLength(removedBefore.length);
      expect(await auditOf(REGIONAL_PROGRAM_AUDIT.provinceRemoved, OTHER_KEY)).toHaveLength(removedFromOther.length);
    } finally {
      // Kocaeli belongs to the fixture for the rest of the file.
      await admin.regionalProgramProvince.upsert({ where: { province }, update: { programId: fixtureId }, create: { province, programId: fixtureId } });
    }
  });

  test('publishing without a link or a verification date is refused', async () => {
    const res = await setRegionalProgramPublished({ programId: fixtureId, published: true }, ACTOR);
    expect(res).toEqual({ ok: false, error: 'not_verified', programId: fixtureId });
    expect(await auditOf(REGIONAL_PROGRAM_AUDIT.publishedChanged, FIXTURE_KEY)).toHaveLength(0);
  });

  test('a link is stored only when it is https and answered 200', async () => {
    expect(
      await setRegionalProgramLink({ programId: fixtureId, officialUrl: 'http://x.gov.tr', verifiedAt: NOW, verifiedHttpStatus: 200, expected: await shown() }, ACTOR)
    ).toEqual({ ok: false, error: 'invalid_url', programId: fixtureId });
    expect(
      await setRegionalProgramLink({ programId: fixtureId, officialUrl: 'https://x.gov.tr/destek', verifiedAt: NOW, verifiedHttpStatus: 404, expected: await shown() }, ACTOR)
    ).toEqual({ ok: false, error: 'not_verified', programId: fixtureId });
    const ok = await setRegionalProgramLink(
      { programId: fixtureId, officialUrl: 'https://x.gov.tr/destek', verifiedAt: NOW, verifiedHttpStatus: 200, verificationNote: 'test', expected: await shown() },
      ACTOR
    );
    expect(ok.ok).toBe(true);
    expect(await auditOf(REGIONAL_PROGRAM_AUDIT.linkChanged, FIXTURE_KEY)).toHaveLength(1);
  });

  test('a verification note survives a save that leaves it out; clearing it is an explicit null, and the audit keeps both values (NG-637 Ö-1)', async () => {
    // Same day as the other tests (NOW): the date is not what this test is about, and later tests read it.
    const day = NOW;
    const url = 'https://x.gov.tr/destek';
    const noted = await setRegionalProgramLink({ programId: fixtureId, officialUrl: url, verifiedAt: NOW, verifiedHttpStatus: 200, verificationNote: 'Eski not', expected: await shown() }, ACTOR);
    expect(noted).toMatchObject({ ok: true, value: { verificationNote: 'Eski not' } });

    // Only the date changes: the note is not in the request at all, so the store keeps it.
    const kept = await setRegionalProgramLink({ programId: fixtureId, officialUrl: url, verifiedAt: day, verifiedHttpStatus: 200, expected: await shown() }, ACTOR);
    expect(kept).toMatchObject({ ok: true, value: { verificationNote: 'Eski not', lastVerifiedAt: day } });
    const keptAudit = await admin.auditEvent.findFirstOrThrow({
      where: { type: REGIONAL_PROGRAM_AUDIT.linkChanged, target: FIXTURE_KEY, actorId: ACTOR },
      orderBy: { createdAt: 'desc' },
    });
    expect(keptAudit.data).toMatchObject({ from: { verificationNote: 'Eski not' }, to: { verificationNote: 'Eski not' } });

    const cleared = await setRegionalProgramLink({ programId: fixtureId, officialUrl: url, verifiedAt: day, verifiedHttpStatus: 200, verificationNote: null, expected: await shown() }, ACTOR);
    expect(cleared).toMatchObject({ ok: true, value: { verificationNote: null } });
    const clearedAudit = await admin.auditEvent.findFirstOrThrow({
      where: { type: REGIONAL_PROGRAM_AUDIT.linkChanged, target: FIXTURE_KEY, actorId: ACTOR },
      orderBy: { createdAt: 'desc' },
    });
    expect(clearedAudit.data).toMatchObject({ from: { verificationNote: 'Eski not' }, to: { verificationNote: null } });
  });

  test('publish and unpublish decide what the public read returns, without internal fields', async () => {
    // Default client = fabrika_app with no system scope: what the anonymous scorecard page has.
    const publicRow = async () => (await listPublishedRegionalPrograms()).find((r) => r.agencyKey === FIXTURE_KEY);
    expect(await publicRow()).toBeUndefined();

    const on = await setRegionalProgramPublished({ programId: fixtureId, published: true }, ACTOR);
    expect(on).toMatchObject({ ok: true, value: { published: true } });
    // toEqual on the whole object: an extra key (updatedBy, verificationNote, id …) fails here.
    expect(await publicRow()).toEqual({
      agencyKey: FIXTURE_KEY,
      nameTr: `Test ${RUN}`,
      nameEn: `Test ${RUN}`,
      abbreviation: 'NG635',
      nuts2Code: FIXTURE_NUTS2,
      officialUrl: 'https://x.gov.tr/destek',
      lastVerifiedAt: NOW,
      provinces: [BORROWED[0]],
    });

    const off = await setRegionalProgramPublished({ programId: fixtureId, published: false }, ACTOR);
    expect(off).toMatchObject({ ok: true, value: { published: false } });
    expect(await publicRow()).toBeUndefined();
    expect(await auditOf(REGIONAL_PROGRAM_AUDIT.publishedChanged, FIXTURE_KEY)).toHaveLength(2);
  });

  test('the public read returns exactly the published agencies', async () => {
    const published = await admin.regionalProgram.findMany({ where: { published: true }, select: { agencyKey: true }, orderBy: { nuts2Code: 'asc' } });
    const seen = await listPublishedRegionalPrograms();
    expect(published.length).toBeGreaterThan(0);
    expect(seen.map((r) => r.agencyKey)).toEqual(published.map((r) => r.agencyKey));
  });

  test('the public view has only the contract columns and fabrika_app cannot write through it', async () => {
    const columns = await admin.$queryRaw<Array<{ name: string }>>`
      SELECT attname::text AS name FROM pg_attribute
       WHERE attrelid = 'public."PublishedRegionalProgram"'::regclass AND attnum > 0 AND NOT attisdropped ORDER BY 1`;
    expect(columns.map((c) => c.name).sort()).toEqual(
      ['abbreviation', 'agencyKey', 'lastVerifiedAt', 'nameEn', 'nameTr', 'nuts2Code', 'officialUrl', 'provinces']
    );
    const [priv] = await prisma.$queryRaw<Array<{ read: boolean; write: boolean }>>`
      SELECT has_table_privilege('public."PublishedRegionalProgram"', 'SELECT') AS read,
             has_table_privilege('public."PublishedRegionalProgram"', 'INSERT, UPDATE, DELETE, TRUNCATE') AS write`;
    expect(priv).toEqual({ read: true, write: false });
    await expect(prisma.$executeRaw`UPDATE "PublishedRegionalProgram" SET "nameTr" = 'x' WHERE "agencyKey" = ${FIXTURE_KEY}`).rejects.toThrow();
    await expect(prisma.$executeRaw`DELETE FROM "PublishedRegionalProgram" WHERE "agencyKey" = ${FIXTURE_KEY}`).rejects.toThrow();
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

  test('the seed rerun touches no existing agency: a changed name and a moved province stay', async () => {
    const istka = await admin.regionalProgram.findUniqueOrThrow({ where: { agencyKey: 'istka' } });
    await admin.regionalProgram.update({ where: { id: istka.id }, data: { nameTr: 'Yönetici Adı (test)' } });
    try {
      // Kocaeli and Balıkesir are now mapped to the fixture agency, away from the agencies the seed names.
      expect(await seedRegionalPrograms(admin)).toEqual({ agenciesAdded: 0, provincesAdded: 0, provincesSkipped: 0 });
      const moved = await admin.regionalProgramProvince.findMany({ where: { province: { in: [...BORROWED] } } });
      expect(moved.map((m) => m.programId)).toEqual([fixtureId, fixtureId]);
      const after = await admin.regionalProgram.findUniqueOrThrow({ where: { agencyKey: 'istka' } });
      expect(after.nameTr).toBe('Yönetici Adı (test)');
    } finally {
      await admin.regionalProgram.update({ where: { id: istka.id }, data: { nameTr: istka.nameTr } });
    }
  });

  test('a province the admin removed is not brought back by the seed rerun', async () => {
    const res = await removeProvinceFromProgram({ programId: fixtureId, province: BORROWED[1] }, ACTOR);
    expect(res.ok).toBe(true);
    // GMKA exists and the seed lists Balıkesir under it; the province is free, and must stay free.
    expect(await seedRegionalPrograms(admin)).toEqual({ agenciesAdded: 0, provincesAdded: 0, provincesSkipped: 0 });
    expect(await admin.regionalProgramProvince.findUnique({ where: { province: BORROWED[1] } })).toBeNull();
  });

  test('agency and provinces are one transaction: a failed run leaves nothing, the next one completes', async () => {
    // Balıkesir is free (test above), Kocaeli belongs to the fixture. The bad spelling fails the province CHECK.
    await expect(seedRegionalPrograms(admin, [seededAgency([BORROWED[1], 'Geçersiz İl'])])).rejects.toThrow();
    expect(await admin.regionalProgram.findUnique({ where: { agencyKey: SEEDED_KEY } })).toBeNull();
    expect(await admin.regionalProgramProvince.findUnique({ where: { province: BORROWED[1] } })).toBeNull();

    expect(await seedRegionalPrograms(admin, [seededAgency(BORROWED)])).toEqual({ agenciesAdded: 1, provincesAdded: 1, provincesSkipped: 1 });
    const seeded = await admin.regionalProgram.findUniqueOrThrow({ where: { agencyKey: SEEDED_KEY }, include: { provinces: true } });
    expect(seeded.provinces.map((p) => p.province)).toEqual([BORROWED[1]]);
    const bolu = await admin.regionalProgramProvince.findUniqueOrThrow({ where: { province: BORROWED[0] } });
    expect(bolu.programId).toBe(fixtureId);
  });

  // NG-638 (review of PR 686). The races below are deterministic: `raceAgainst` keeps one transaction open
  // at the point where it has changed (or locked) a row, starts the racing call, and commits only after the
  // racer had time to reach that row. Without the fix under test the racer does not wait and writes over it.
  test('the seed rerun leaves an admin-changed link and publish state as they are (NG-638 Ö-3)', async () => {
    const istka = await admin.regionalProgram.findUniqueOrThrow({ where: { agencyKey: 'istka' } });
    const changedUrl = 'https://istka.org.tr/yonetici-degisikligi';
    await admin.regionalProgram.update({ where: { id: istka.id }, data: { officialUrl: changedUrl, published: false } });
    try {
      expect(await seedRegionalPrograms(admin)).toEqual({ agenciesAdded: 0, provincesAdded: 0, provincesSkipped: 0 });
      const after = await admin.regionalProgram.findUniqueOrThrow({ where: { agencyKey: 'istka' } });
      expect(after.officialUrl).toBe(changedUrl);
      expect(after.published).toBe(false);
    } finally {
      await admin.regionalProgram.update({ where: { id: istka.id }, data: { officialUrl: istka.officialUrl, published: istka.published } });
    }
  });

  test('bulk route waits for an M18 close of its target and then refuses it (NG-638 Ö-4: tenant lock)', async () => {
    const closing = await admin.tenant.create({
      data: { ...M18_PILOT, name: `ng635-c-${RUN}`, slug: `ng635-c-${RUN}`, country: 'TR', orgType: 'CONSULTANCY', kind: 'ORGANIZATION' },
    });
    // Fixture state: Kocaeli is mapped and routed to T.a. The bulk asks to move it to `closing`.
    await admin.provinceLeadRoute.deleteMany({ where: { province: { in: [...BORROWED] } } });
    await admin.provinceLeadRoute.create({ data: { province: BORROWED[0], targetTenantId: T.a, active: true, updatedBy: ACTOR } });
    const movesBefore = await auditOf(PROVINCE_ROUTE_AUDIT.moved, BORROWED[0]);
    const res = await raceAgainst(
      async (tx) => {
        await tx.$queryRaw`SELECT id FROM "Tenant" WHERE id = ${closing.id} FOR UPDATE`;
        await tx.moduleState.updateMany({ where: { tenantId: requireId(closing.id, 'closing.id'), moduleId: 'M18' }, data: { status: 'OFF' } });
      },
      () => bulkRouteRegionalProgram({ programId: fixtureId, targetTenantId: closing.id, overwrite: true, apply: true }, ACTOR)
    );
    expect(res).toEqual({ ok: false, error: 'tenant_ineligible' });
    expect(await admin.provinceLeadRoute.count({ where: { targetTenantId: closing.id } })).toBe(0);
    expect(await auditOf(PROVINCE_ROUTE_AUDIT.moved, BORROWED[0])).toHaveLength(movesBefore.length);
  });

  test('a province moved by another admin between the read and the delete is not removed (NG-638 E-2)', async () => {
    const other = await admin.regionalProgram.upsert({
      where: { agencyKey: OTHER_KEY },
      update: {},
      create: { agencyKey: OTHER_KEY, nameTr: `Diğer ${RUN}`, nameEn: `Other ${RUN}`, abbreviation: null, nuts2Code: OTHER_NUTS2, updatedBy: ACTOR },
    });
    const province = requireId(BORROWED[1], 'BORROWED[1]');
    await admin.regionalProgramProvince.upsert({ where: { province }, update: { programId: fixtureId }, create: { province, programId: fixtureId } });
    const removedBefore = await auditOf(REGIONAL_PROGRAM_AUDIT.provinceRemoved, FIXTURE_KEY);
    const res = await raceAgainst(
      (tx) => tx.regionalProgramProvince.update({ where: { province }, data: { programId: other.id } }).then(() => undefined),
      () => removeProvinceFromProgram({ programId: fixtureId, province }, ACTOR)
    );
    expect(res).toEqual({ ok: false, error: 'province_not_mapped' });
    // The other admin's mapping survives, and nothing was audited as removed from the fixture agency.
    expect((await admin.regionalProgramProvince.findUniqueOrThrow({ where: { province } })).programId).toBe(other.id);
    expect(await auditOf(REGIONAL_PROGRAM_AUDIT.provinceRemoved, FIXTURE_KEY)).toHaveLength(removedBefore.length);
  });

  test('two removals of one province at once: one passes, the other is province_not_mapped, not a raw error (NG-638 E-2)', async () => {
    const province = requireId(BORROWED[1], 'BORROWED[1]');
    await admin.regionalProgramProvince.upsert({ where: { province }, update: { programId: fixtureId }, create: { province, programId: fixtureId } });
    const removedBefore = await auditOf(REGIONAL_PROGRAM_AUDIT.provinceRemoved, FIXTURE_KEY);
    const results = await Promise.all([
      removeProvinceFromProgram({ programId: fixtureId, province }, ACTOR),
      removeProvinceFromProgram({ programId: fixtureId, province }, ACTOR),
    ]);
    expect(results.filter((r) => r.ok)).toHaveLength(1);
    expect(results.filter((r) => !r.ok)).toEqual([{ ok: false, error: 'province_not_mapped' }]);
    expect(await admin.regionalProgramProvince.findUnique({ where: { province } })).toBeNull();
    expect(await auditOf(REGIONAL_PROGRAM_AUDIT.provinceRemoved, FIXTURE_KEY)).toHaveLength(removedBefore.length + 1);
  });

  test('bulk route: a route closed meanwhile is not reported as moved; the whole run is undone (NG-638 Ö-1)', async () => {
    // Balıkesir: mapped to the fixture, routed to T.b, which the bulk moves to T.a. Another admin closes the route first.
    const province = requireId(BORROWED[1], 'BORROWED[1]');
    await admin.regionalProgramProvince.upsert({ where: { province }, update: { programId: fixtureId }, create: { province, programId: fixtureId } });
    await admin.provinceLeadRoute.updateMany({ where: { province, active: true }, data: { active: false } });
    await admin.provinceLeadRoute.create({ data: { province, targetTenantId: T.b, active: true, updatedBy: ACTOR } });
    const movedBefore = await auditOf(PROVINCE_ROUTE_AUDIT.moved, province);
    const res = await raceAgainst(
      (tx) => tx.provinceLeadRoute.updateMany({ where: { province, active: true }, data: { active: false } }).then(() => undefined),
      () => bulkRouteRegionalProgram({ programId: fixtureId, targetTenantId: T.a, overwrite: true, apply: true }, ACTOR)
    );
    expect(res).toEqual({ ok: false, error: 'concurrent_change' });
    const route = await admin.provinceLeadRoute.findFirstOrThrow({ where: { province }, orderBy: { updatedAt: 'desc' } });
    expect(route).toMatchObject({ active: false, targetTenantId: T.b });
    expect(await auditOf(PROVINCE_ROUTE_AUDIT.moved, province)).toHaveLength(movedBefore.length);
  });

  test('bulk route: an empty province taken by another route meanwhile gives concurrent_change, not a raw P2002 (NG-638 Ö-2)', async () => {
    const province = requireId(BORROWED[1], 'BORROWED[1]');
    // Balıkesir: mapped to the fixture, no active route (the test above closed it). The other admin inserts an active route first.
    await admin.regionalProgramProvince.upsert({ where: { province }, update: { programId: fixtureId }, create: { province, programId: fixtureId } });
    await admin.provinceLeadRoute.updateMany({ where: { province, active: true }, data: { active: false } });
    const setBefore = await auditOf(PROVINCE_ROUTE_AUDIT.set, province);
    const res = await raceAgainst(
      (tx) => tx.provinceLeadRoute.create({ data: { province, targetTenantId: T.b, active: true, updatedBy: ACTOR } }).then(() => undefined),
      () => bulkRouteRegionalProgram({ programId: fixtureId, targetTenantId: T.a, overwrite: false, apply: true }, ACTOR)
    );
    expect(res).toEqual({ ok: false, error: 'concurrent_change' });
    expect(await admin.provinceLeadRoute.findMany({ where: { province, active: true } })).toMatchObject([{ targetTenantId: T.b }]);
    expect(await auditOf(PROVINCE_ROUTE_AUDIT.set, province)).toHaveLength(setBefore.length);
  });

  test('bulk route vs a transaction that locks the same two tenants in reverse order: concurrent_change, nothing written (NG-637 D-2)', async () => {
    // Kocaeli is mapped to the fixture and routed to T.b; the bulk moves it to T.a, so both tenant rows are wanted.
    // The bulk takes the lower id first (lockTenantRows sorts); the counter takes the higher one first and, once the
    // bulk is waiting for it, asks for the lower one: a real deadlock. Postgres aborts the bulk, which waited first.
    const [lo, hi] = [T.a, T.b].sort() as [string, string];
    await addProvinceToProgram({ programId: fixtureId, province: BORROWED[0] }, ACTOR);
    await admin.provinceLeadRoute.deleteMany({ where: { province: { in: [...BORROWED] } } });
    await admin.provinceLeadRoute.create({ data: { province: BORROWED[0], targetTenantId: T.b, active: true, updatedBy: ACTOR } });
    const setBefore = await auditOf(PROVINCE_ROUTE_AUDIT.set, BORROWED[0]);
    const movedBefore = await auditOf(PROVINCE_ROUTE_AUDIT.moved, BORROWED[0]);

    const counter = admin.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT id FROM "Tenant" WHERE id = ${hi} FOR UPDATE`;
      await sleep(600); // the bulk starts ~300 ms after this, takes lo and waits for hi by now
      await tx.$queryRaw`SELECT id FROM "Tenant" WHERE id = ${lo} FOR UPDATE`;
    });
    await sleep(300);
    const bulk = bulkRouteRegionalProgram({ programId: fixtureId, targetTenantId: T.a, overwrite: true, apply: true }, ACTOR);
    const [res] = await Promise.all([bulk, counter]);

    expect(res).toEqual({ ok: false, error: 'concurrent_change' });
    const route = await admin.provinceLeadRoute.findMany({ where: { province: BORROWED[0] } });
    expect(route).toMatchObject([{ active: true, targetTenantId: T.b }]);
    expect(await auditOf(PROVINCE_ROUTE_AUDIT.moved, BORROWED[0])).toHaveLength(movedBefore.length);
    expect(await auditOf(PROVINCE_ROUTE_AUDIT.set, BORROWED[0])).toHaveLength(setBefore.length);
  });

  test('bulk route re-reads after its locks: a route that moved to a third tenant while the bulk waited is moved from there (NG-646 N-2: second lock turn)', async () => {
    // Timeline. The bulk's first read sees Kocaeli on T.b; it then locks {T.a, T.b} and waits for T.b. Counter 1 holds
    // T.b, moves Kocaeli to `third` and commits. Only then the bulk gets T.b and reads again: `third` is a new target and
    // the loop must lock it. Counter 2 holds `third` until the test releases it. So the bulk can finish only after
    // counter 2 has let go: that is the second turn waiting. A single pass takes no lock on `third` and finishes at the
    // first commit, before counter 2 is released, which this test catches.
    const third = await admin.tenant.create({
      data: { name: `ng635-c2-${RUN}`, slug: `ng635-c2-${RUN}`, country: 'TR', orgType: 'CONSULTANCY', kind: 'ORGANIZATION' },
    });
    await addProvinceToProgram({ programId: fixtureId, province: BORROWED[0] }, ACTOR);
    await admin.provinceLeadRoute.deleteMany({ where: { province: { in: [...BORROWED] } } });
    await admin.provinceLeadRoute.create({ data: { province: BORROWED[0], targetTenantId: T.b, active: true, updatedBy: ACTOR } });
    const movedBefore = await auditOf(PROVINCE_ROUTE_AUDIT.moved, BORROWED[0]);

    // Order, by events and not by delays: counter 2 holds `third`; counter 1 holds T.b; the bulk starts and waits on
    // T.b (pg_locks names counter 1's transaction); counter 1 moves Kocaeli and commits; the bulk then asks for `third`
    // and waits on counter 2's transaction. The test releases counter 2 only once that wait is seen.
    let xid1 = '';
    let xid2 = '';
    let holding1 = false;
    let holding2 = false;
    let thirdReleased = 0;
    let bulkDone = 0;
    let releaseThird!: () => void;
    const thirdGate = new Promise<void>((resolve) => (releaseThird = resolve));
    const counter2 = admin
      .$transaction(async (tx) => {
        xid2 = await xidOf(tx);
        // FOR NO KEY UPDATE, not FOR UPDATE: counter 1's move to `third` checks the foreign key with FOR KEY SHARE, which
        // FOR NO KEY UPDATE does not block (FOR UPDATE would, and counter 1 would then wait here before the bulk starts).
        // The bulk's lockTenantRows takes FOR UPDATE, which does conflict with it.
        await tx.$queryRaw`SELECT id FROM "Tenant" WHERE id = ${third.id} FOR NO KEY UPDATE`;
        holding2 = true;
        await thirdGate;
      })
      .then(() => {
        thirdReleased = Date.now();
      });
    await waitUntil(() => holding2);
    const counter1 = admin.$transaction(async (tx) => {
      xid1 = await xidOf(tx);
      await tx.$queryRaw`SELECT id FROM "Tenant" WHERE id = ${T.b} FOR UPDATE`;
      holding1 = true;
      await waitUntil(() => waitingOn(xid1)); // the bulk reads (T.b), then waits for this lock
      // Only Kocaeli has an active route here: the test's start deleted every BORROWED route, and Balıkesir got none.
      await tx.provinceLeadRoute.updateMany({ where: { province: { in: [...BORROWED] }, active: true }, data: { targetTenantId: third.id, updatedBy: ACTOR } });
    });
    await waitUntil(() => holding1);
    const bulk = bulkRouteRegionalProgram({ programId: fixtureId, targetTenantId: T.a, overwrite: true, apply: true }, ACTOR).then((r) => {
      bulkDone = Date.now();
      return r;
    });
    // The second turn: after counter 1 commits, the bulk must wait on counter 2 for `third`. A single pass never does.
    const waitedForThird = await waitUntil(() => waitingOn(xid2));
    releaseThird();
    const [res] = await Promise.all([bulk, counter1, counter2]);

    expect(waitedForThird, 'the bulk never waited for the third tenant: the lock loop ran a single turn').toBe(true);
    // Any other unrouted province of the fixture is filled too (applied may be 2); what this test pins is Kocaeli.
    expect(res).toMatchObject({ ok: true });
    expect(bulkDone).toBeGreaterThanOrEqual(thirdReleased);
    const route = await admin.provinceLeadRoute.findMany({ where: { province: BORROWED[0] } });
    expect(route).toMatchObject([{ active: true, targetTenantId: T.a }]);
    const moved = await auditOf(PROVINCE_ROUTE_AUDIT.moved, BORROWED[0]);
    expect(moved).toHaveLength(movedBefore.length + 1);
    const fromThird = moved.filter((m) => (m.data as { fromTenantId?: unknown } | null)?.fromTenantId === third.id);
    expect(fromThird).toHaveLength(1);
    expect(fromThird[0]?.data).toMatchObject({ fromTenantId: third.id, toTenantId: T.a });
  });

  test('bulk apply with the previewed plan: a province routed after the preview is refused, nothing written (NG-637 Ö-2, Zonguldak case)', async () => {
    // The fixture holds Kocaeli and Balıkesir, both free of an active route. The admin previews: both are empty.
    for (const province of BORROWED) {
      await admin.regionalProgramProvince.upsert({ where: { province }, update: { programId: fixtureId }, create: { province, programId: fixtureId } });
    }
    await admin.provinceLeadRoute.updateMany({ where: { province: { in: [...BORROWED] }, active: true }, data: { active: false } });
    const shown = await bulkRouteRegionalProgram({ programId: fixtureId, targetTenantId: T.a, overwrite: true, apply: false }, ACTOR);
    if (!shown.ok) throw new Error('the preview must succeed');
    expect(shown.value.preview.empty).toEqual(expect.arrayContaining([BORROWED[0], BORROWED[1]]));

    // Another admin routes Balıkesir to a third consultancy after the admin saw the preview (overwrite is on).
    await admin.provinceLeadRoute.create({ data: { province: BORROWED[1], targetTenantId: T.b, active: true, updatedBy: ACTOR } });
    const setBefore = await auditOf(PROVINCE_ROUTE_AUDIT.set, BORROWED[0]);
    const movedBefore = await auditOf(PROVINCE_ROUTE_AUDIT.moved, BORROWED[1]);
    const refused = await bulkRouteRegionalProgram({ programId: fixtureId, targetTenantId: T.a, overwrite: true, apply: true, expected: shown.value.preview }, ACTOR);
    expect(refused).toEqual({ ok: false, error: 'concurrent_change' });
    // Nothing written: Kocaeli has no route, Balıkesir still belongs to the other consultancy, no audit row was added.
    expect(await admin.provinceLeadRoute.count({ where: { province: BORROWED[0], active: true } })).toBe(0);
    expect(await admin.provinceLeadRoute.findMany({ where: { province: BORROWED[1], active: true } })).toMatchObject([{ targetTenantId: T.b }]);
    expect(await auditOf(PROVINCE_ROUTE_AUDIT.set, BORROWED[0])).toHaveLength(setBefore.length);
    expect(await auditOf(PROVINCE_ROUTE_AUDIT.moved, BORROWED[1])).toHaveLength(movedBefore.length);

    // The same admin, with the plan as it is now, applies: the server writes what it computes.
    const current = await bulkRouteRegionalProgram({ programId: fixtureId, targetTenantId: T.a, overwrite: true, apply: false }, ACTOR);
    if (!current.ok) throw new Error('the second preview must succeed');
    const expectedWrites = current.value.preview.empty.length + current.value.preview.alreadyRouted.filter((r) => !r.same).length;
    const applied = await bulkRouteRegionalProgram({ programId: fixtureId, targetTenantId: T.a, overwrite: true, apply: true, expected: current.value.preview }, ACTOR);
    expect(applied).toEqual({ ok: true, value: { preview: current.value.preview, applied: expectedWrites } });
    expect(await admin.provinceLeadRoute.findMany({ where: { province: BORROWED[1], active: true } })).toMatchObject([{ targetTenantId: T.a }]);
  });

  test('two concurrent unpublish calls write one audit row (NG-638 Ö-5)', async () => {
    await setRegionalProgramLink({ programId: fixtureId, officialUrl: 'https://x.gov.tr/destek', verifiedAt: NOW, verifiedHttpStatus: 200, expected: await shown() }, ACTOR);
    expect(await setRegionalProgramPublished({ programId: fixtureId, published: true }, ACTOR)).toMatchObject({ ok: true });
    const before = await auditOf(REGIONAL_PROGRAM_AUDIT.publishedChanged, FIXTURE_KEY);
    const results = await raceAgainst(
      lockProgramRowInTx(fixtureId),
      () => Promise.all([setRegionalProgramPublished({ programId: fixtureId, published: false }, ACTOR), setRegionalProgramPublished({ programId: fixtureId, published: false }, ACTOR)])
    );
    expect(results.every((r) => r.ok)).toBe(true);
    expect((await admin.regionalProgram.findUniqueOrThrow({ where: { id: fixtureId } })).published).toBe(false);
    expect((await auditOf(REGIONAL_PROGRAM_AUDIT.publishedChanged, FIXTURE_KEY)).length - before.length).toBe(1);
  });

  test('two concurrent link changes from the same screen: one is written, the other is refused under the lock and writes no audit row (NG-638 Ö-5, NG-650)', async () => {
    const first = 'https://x.gov.tr/ng635-a';
    const second = 'https://x.gov.tr/ng635-b';
    const before = await auditOf(REGIONAL_PROGRAM_AUDIT.linkChanged, FIXTURE_KEY);
    // Both saves were drawn from the same stored values, read before the race.
    const seen = await shown();
    const results = await raceAgainst(
      lockProgramRowInTx(fixtureId),
      () =>
        Promise.all([
          setRegionalProgramLink({ programId: fixtureId, officialUrl: first, verifiedAt: NOW, verifiedHttpStatus: 200, expected: seen }, ACTOR),
          setRegionalProgramLink({ programId: fixtureId, officialUrl: second, verifiedAt: NOW, verifiedHttpStatus: 200, expected: seen }, ACTOR),
        ])
    );
    expect(results.filter((r) => r.ok)).toHaveLength(1);
    expect(results.filter((r) => !r.ok)).toEqual([{ ok: false, error: 'concurrent_change', programId: fixtureId }]);
    const added = (await auditOf(REGIONAL_PROGRAM_AUDIT.linkChanged, FIXTURE_KEY)).filter((r) => !before.some((b) => b.id === r.id));
    const links = added.map((r) => r.data as { from: { officialUrl: string | null }; to: { officialUrl: string } });
    expect(links).toHaveLength(1);
    expect(links[0]?.from.officialUrl).toBe(seen.officialUrl);
  });

  test('NG-650: a save drawn from values another admin has since replaced is refused, writes nothing, and keeps the other admin\'s note', async () => {
    const drawn = await shown();
    const other = 'https://x.gov.tr/ng650-diger';
    expect(
      await setRegionalProgramLink({ programId: fixtureId, officialUrl: other, verifiedAt: NOW, verifiedHttpStatus: 200, verificationNote: 'Diğer yöneticinin notu', expected: await shown() }, ACTOR)
    ).toMatchObject({ ok: true, value: { officialUrl: other } });
    const auditBefore = (await auditOf(REGIONAL_PROGRAM_AUDIT.linkChanged, FIXTURE_KEY)).length;

    const stale = await setRegionalProgramLink(
      { programId: fixtureId, officialUrl: 'https://x.gov.tr/ng650-benim', verifiedAt: NOW, verifiedHttpStatus: 200, verificationNote: 'Benim notum', expected: drawn },
      ACTOR
    );
    expect(stale).toEqual({ ok: false, error: 'concurrent_change', programId: fixtureId });
    const row = await admin.regionalProgram.findUniqueOrThrow({ where: { id: fixtureId } });
    expect(row).toMatchObject({ officialUrl: other, verificationNote: 'Diğer yöneticinin notu' });
    expect((await auditOf(REGIONAL_PROGRAM_AUDIT.linkChanged, FIXTURE_KEY)).length).toBe(auditBefore);
  });
});

type AdminTx = Prisma.TransactionClient;
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** Holds an agency row lock (the state a concurrent admin write would have) for the race that follows. */
function lockProgramRowInTx(programId: string): (tx: AdminTx) => Promise<void> {
  return async (tx) => {
    await tx.$queryRaw`SELECT id FROM "RegionalProgram" WHERE id = ${programId} FOR UPDATE`;
  };
}

/** The transaction id (32 bits) of `tx`: a session that waits for that transaction names it in pg_locks. */
async function xidOf(tx: AdminTx): Promise<string> {
  const rows = await tx.$queryRaw<{ x: string }[]>`SELECT (txid_current() % 4294967296)::text AS x`;
  return rows[0]!.x;
}

/** True while some session waits (pg_locks, not granted) for the transaction `xid`. Event-based: no fixed delay. */
async function waitingOn(xid: string): Promise<boolean> {
  const rows = await admin.$queryRaw<{ n: number }[]>`SELECT count(*)::int AS n FROM pg_locks
    WHERE locktype = 'transactionid' AND NOT granted AND transactionid::text = ${xid}`;
  return rows[0]!.n > 0;
}

/** Polls `check` every 20 ms until it is true, or until `timeoutMs`; returns the last answer. */
async function waitUntil(check: () => boolean | Promise<boolean>, timeoutMs = 15_000): Promise<boolean> {
  const end = Date.now() + timeoutMs;
  for (;;) {
    if (await check()) return true;
    if (Date.now() >= end) return false;
    await sleep(20);
  }
}

/**
 * Runs `hold` in an open transaction, starts `race` while that transaction has not committed, lets the
 * race reach the locked or changed row, then commits `hold`. The sleeps only give the racer time to arrive.
 */
async function raceAgainst<T>(hold: (tx: AdminTx) => Promise<void>, race: () => Promise<T>): Promise<T> {
  let release!: () => void;
  const gate = new Promise<void>((resolve) => (release = resolve));
  const holder = admin.$transaction(async (tx) => {
    await hold(tx);
    await gate;
  });
  await sleep(300);
  const pending = race();
  await sleep(300);
  release();
  await holder;
  return pending;
}
