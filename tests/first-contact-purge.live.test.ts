import { afterAll, beforeAll, beforeEach, describe, expect, test, vi } from 'vitest';
import { systemRls } from './helpers/system-role';
import type { PrismaClient } from '@prisma/client';
import { envValue } from './helpers/dotenv';
import { assertRlsSubjectRole, requireRlsTestUrl, skipOrFailInCi } from './helpers/live-db-role';
import { requireId } from './helpers/teardown-guard';

/**
 * NG-502 Ö-4 — the FirstContact retention against the real database, over `fabrika_app`
 * (NOBYPASSRLS, asserted). fabrika_app holds no DELETE on FirstContact, so the purge runs
 * through the owner-run function first_contact_purge(). This proves: an old row goes, a row
 * inside the 365-day window stays (boundary 364 / 366 days), a second run deletes nothing,
 * the function takes no cutoff from the caller (Ö-2), and it refuses to run without an open,
 * sealed cross-tenant-job scope — a forged purpose GUC alone deletes nothing (Ö-1).
 */

const SUITE = 'first-contact-purge.live';
const RLS_URL = envValue('DATABASE_URL_RLS_TEST');
const ADMIN_URL = envValue('DATABASE_URL');
const RUN = `fcp-${Date.now().toString(36)}`;
const DAY = 86_400_000;
const NOW = new Date();

const state = vi.hoisted(() => ({ rls: undefined as PrismaClient | undefined }));

vi.mock('@/lib/system-scope', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/system-scope')>();
  return {
    ...actual,
    withSystemScope: (p: Parameters<typeof actual.withSystemScope>[0], c: string, cb: Parameters<typeof actual.withSystemScope>[2]) =>
      actual.withSystemScopeOn(systemRls(), p, c, cb),
  };
});

const { createDbClient } = await import('@/lib/db');
const { withSystemScopeOn } = await import('@/lib/system-scope');
const { purgeOldFirstContacts, FIRST_CONTACT_RETENTION_DAYS } = await import('@/lib/email/first-contact-retention');

let admin: PrismaClient | undefined;
let ready = false;
let skipReason = '';
let tenantId = '';
let oldId = '';
let recentId = '';
let edgeInId = '';
let edgeOutId = '';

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
  tenantId = (await admin.tenant.create({ data: { name: `${RUN} T`, slug: `${RUN}-t`, country: 'TR', kind: 'ORGANIZATION' }, select: { id: true } })).id;
  // Written by the owner (the app role has no INSERT path for an old sentAt in a test).
  const row = (tag: string, days: number) =>
    admin!.firstContact.create({
      data: { tenantId, subjectHash: `${RUN}-${tag}`.padEnd(64, '0'), sentAt: new Date(NOW.getTime() - days * DAY) },
      select: { id: true },
    });
  oldId = (await row('old', 400)).id;
  recentId = (await row('recent', 100)).id;
  edgeInId = (await row('edge-in', 364)).id;
  edgeOutId = (await row('edge-out', 366)).id;
  ready = true;
});

beforeEach((ctx) => {
  if (!ready) ctx.skip(skipReason);
});

afterAll(async () => {
  if (admin && tenantId) {
    // FirstContact rows go with the tenant (ON DELETE CASCADE).
    await admin.tenant.deleteMany({ where: { id: requireId(tenantId, 'tenantId') } });
  }
  await state.rls?.$disconnect();
  await admin?.$disconnect();
});

describe('Ö-4: FirstContact rows older than the 365-day window are purged', () => {
  test('the window is the longest cooldown the setting accepts', () => {
    expect(FIRST_CONTACT_RETENTION_DAYS).toBe(365);
  });

  test('Ö-2: the function takes no cutoff argument; a caller-supplied cutoff is refused', async () => {
    const arity = await admin!.$queryRaw<{ n: number }[]>`SELECT pronargs::int AS n FROM pg_proc WHERE proname = 'first_contact_purge'`;
    expect(arity.map((r) => r.n)).toEqual([0]);
    const cutoff = new Date(NOW.getTime() - 400 * DAY);
    await expect(
      withSystemScopeOn(systemRls(), 'cross-tenant-job', 'test.with-argument', (tx) =>
        tx.$queryRaw`SELECT first_contact_purge(${cutoff}::timestamptz)`
      )
    ).rejects.toThrow(/first_contact_purge/);
  });

  test('the 365-day boundary: 364 days stays, 366 days goes, the 400-day row goes, a second run deletes nothing more', async () => {
    const first = await purgeOldFirstContacts();
    expect(first.deletedCount).toBeGreaterThanOrEqual(2);

    const ids = [oldId, recentId, edgeInId, edgeOutId];
    const remaining = await admin!.firstContact.findMany({ where: { id: { in: ids } }, select: { id: true } });
    expect(remaining.map((r) => r.id).sort()).toEqual([recentId, edgeInId].sort());

    const second = await purgeOldFirstContacts();
    expect(second.deletedCount).toBe(0);
    expect(await admin!.firstContact.count({ where: { id: { in: [recentId, edgeInId] } } })).toBe(2);
  });

  test('Ö-1: a forged purpose GUC without an open sealed scope deletes nothing (sec K2-1)', async () => {
    // The purpose is a plain USERSET GUC: any session can SET it. The function must also require the
    // open, sealed scope (app.system_scope = 'on' and system_scope_sealed()), like expert_prereg_verify.
    const forgedId = (await admin!.firstContact.create({
      data: { tenantId, subjectHash: `${RUN}-forged`.padEnd(64, '0'), sentAt: new Date(NOW.getTime() - 400 * DAY) },
      select: { id: true },
    })).id;
    await expect(
      state.rls!.$transaction(async (tx) => {
        await tx.$executeRaw`SELECT set_config('app.system_scope_purpose', 'cross-tenant-job', true)`;
        return tx.$queryRaw`SELECT first_contact_purge()`;
      })
    ).rejects.toThrow(/cross-tenant-job/);
    expect(await admin!.firstContact.count({ where: { id: forgedId } })).toBe(1);
    await admin!.firstContact.deleteMany({ where: { id: requireId(forgedId, 'forgedId') } });
  });

  test('NG-502 F-1: an open cross-tenant-job scope WITHOUT the seal is refused (42501) and deletes nothing', async () => {
    // Both GUCs set, the scope is open (app.system_scope = on), but app.system_scope_token holds no seal:
    // system_scope_sealed() is false. Only the seal check separates this from a legitimate purge, so this
    // test is the one that goes red when the "AND public.system_scope_sealed()" line is removed.
    const unsealedId = (await admin!.firstContact.create({
      data: { tenantId, subjectHash: `${RUN}-unsealed`.padEnd(64, '0'), sentAt: new Date(NOW.getTime() - 400 * DAY) },
      select: { id: true },
    })).id;
    let caught: unknown;
    try {
      await state.rls!.$transaction(async (tx) => {
        await tx.$executeRaw`SELECT set_config('app.system_scope', 'on', true)`;
        await tx.$executeRaw`SELECT set_config('app.system_scope_purpose', 'cross-tenant-job', true)`;
        return tx.$queryRaw`SELECT first_contact_purge()`;
      });
    } catch (e) {
      caught = e;
    }
    expect(caught).toBeDefined();
    // SQLSTATE 42501 (insufficient_privilege) travels in the message or in Prisma's error meta.
    const text = `${String((caught as Error).message)} ${JSON.stringify((caught as { meta?: unknown }).meta ?? {})}`;
    expect(text).toMatch(/42501/);
    expect(text).toMatch(/needs an open, sealed cross-tenant-job system scope/);
    expect(await admin!.firstContact.count({ where: { id: unsealedId } })).toBe(1);
    await admin!.firstContact.deleteMany({ where: { id: requireId(unsealedId, 'unsealedId') } });
  });

  test('the function refuses any scope but cross-tenant-job', async () => {
    await expect(
      withSystemScopeOn(systemRls(), 'platform-admin', 'test.wrong-purpose', (tx) => tx.$queryRaw`SELECT first_contact_purge()`)
    ).rejects.toThrow(/cross-tenant-job/);
  });

  test('fabrika_app cannot delete a FirstContact row directly (the purge is the only path)', async () => {
    await expect(
      withSystemScopeOn(systemRls(), 'cross-tenant-job', 'test.direct-delete', (tx) =>
        tx.$executeRaw`DELETE FROM "FirstContact" WHERE id = ${recentId}`
      )
    ).rejects.toThrow(/permission denied/);
  });
});
