import { afterAll, beforeAll, beforeEach, describe, expect, test, vi } from 'vitest';
import type { PrismaClient } from '@prisma/client';
import { envValue } from './helpers/dotenv';
import { assertRlsSubjectRole, requireRlsTestUrl, skipOrFailInCi } from './helpers/live-db-role';
import { requireId } from './helpers/teardown-guard';

/**
 * NG-502 Ö-4 — the FirstContact retention against the real database, over `fabrika_app`
 * (NOBYPASSRLS, asserted). fabrika_app holds no DELETE on FirstContact, so the purge runs
 * through the owner-run function first_contact_purge: this proves an old row goes, a row
 * inside the 365-day window stays, and the function refuses a wrong scope and a cutoff
 * nearer than 365 days.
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
      actual.withSystemScopeOn(state.rls!, p, c, cb),
  };
});

const { createDbClient } = await import('@/lib/db');
const { withSystemScopeOn } = await import('@/lib/system-scope');
const { purgeOldFirstContacts, firstContactPurgeCutoff, FIRST_CONTACT_RETENTION_DAYS } = await import(
  '@/lib/email/first-contact-retention'
);

let admin: PrismaClient | undefined;
let ready = false;
let skipReason = '';
let tenantId = '';
let oldId = '';
let recentId = '';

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
  // Both rows are written by the owner (the app role has no INSERT path for an old sentAt in a test).
  oldId = (await admin.firstContact.create({
    data: { tenantId, subjectHash: `${RUN}-old`.padEnd(64, '0'), sentAt: new Date(NOW.getTime() - 400 * DAY) },
    select: { id: true },
  })).id;
  recentId = (await admin.firstContact.create({
    data: { tenantId, subjectHash: `${RUN}-recent`.padEnd(64, '0'), sentAt: new Date(NOW.getTime() - 100 * DAY) },
    select: { id: true },
  })).id;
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
    expect(firstContactPurgeCutoff(NOW).getTime()).toBe(NOW.getTime() - 365 * DAY);
  });

  test('the old row is deleted, the row inside the window stays, and a second run deletes nothing more', async () => {
    const first = await purgeOldFirstContacts({ now: NOW });
    expect(first.deletedCount).toBeGreaterThanOrEqual(1);

    const remaining = await admin!.firstContact.findMany({ where: { id: { in: [oldId, recentId] } }, select: { id: true } });
    expect(remaining.map((r) => r.id)).toEqual([recentId]);

    const second = await purgeOldFirstContacts({ now: NOW });
    expect(second.deletedCount).toBe(0);
    expect(await admin!.firstContact.count({ where: { id: recentId } })).toBe(1);
  });

  test('the function refuses a cutoff nearer than 365 days and deletes nothing', async () => {
    const nearCutoff = new Date(NOW.getTime() - 10 * DAY);
    await expect(
      withSystemScopeOn(state.rls!, 'cross-tenant-job', 'test.near-cutoff', (tx) =>
        tx.$queryRaw`SELECT first_contact_purge(${nearCutoff}::timestamptz)`
      )
    ).rejects.toThrow(/at least 365 days/);
    expect(await admin!.firstContact.count({ where: { id: recentId } })).toBe(1);
  });

  test('the function refuses any scope but cross-tenant-job', async () => {
    const cutoff = new Date(NOW.getTime() - 400 * DAY);
    await expect(
      withSystemScopeOn(state.rls!, 'platform-admin', 'test.wrong-purpose', (tx) =>
        tx.$queryRaw`SELECT first_contact_purge(${cutoff}::timestamptz)`
      )
    ).rejects.toThrow(/cross-tenant-job/);
  });

  test('fabrika_app cannot delete a FirstContact row directly (the purge is the only path)', async () => {
    await expect(
      withSystemScopeOn(state.rls!, 'cross-tenant-job', 'test.direct-delete', (tx) =>
        tx.$executeRaw`DELETE FROM "FirstContact" WHERE id = ${recentId}`
      )
    ).rejects.toThrow(/permission denied/);
  });
});
