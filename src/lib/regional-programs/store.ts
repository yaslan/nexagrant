import type { Prisma } from '@prisma/client';
import { systemDbClient, prisma } from '@/lib/db';
import { withSystemScopeOn, type SystemTx } from '@/lib/system-scope';
import { parseProvince } from '@/lib/readiness/share';
import { requireActionId } from '@/lib/required-id';
import { PROVINCE_ROUTE_AUDIT } from '@/core/contracts/lead-routing';
import {
  REGIONAL_PROGRAM_AUDIT,
  type AddProvinceInput,
  type BulkRouteInput,
  type BulkRouteResult,
  type LinkExpectation,
  type PublishedRegionalProgram,
  type RegionalProgramResult,
  type RegionalProgramRow,
  type RemoveProvinceInput,
  type SetLinkInput,
  type SetPublishedInput,
} from '@/core/contracts/regional-programs';
import { eligibleTenant, lockTenantRows } from '@/lib/leads/province-route';
import { canPublish, isVerifiedStatus, isWriteConflict, planBulkRoute, samePreview, validateOfficialUrl } from './rules';

/**
 * NG-635 — bölgesel programlar (kalkınma ajansları) ve il eşlemesi. Platform verisi: her erişim
 * `withSystemScopeOn('platform-admin')` içinde (tablonun tek RLS politikası `system_scope`).
 * Çağıran `requirePlatformAdmin()` geçmiş olmalı. Her değişiklik, denetim satırıyla AYNI işlemde
 * yazılır (eski ve yeni değer). Denetim satırı ajans/il/kiracı kimliklerinin yanında doğrulama notunu da taşır:
 * not serbest metindir (yönetici yazar, en çok 500 karakter), bu yüzden kişisel veri girilmemeli; sistem denetlemez.
 */

type ProgramRecord = Prisma.RegionalProgramGetPayload<{ include: { provinces: { select: { province: true } } } }>;

const programInclude = { provinces: { select: { province: true }, orderBy: { province: 'asc' } } } satisfies Prisma.RegionalProgramInclude;

function toRow(p: ProgramRecord): RegionalProgramRow {
  return {
    id: p.id,
    agencyKey: p.agencyKey,
    nameTr: p.nameTr,
    nameEn: p.nameEn,
    abbreviation: p.abbreviation,
    nuts2Code: p.nuts2Code,
    officialUrl: p.officialUrl,
    lastVerifiedAt: p.lastVerifiedAt,
    verifiedHttpStatus: p.verifiedHttpStatus,
    verificationNote: p.verificationNote,
    published: p.published,
    updatedBy: p.updatedBy,
    updatedAt: p.updatedAt,
    provinces: p.provinces.map((x) => x.province),
  };
}

/** Tüm ajanslar (26), illeriyle birlikte; kod sırasına göre. */
export async function listRegionalPrograms(db: typeof prisma = systemDbClient()): Promise<RegionalProgramRow[]> {
  return withSystemScopeOn(db, 'platform-admin', 'regional-program.list', async (tx) => {
    const rows = await tx.regionalProgram.findMany({ include: programInclude, orderBy: { nuts2Code: 'asc' } });
    return rows.map(toRow);
  });
}

/**
 * Yayındaki ajanslar, herkese açık karne sayfası için (sunucudan çağrılır, oturum gerekmez).
 * Yönetici kapsamı AÇILMAZ: `"PublishedRegionalProgram"` görünümü okunur
 * (add-regional-programs.sql). Yayında olmayan satırı ve iç alanları veritabanı süzer.
 */
export async function listPublishedRegionalPrograms(db: Pick<typeof prisma, '$queryRaw'> = prisma): Promise<PublishedRegionalProgram[]> {
  return db.$queryRaw<PublishedRegionalProgram[]>`
    SELECT "agencyKey", "nameTr", "nameEn", abbreviation, "nuts2Code", "officialUrl", "lastVerifiedAt", provinces
      FROM "PublishedRegionalProgram"
     ORDER BY "nuts2Code"`;
}

async function loadProgram(tx: SystemTx, programId: string): Promise<ProgramRecord | null> {
  return tx.regionalProgram.findUnique({ where: { id: programId }, include: programInclude });
}

/**
 * NG-638 Ö-5: locks the agency row before its current value is read. Two concurrent publish or link
 * changes then run one after the other: the second reads what the first committed, so it writes one
 * audit row (no-op when the state already matches) and its `from` value is not stale.
 */
async function lockProgramRow(tx: SystemTx, programId: string): Promise<void> {
  await tx.$queryRaw`SELECT id FROM "RegionalProgram" WHERE id = ${programId} FOR UPDATE`;
}

/** Raised inside the bulk transaction when a concurrent change invalidated what it read: the whole transaction rolls back. */
class ConcurrentChangeError extends Error {}

/** Bir ilin ajansa bağlanması. Bağlıysa açık hata (sessizce taşınmaz). */
export async function addProvinceToProgram(
  input: AddProvinceInput,
  actorId: string,
  db: typeof prisma = systemDbClient()
): Promise<RegionalProgramResult<RegionalProgramRow>> {
  const province = parseProvince(input.province);
  if (!province) return { ok: false, error: 'province_invalid' };
  try {
    return await withSystemScopeOn(db, 'platform-admin', 'regional-program.province.add', async (tx): Promise<RegionalProgramResult<RegionalProgramRow>> => {
      const program = await loadProgram(tx, input.programId);
      if (!program) return { ok: false, error: 'program_not_found', programId: input.programId };
      const owner = await tx.regionalProgramProvince.findUnique({ where: { province }, select: { programId: true } });
      if (owner) return { ok: false, error: 'province_already_mapped', programId: owner.programId };
      await tx.regionalProgramProvince.create({ data: { province, programId: program.id } });
      await tx.regionalProgram.update({ where: { id: program.id }, data: { updatedBy: actorId } });
      await tx.auditEvent.create({
        data: {
          tenantId: null,
          actorId,
          type: REGIONAL_PROGRAM_AUDIT.provinceAdded,
          target: program.agencyKey,
          data: { programId: program.id, agencyKey: program.agencyKey, province },
        },
      });
      const fresh = await loadProgram(tx, program.id);
      return { ok: true, value: toRow(fresh!) };
    });
  } catch (err) {
    // Two inserts for the same province: the unique index lets one commit; the other fails here and
    // its whole transaction rolls back (no audit row without its change).
    if (isUniqueViolation(err)) return { ok: false, error: 'province_already_mapped' };
    throw err;
  }
}

/** İlin ajans bağlantısını kaldırır. Yalnız eşlemeyi siler; yönlendirme (ProvinceLeadRoute) ayrıdır. */
export async function removeProvinceFromProgram(
  input: RemoveProvinceInput,
  actorId: string,
  db: typeof prisma = systemDbClient()
): Promise<RegionalProgramResult<RegionalProgramRow>> {
  const province = parseProvince(input.province);
  if (!province) return { ok: false, error: 'province_invalid' };
  return withSystemScopeOn(db, 'platform-admin', 'regional-program.province.remove', async (tx): Promise<RegionalProgramResult<RegionalProgramRow>> => {
    const program = await loadProgram(tx, input.programId);
    if (!program) return { ok: false, error: 'program_not_found', programId: input.programId };
    // NG-637 E-1: the admin named this agency. A province moved to another agency since the page was drawn is not
    // removed from it: the delete is conditional on the named agency, in this same transaction (a concurrent move
    // makes it wait, then count 0). The program id is the primary key of the row loadProgram just read.
    const programId = requireActionId(program.id, 'programId');
    const removed = await tx.regionalProgramProvince.deleteMany({ where: { province, programId } });
    if (removed.count === 0) return { ok: false, error: 'province_not_mapped' };
    await tx.regionalProgram.update({ where: { id: program.id }, data: { updatedBy: actorId } });
    await tx.auditEvent.create({
      data: {
        tenantId: null,
        actorId,
        type: REGIONAL_PROGRAM_AUDIT.provinceRemoved,
        target: program.agencyKey,
        data: { programId: program.id, agencyKey: program.agencyKey, province },
      },
    });
    const fresh = await loadProgram(tx, program.id);
    return { ok: true, value: toRow(fresh!) };
  });
}

/**
 * Destekler bağlantısı ve doğrulama tarihi. Yalnız HTTP 200 kabul edilir; başka durum saklanmaz,
 * ajans yayında kalmaz. Yayındaki bir ajansın bağlantısı değişirse `published` olduğu gibi kalır
 * (yeni bağlantı zaten doğrulanmıştır).
 */
export async function setRegionalProgramLink(
  input: SetLinkInput,
  actorId: string,
  db: typeof prisma = systemDbClient()
): Promise<RegionalProgramResult<RegionalProgramRow>> {
  const officialUrl = validateOfficialUrl(input.officialUrl);
  if (!officialUrl) return { ok: false, error: 'invalid_url', programId: input.programId };
  if (!isVerifiedStatus(input.verifiedHttpStatus)) return { ok: false, error: 'not_verified', programId: input.programId };
  return withSystemScopeOn(db, 'platform-admin', 'regional-program.link', async (tx): Promise<RegionalProgramResult<RegionalProgramRow>> => {
    await lockProgramRow(tx, input.programId);
    const before = await loadProgram(tx, input.programId);
    if (!before) return { ok: false, error: 'program_not_found', programId: input.programId };
    // NG-650: the admin saved what the screen showed. If the row moved on since (another tab or admin), nothing is
    // written: the draft is not applied over a newer note or link. Checked under the row lock, before any write.
    if (!sameLinkState(input.expected, before)) return { ok: false, error: 'concurrent_change', programId: before.id };
    // NG-637 Ö-1: no note in the request keeps the stored one; null clears it on purpose.
    const verificationNote = input.verificationNote === undefined ? before.verificationNote : input.verificationNote;
    await tx.regionalProgram.update({
      where: { id: before.id },
      data: {
        officialUrl,
        lastVerifiedAt: input.verifiedAt,
        verifiedHttpStatus: input.verifiedHttpStatus,
        verificationNote,
        updatedBy: actorId,
      },
    });
    await tx.auditEvent.create({
      data: {
        tenantId: null,
        actorId,
        type: REGIONAL_PROGRAM_AUDIT.linkChanged,
        target: before.agencyKey,
        data: {
          programId: before.id,
          agencyKey: before.agencyKey,
          from: {
            officialUrl: before.officialUrl,
            lastVerifiedAt: before.lastVerifiedAt,
            verifiedHttpStatus: before.verifiedHttpStatus,
            verificationNote: before.verificationNote,
          },
          to: { officialUrl, lastVerifiedAt: input.verifiedAt, verifiedHttpStatus: input.verifiedHttpStatus, verificationNote },
        },
      },
    });
    const fresh = await loadProgram(tx, before.id);
    return { ok: true, value: toRow(fresh!) };
  });
}

/** NG-650: the stored link values equal what the screen showed (date compared as an instant, null matches null). */
function sameLinkState(expected: LinkExpectation, before: ProgramRecord): boolean {
  const dateSame =
    expected.lastVerifiedAt === null || before.lastVerifiedAt === null
      ? expected.lastVerifiedAt === before.lastVerifiedAt
      : before.lastVerifiedAt.getTime() === Date.parse(expected.lastVerifiedAt);
  return expected.officialUrl === before.officialUrl && dateSame && expected.verificationNote === before.verificationNote;
}

/** Yayına alma yalnız bağlantı + doğrulama tarihi dolu ajansta. Yayından kaldırma her zaman serbest. */
export async function setRegionalProgramPublished(
  input: SetPublishedInput,
  actorId: string,
  db: typeof prisma = systemDbClient()
): Promise<RegionalProgramResult<RegionalProgramRow>> {
  return withSystemScopeOn(db, 'platform-admin', 'regional-program.publish', async (tx): Promise<RegionalProgramResult<RegionalProgramRow>> => {
    await lockProgramRow(tx, input.programId);
    const before = await loadProgram(tx, input.programId);
    if (!before) return { ok: false, error: 'program_not_found', programId: input.programId };
    if (input.published && !canPublish(before)) return { ok: false, error: 'not_verified', programId: before.id };
    if (before.published === input.published) return { ok: true, value: toRow(before) };
    await tx.regionalProgram.update({ where: { id: before.id }, data: { published: input.published, updatedBy: actorId } });
    await tx.auditEvent.create({
      data: {
        tenantId: null,
        actorId,
        type: REGIONAL_PROGRAM_AUDIT.publishedChanged,
        target: before.agencyKey,
        data: { programId: before.id, agencyKey: before.agencyKey, from: before.published, to: input.published },
      },
    });
    const fresh = await loadProgram(tx, before.id);
    return { ok: true, value: toRow(fresh!) };
  });
}

/**
 * Ajansın illerini bir kiracıya toplu bağlar (ProvinceLeadRoute). `apply = false` yalnız önizleme.
 * Tek işlem: önce hedef ve mevcut hedef kiracıların satırları kilitlenir (province-route ile aynı
 * sıra), sonra uygunluk, sonra plan. Her yazılan il için denetim satırı (PROVINCE_ROUTE_AUDIT) aynı
 * işlemde yazılır.
 */
export async function bulkRouteRegionalProgram(
  input: BulkRouteInput,
  actorId: string,
  db: typeof prisma = systemDbClient()
): Promise<RegionalProgramResult<BulkRouteResult>> {
  if (typeof input.targetTenantId !== 'string' || input.targetTenantId.length === 0) return { ok: false, error: 'tenant_not_found' };
  try {
    return await withSystemScopeOn(db, 'platform-admin', 'regional-program.bulk-route', async (tx): Promise<RegionalProgramResult<BulkRouteResult>> => {
      const program = await loadProgram(tx, input.programId);
      if (!program) return { ok: false, error: 'program_not_found', programId: input.programId };
      const provinces = program.provinces.map((p) => p.province);
      const activeRows = () =>
        tx.provinceLeadRoute.findMany({ where: { province: { in: provinces }, active: true }, select: { province: true, targetTenantId: true } });

      // Lock the target and every current target of these provinces before reading the verdict and the
      // plan (see lockTenantRows in province-route.ts): a concurrent single set or M18 close then waits.
      // A target that appears only after a lock was taken is locked too, and the rows are read again,
      // until every target the final read names is locked (the single set does one such step; this loops).
      const locked = new Set<string>();
      let current = await activeRows();
      let wanted = [input.targetTenantId, ...current.map((r) => r.targetTenantId)];
      for (;;) {
        const missing = [...new Set(wanted)].filter((id) => !locked.has(id));
        if (missing.length === 0) break;
        await lockTenantRows(tx, missing);
        for (const id of missing) locked.add(id);
        current = await activeRows();
        wanted = [input.targetTenantId, ...current.map((r) => r.targetTenantId)];
      }

      const verdict = await eligibleTenant(tx, input.targetTenantId);
      if (verdict !== 'ok') return { ok: false, error: verdict };

      const active = current.map((r) => ({ province: r.province, tenantId: r.targetTenantId }));
      const plan = planBulkRoute(provinces, active, input.targetTenantId, input.overwrite);
      if (!input.apply) return { ok: true, value: { preview: plan.preview, applied: 0 } };
      // NG-637 Ö-2: the admin approved the plan that was on screen. A different plan now means a change happened
      // since the preview: nothing is written. What is written is the plan computed here; `expected` is only compared.
      if (input.expected && !samePreview(input.expected, plan.preview)) return { ok: false, error: 'concurrent_change' };

      for (const w of plan.writes) {
        if (w.fromTenantId === null) {
          // A concurrent active row for this province makes the insert fail with P2002 (mapped below).
          await tx.provinceLeadRoute.create({ data: { province: w.province, targetTenantId: input.targetTenantId, active: true, updatedBy: actorId } });
        } else {
          // Conditional on the row the plan read (NG-638 Ö-1): a route closed meanwhile is not moved.
          const province = requireActionId(w.province, 'province');
          const fromTenantId = requireActionId(w.fromTenantId, 'fromTenantId');
          const moved = await tx.provinceLeadRoute.updateMany({
            where: { province, active: true, targetTenantId: fromTenantId },
            data: { targetTenantId: input.targetTenantId, updatedBy: actorId },
          });
          if (moved.count !== 1) throw new ConcurrentChangeError(w.province);
        }
        await tx.auditEvent.create({
          data: {
            tenantId: null,
            actorId,
            type: w.fromTenantId === null ? PROVINCE_ROUTE_AUDIT.set : PROVINCE_ROUTE_AUDIT.moved,
            target: w.province,
            data: { province: w.province, fromTenantId: w.fromTenantId, toTenantId: input.targetTenantId, programId: program.id, agencyKey: program.agencyKey, source: 'regional-program-bulk' },
          },
        });
      }
      return { ok: true, value: { preview: plan.preview, applied: plan.writes.length } };
    });
  } catch (err) {
    // Whole transaction rolled back by the throw: no route and no audit row of this run is kept.
    // A deadlock is a write conflict too (NG-646 N-1): Postgres aborts this run (40P01, which Prisma reports as P2034,
    // or P2010 with originalCode 40P01) so the other transaction can finish. It is mapped to concurrent_change, not thrown
    // as a raw error; the admin runs the preview and the apply again.
    if (err instanceof ConcurrentChangeError || isUniqueViolation(err) || isWriteConflict(err)) return { ok: false, error: 'concurrent_change' };
    throw err;
  }
}

function isUniqueViolation(err: unknown): boolean {
  return typeof err === 'object' && err !== null && (err as { code?: unknown }).code === 'P2002';
}
