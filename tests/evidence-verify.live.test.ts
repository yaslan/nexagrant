// NG-588 review fixes, measured against the database (B-1, M-1, M-2, L-1 of REVIEW-NG651-crw-gnd.md).
vi.mock('@/lib/modules/access', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/modules/access')>()),
  assertModuleWrite: async () => undefined,
}));

import { afterAll, beforeAll, beforeEach, describe, expect, test, vi } from 'vitest';
import type { Prisma, PrismaClient } from '@prisma/client';
import { envValue } from './helpers/dotenv';
import { assertRlsSubjectRole, requireRlsTestUrl, skipOrFailInCi } from './helpers/live-db-role';
import { requireId } from './helpers/teardown-guard';

/**
 * The evidence actions run for real over `fabrika_app` (NOBYPASSRLS, asserted); only the session,
 * `revalidatePath` and the scan queue are replaced.
 *
 * - B-1: the FormData fallback `createEvidence` writes UNVERIFIED, and the column default is
 *   UNVERIFIED (a row created without a status is not "valid").
 * - M-1: the scan state is re-checked in the UPDATE itself. A hook flips the row to PENDING after
 *   the action's read and before its write (another connection, committed), and the verify must
 *   be refused with `scan_not_clean` and leave the row UNVERIFIED. Removing `scanStatus: 'CLEAN'`
 *   from the WHERE makes this test fail.
 * - L-1: a decision taken on a status that is no longer the row's is refused as `stale`, both
 *   when the drawer was already out of date and when another decision lands between read and write.
 * - M-2: moving a verified document to another category returns it to UNVERIFIED.
 *
 * - NG-605: the category column has no default either; an INSERT that names none is refused.
 *
 * `.live`: needs the docker-compose Postgres and `pnpm db:rls-role`. Locally a missing database
 * skips the file; in CI it fails (tests/helpers/live-db-role.ts).
 */

const SUITE = 'evidence-verify.live';
const RLS_URL = envValue('DATABASE_URL_RLS_TEST');
const ADMIN_URL = envValue('DATABASE_URL');
const RUN = `evv-${Date.now().toString(36)}`;

const state = vi.hoisted(() => ({
  rls: undefined as PrismaClient | undefined,
  /** Runs once, right after the action's first evidence read inside its transaction. */
  afterRead: undefined as (() => Promise<void>) | undefined,
  scope: {
    tenantId: '',
    userId: '',
    role: 'TENANT_OWNER',
    workspaceIds: [] as string[],
    isPlatformAdmin: false,
  },
}));

vi.mock('@/lib/tenant', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/tenant')>();
  return {
    ...actual,
    requireTenantAction: async () => state.scope,
    requireTenantApi: async () => ({ ok: true, scope: state.scope }),
    tenantScopeOf: () => state.scope,
    assertTenantActionWritable: async () => {},
  };
});
vi.mock('@/lib/db', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/db')>();
  return {
    ...actual,
    withTenant: (tenantId: string, cb: Parameters<typeof actual.withTenant>[1]) =>
      actual.withTenantOn(state.rls!, tenantId, (tx) => {
        const evidence = new Proxy(tx.evidence, {
          get(target, prop, receiver) {
            const value = Reflect.get(target, prop, receiver);
            if (prop !== 'findFirst' || typeof value !== 'function') return value;
            return async (...args: unknown[]) => {
              const row = await (value as (...a: unknown[]) => Promise<unknown>).apply(target, args);
              const hook = state.afterRead;
              state.afterRead = undefined;
              if (hook) await hook();
              return row;
            };
          },
        });
        return cb(new Proxy(tx, { get: (t, p, r) => (p === 'evidence' ? evidence : Reflect.get(t, p, r)) }));
      }),
  };
});
vi.mock('next/cache', () => ({ revalidatePath: () => {}, revalidateTag: () => {} }));
vi.mock('@/lib/evidence-scan', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/evidence-scan')>()),
  enqueueEvidenceScan: async () => undefined,
}));

const { createDbClient } = await import('@/lib/db');
const evidence = await import('@/app/[locale]/(app)/[workspace]/evidence/actions');

let admin: PrismaClient | undefined;
let ready = false;
let skipReason = '';
let tenantId = '';
let seq = 0;

const select = { status: true, verifiedBy: true, verifiedAt: true, category: true, scanStatus: true } as const;
const read = (id: string) =>
  admin!.evidence.findFirst({ where: { id: requireId(id, 'id'), tenantId: requireId(tenantId, 'tenantId') }, select });

async function seed(data: { scanStatus?: 'CLEAN' | 'PENDING'; status?: string; category?: string; withFile?: boolean }) {
  const t = requireId(tenantId, 'tenantId');
  const row = await admin!.evidence.create({
    data: {
      tenantId: t,
      kind: 'financial',
      category: data.category ?? 'CAT-02',
      title: `${RUN} ev`,
      body: '',
      ...(data.status ? { status: data.status } : {}),
      ...(data.withFile === false
        ? {}
        : { r2ObjectKey: `tenants/${t}/${RUN}/${++seq}.pdf`, fileName: 'x.pdf', scanStatus: data.scanStatus ?? 'CLEAN' }),
    },
    select: { id: true },
  });
  return row.id;
}

beforeAll(async () => {
  const rlsUrl = requireRlsTestUrl(RLS_URL, SUITE);
  if (!ADMIN_URL) skipOrFailInCi(SUITE, 'DATABASE_URL is not set');
  if (!rlsUrl || !ADMIN_URL) {
    skipReason = 'DATABASE_URL_RLS_TEST / DATABASE_URL not set. Run `pnpm db:rls-role`.';
    return;
  }
  state.rls = createDbClient(rlsUrl);
  admin = createDbClient(ADMIN_URL);
  try {
    await state.rls.$connect();
  } catch (e) {
    skipReason = `database unavailable: ${e instanceof Error ? e.message : String(e)}`;
    skipOrFailInCi(SUITE, skipReason);
    return;
  }
  await assertRlsSubjectRole(state.rls, SUITE);

  const t = await admin.tenant.create({
    data: { name: `${RUN} Kurum`, slug: RUN, country: 'TR', kind: 'ORGANIZATION' },
    select: { id: true },
  });
  tenantId = t.id;
  const user = await admin.user.create({ data: { email: `${RUN}@example.invalid`, name: 'Owner' } });
  state.scope = { ...state.scope, tenantId, userId: user.id };
  ready = true;
});

beforeEach((ctx) => {
  state.afterRead = undefined;
  if (!ready) ctx.skip(skipReason);
});

afterAll(async () => {
  if (admin && tenantId) {
    await admin.evidence.deleteMany({ where: { tenantId: requireId(tenantId, 'tenantId') } }).catch(() => {});
    await admin.tenant.delete({ where: { id: tenantId } }).catch(() => {});
    await admin.user.deleteMany({ where: { email: `${RUN}@example.invalid` } }).catch(() => {});
  }
  await Promise.all([state.rls, admin].map((c) => c?.$disconnect().catch(() => {})));
});

describe('B-1: nothing starts out verified', () => {
  test('the column default is UNVERIFIED', async () => {
    // NG-603 N-1: read the default off the database itself. A Prisma create would pass even with no
    // DB default (the client fills in schema.prisma's @default), so it does not prove the column.
    const rows = await admin!.$queryRaw<{ column_default: string | null }[]>`
      SELECT column_default FROM information_schema.columns
      WHERE table_schema = current_schema() AND table_name = 'Evidence' AND column_name = 'status'`;
    expect(rows).toHaveLength(1);
    expect(rows[0]!.column_default).toContain("'UNVERIFIED'");

    // And a raw INSERT that names no status lands on it.
    const t = requireId(tenantId, 'tenantId');
    const inserted = await admin!.$queryRaw<{ status: string; verifiedBy: string | null; verifiedAt: Date | null }[]>`
      INSERT INTO "Evidence" (id, "tenantId", kind, category, title, body, "updatedAt")
      VALUES (gen_random_uuid()::text, ${t}, 'financial', 'CAT-02', ${`${RUN} raw default`}, '', now())
      RETURNING status, "verifiedBy", "verifiedAt"`;
    expect(inserted).toEqual([{ status: 'UNVERIFIED', verifiedBy: null, verifiedAt: null }]);
  });

  test('a Prisma create with no status reads UNVERIFIED', async () => {
    const id = await seed({ withFile: false });
    expect(await read(id)).toMatchObject({ status: 'UNVERIFIED', verifiedBy: null, verifiedAt: null });
  });

  test('the FormData fallback writes UNVERIFIED', async () => {
    const form = new FormData();
    form.set('title', `${RUN} form`);
    form.set('category', 'CAT-02');
    await evidence.createEvidence(form);
    const row = await admin!.evidence.findFirst({
      where: { tenantId: requireId(tenantId, 'tenantId'), title: `${RUN} form` },
      select,
    });
    expect(row).toMatchObject({ status: 'UNVERIFIED', verifiedBy: null, verifiedAt: null });
  });
});

/**
 * Checked by `pnpm typecheck`: a default put back in schema.prisma makes `category` optional here,
 * and the Prisma client would then fill it in before the database could refuse the row.
 */
type CategoryIsRequired = undefined extends Prisma.EvidenceUncheckedCreateInput['category'] ? false : true;
const categoryIsRequired: CategoryIsRequired = true;

describe('NG-605: a row without a category is refused by the database', () => {
  test('a raw INSERT that names no category fails with not_null_violation and writes nothing', async () => {
    const t = requireId(tenantId, 'tenantId');
    const title = `${RUN} raw no category`;
    expect(categoryIsRequired).toBe(true);
    // Raw SQL on purpose: this is the path that bypasses the application's own check. The B-1 test
    // above runs the same INSERT with a category and it succeeds.
    await expect(
      admin!.$executeRaw`
        INSERT INTO "Evidence" (id, "tenantId", kind, title, body, "updatedAt")
        VALUES (gen_random_uuid()::text, ${t}, 'financial', ${title}, '', now())`,
    ).rejects.toThrow(/23502[\s\S]*"?category"?/);
    expect(await admin!.evidence.count({ where: { tenantId: t, title } })).toBe(0);
  });
});

describe('M-1: the scan state is re-checked in the UPDATE', () => {
  test('a scan that turns PENDING between read and write is not verified over', async () => {
    const id = await seed({ scanStatus: 'CLEAN' });
    state.afterRead = async () => {
      await admin!.evidence.updateMany({ where: { id: requireId(id, 'id'), tenantId: requireId(tenantId, 'tenantId') }, data: { scanStatus: 'PENDING' } });
    };
    expect(await evidence.verifyEvidenceAction({ evidenceId: id, decision: 'VERIFY', expectedStatus: 'UNVERIFIED' })).toEqual({
      success: false,
      error: 'scan_not_clean',
    });
    expect(await read(id)).toMatchObject({ status: 'UNVERIFIED', verifiedBy: null, scanStatus: 'PENDING' });
  });

  test('a CLEAN file is verified and the verifier recorded', async () => {
    const id = await seed({ scanStatus: 'CLEAN' });
    expect(await evidence.verifyEvidenceAction({ evidenceId: id, decision: 'VERIFY', expectedStatus: 'UNVERIFIED' })).toMatchObject({
      success: true,
      status: 'VALID',
      verifiedBy: state.scope.userId,
    });
    expect(await read(id)).toMatchObject({ status: 'VALID', verifiedBy: state.scope.userId });
  });
});

describe('L-1: a decision on an out-of-date status is refused', () => {
  test('the drawer showed a status the row no longer has', async () => {
    const id = await seed({ scanStatus: 'CLEAN', status: 'REJECTED' });
    expect(await evidence.verifyEvidenceAction({ evidenceId: id, decision: 'VERIFY', expectedStatus: 'UNVERIFIED' })).toEqual({
      success: false,
      error: 'stale',
    });
    expect(await read(id)).toMatchObject({ status: 'REJECTED' });
  });

  test('another decision lands between read and write', async () => {
    const id = await seed({ scanStatus: 'CLEAN' });
    state.afterRead = async () => {
      await admin!.evidence.updateMany({ where: { id: requireId(id, 'id'), tenantId: requireId(tenantId, 'tenantId') }, data: { status: 'REJECTED' } });
    };
    expect(await evidence.verifyEvidenceAction({ evidenceId: id, decision: 'VERIFY', expectedStatus: 'UNVERIFIED' })).toEqual({
      success: false,
      error: 'stale',
    });
    expect(await read(id)).toMatchObject({ status: 'REJECTED', verifiedBy: null });
  });
});

describe('M-2: a category change undoes the decision', () => {
  test('a verified document moved to another category is UNVERIFIED again', async () => {
    const id = await seed({ scanStatus: 'CLEAN' });
    await evidence.verifyEvidenceAction({ evidenceId: id, decision: 'VERIFY', expectedStatus: 'UNVERIFIED' });
    expect(await evidence.setEvidenceCategoryAction({ evidenceId: id, category: 'CAT-01' })).toMatchObject({
      success: true,
      category: 'CAT-01',
      status: 'UNVERIFIED',
      verifiedBy: null,
      verifiedAt: null,
    });
    expect(await read(id)).toMatchObject({ category: 'CAT-01', status: 'UNVERIFIED', verifiedBy: null, verifiedAt: null });
  });

  test('NG-603 N-2: a rejected document moved to another category is UNVERIFIED, refusal and refuser cleared', async () => {
    // Decision A of NG-603: a category change re-opens any decision, a refusal included.
    const id = await seed({ scanStatus: 'CLEAN' });
    expect(await evidence.verifyEvidenceAction({ evidenceId: id, decision: 'REJECT', expectedStatus: 'UNVERIFIED' })).toMatchObject({
      success: true,
    });
    expect(await read(id)).toMatchObject({ status: 'REJECTED', verifiedBy: state.scope.userId });

    expect(await evidence.setEvidenceCategoryAction({ evidenceId: id, category: 'CAT-05' })).toMatchObject({
      success: true,
      category: 'CAT-05',
      status: 'UNVERIFIED',
      verifiedBy: null,
      verifiedAt: null,
    });
    const row = await admin!.evidence.findFirstOrThrow({
      where: { id: requireId(id, 'id'), tenantId: requireId(tenantId, 'tenantId') },
      select: { ...select, kind: true },
    });
    expect(row).toMatchObject({ category: 'CAT-05', kind: 'performance', status: 'UNVERIFIED', verifiedBy: null, verifiedAt: null });
  });

  test('picking the category it already has keeps the decision', async () => {
    const id = await seed({ scanStatus: 'CLEAN' });
    await evidence.verifyEvidenceAction({ evidenceId: id, decision: 'VERIFY', expectedStatus: 'UNVERIFIED' });
    expect(await evidence.setEvidenceCategoryAction({ evidenceId: id, category: 'CAT-02' })).toMatchObject({
      success: true,
      status: 'VALID',
      verifiedBy: state.scope.userId,
    });
    expect(await read(id)).toMatchObject({ category: 'CAT-02', status: 'VALID', verifiedBy: state.scope.userId });
  });
});

describe('NG-589: an upload has to name one of the eight categories', () => {
  const countTitled = (title: string) =>
    admin!.evidence.count({ where: { tenantId: requireId(tenantId, 'tenantId'), title } });

  test.each([
    ['missing', undefined],
    ['empty', ''],
    ['unknown code', 'CAT-09'],
    ['legacy kind spelling', 'cat-03'],
    ['kind instead of code', 'certificate'],
  ])('createEvidence refuses a %s category with category_required and writes nothing', async (_name, value) => {
    const title = `${RUN} no category ${_name}`;
    const form = new FormData();
    form.set('title', title);
    if (value !== undefined) form.set('category', value);
    expect(await evidence.createEvidence(form)).toStrictEqual({ success: false, error: 'category_required' });
    expect(await countTitled(title)).toBe(0);
  });

  test('createEvidence stores the chosen category and derives kind from it, whatever kind the form sent', async () => {
    const title = `${RUN} chosen category`;
    const form = new FormData();
    form.set('title', title);
    form.set('category', 'CAT-05');
    form.set('kind', 'cat-05');
    await evidence.createEvidence(form);
    const row = await admin!.evidence.findFirstOrThrow({
      where: { tenantId: requireId(tenantId, 'tenantId'), title },
      select: { category: true, kind: true },
    });
    expect(row).toEqual({ category: 'CAT-05', kind: 'performance' });
  });

  test.each([['', 'empty'], ['CAT-00', 'unknown']])(
    'getPresignedUploadUrlAction refuses category %j (%s) before handing out a URL',
    async (value) => {
      expect(await evidence.getPresignedUploadUrlAction(value, 'a.pdf', 'application/pdf', 10)).toStrictEqual({
        success: false,
        error: 'category_required',
      });
    },
  );

  test('confirmEvidenceUploadAction refuses a missing category and records no row', async () => {
    const title = `${RUN} confirm no category`;
    const result = await evidence.confirmEvidenceUploadAction({
      title,
      category: '',
      objectKey: `${requireId(tenantId, 'tenantId')}/incoming/00000001_x.pdf`,
      fileName: 'x.pdf',
      fileSizeBytes: 10,
      mimeType: 'application/pdf',
    });
    expect(result).toStrictEqual({ success: false, error: 'category_required' });
    expect(await countTitled(title)).toBe(0);
  });
});
