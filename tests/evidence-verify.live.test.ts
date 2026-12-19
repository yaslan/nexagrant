// NG-588 review fixes, measured against the database (B-1, M-1, M-2, L-1 of REVIEW-NG651-crw-gnd.md).
vi.mock('@/lib/modules/access', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/modules/access')>()),
  assertModuleWrite: async () => undefined,
}));

import { afterAll, beforeAll, beforeEach, describe, expect, test, vi } from 'vitest';
import type { PrismaClient } from '@prisma/client';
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
