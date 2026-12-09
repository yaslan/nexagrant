import { afterAll, beforeAll, beforeEach, describe, expect, test, vi } from 'vitest';
import type { PrismaClient } from '@prisma/client';
import { envValue } from './helpers/dotenv';
import { assertRlsSubjectRole, requireRlsTestUrl, skipOrFailInCi } from './helpers/live-db-role';
import { presentIds, requireId } from './helpers/teardown-guard';

/**
 * NG-54 — the first-message rules of the lawyer's answers of 2026-12-08 against the real
 * database, over `fabrika_app` (NOBYPASSRLS, asserted): the cross-tenant 14-day rule (Q5) and
 * the platform-wide block (Q6) only work if the system scope really reaches rows that
 * tenant_isolation hides, and the block list only stays private if it does not without it.
 * The cooldown is the seeded PlatformSetting row, not a value of this test.
 */

const SUITE = 'first-contact.live';
const RLS_URL = envValue('DATABASE_URL_RLS_TEST');
const ADMIN_URL = envValue('DATABASE_URL');
const RUN = `fc-${Date.now().toString(36)}`;
const SECRET = 'live-test-secret-at-least-thirty-two-chars';
const DAY = 86_400_000;

const state = vi.hoisted(() => ({
  rls: undefined as PrismaClient | undefined,
  key: 'live-test-contact-subject-key-32-chars-min' as string | null,
}));

vi.mock('@/lib/db', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/db')>();
  return { ...actual, withTenant: (id: string, cb: Parameters<typeof actual.withTenant>[1]) => actual.withTenantOn(state.rls!, id, cb) };
});
vi.mock('@/lib/system-scope', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/system-scope')>();
  return {
    ...actual,
    withSystemScope: (p: Parameters<typeof actual.withSystemScope>[0], c: string, cb: Parameters<typeof actual.withSystemScope>[2]) =>
      actual.withSystemScopeOn(state.rls!, p, c, cb),
  };
});
vi.mock('@/lib/env', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/env')>();
  return { ...actual, emailOptOutSecret: () => SECRET, contactSubjectHashKey: () => state.key };
});

const { createDbClient, withTenantOn } = await import('@/lib/db');
const store = await import('@/lib/email/first-contact-store');
const { contactSubjectHash } = await import('@/lib/email/first-contact');
const { withOptOut, emailOptOutHash } = await import('@/lib/email/opt-out');
const { EMAIL_UNSUBSCRIBED, EMAIL_DECLINED } = await import('@/lib/email/opt-out-store');
const optOut = await import('@/app/api/email/opt-out/route');
const { NextRequest } = await import('next/server');

let admin: PrismaClient | undefined;
let ready = false;
let skipReason = '';
let tenantA = '';
let tenantB = '';
let seq = 0;
const used: string[] = [];
/** The opt-out hashes this run wrote as AuditEvent rows (their tenant may be NULL, so no cascade). */
const optOutRows: string[] = [];
const nextEmail = () => {
  const e = `${RUN}-${++seq}@example.invalid`;
  used.push(e);
  return e;
};
const hashOf = (email: string) => contactSubjectHash(email, state.key!);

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
  tenantA = (await admin.tenant.create({ data: { name: `${RUN} A`, slug: `${RUN}-a`, country: 'TR', kind: 'ORGANIZATION' }, select: { id: true } })).id;
  tenantB = (await admin.tenant.create({ data: { name: `${RUN} B`, slug: `${RUN}-b`, country: 'TR', kind: 'ORGANIZATION' }, select: { id: true } })).id;
  ready = true;
});

beforeEach((ctx) => {
  if (!ready) ctx.skip(skipReason);
  state.key = 'live-test-contact-subject-key-32-chars-min';
});

afterAll(async () => {
  if (admin && tenantA) {
    const key = 'live-test-contact-subject-key-32-chars-min';
    await admin.contactBlock.deleteMany({ where: { subjectHash: { in: presentIds(used.map((e) => contactSubjectHash(e, key))) } } });
    await admin.auditEvent.deleteMany({ where: { target: { in: presentIds(optOutRows) } } });
    // FirstContact rows go with the tenants (ON DELETE CASCADE).
    await admin.tenant.deleteMany({ where: { id: { in: [requireId(tenantA, 'tenantA'), requireId(tenantB, 'tenantB')] } } });
  }
  await state.rls?.$disconnect();
  await admin?.$disconnect();
});

describe('lawyer Q5: one first message per person per period, across tenants', () => {
  test('the seeded cooldown is read from PlatformSetting', async () => {
    expect(await store.readFirstContactCooldownDays()).toBe(14);
  });

  test('a second tenant waits; the first keeps writing; the answer names nobody', async () => {
    const email = nextEmail();
    const now = new Date();
    expect(await store.claimFirstContact({ tenantId: tenantA, email, now })).toEqual({ ok: true });
    const refused = await store.claimFirstContact({ tenantId: tenantB, email: `  ${email.toUpperCase()} `, now });
    expect(refused).toEqual({ ok: false, reason: 'wait' });
    expect(JSON.stringify(refused)).not.toContain(tenantA);
    // Tenant A's day-5 follow-up is not stopped.
    expect(await store.claimFirstContact({ tenantId: tenantA, email, now: new Date(now.getTime() + 4 * DAY) })).toEqual({ ok: true });
    // B's refused claim wrote nothing; A still has only its first-message row.
    expect(await admin!.firstContact.count({ where: { subjectHash: hashOf(email), tenantId: tenantB } })).toBe(0);
    expect(await admin!.firstContact.count({ where: { subjectHash: hashOf(email), tenantId: tenantA } })).toBe(1);
  });

  test('the period is pinned to the FIRST message: A follow-ups on day 5/10/13 do not extend it (P2)', async () => {
    const email = nextEmail();
    const first = new Date();
    expect(await store.claimFirstContact({ tenantId: tenantA, email, now: first })).toEqual({ ok: true });
    // A's follow-ups on day 5, 10 and 13: ok, and they write no new rows.
    for (const d of [5, 10, 13]) {
      expect(await store.claimFirstContact({ tenantId: tenantA, email, now: new Date(first.getTime() + d * DAY) })).toEqual({ ok: true });
    }
    expect(await admin!.firstContact.count({ where: { subjectHash: hashOf(email), tenantId: tenantA } })).toBe(1);
    // B waits through day 13 (the period from A's first message is still running) ...
    expect(await store.checkFirstContact({ tenantId: tenantB, email, now: new Date(first.getTime() + 13 * DAY) })).toEqual({ ok: false, reason: 'wait' });
    // ... and is free 14 days after the FIRST message, not 14 days after A's last follow-up.
    expect(await store.checkFirstContact({ tenantId: tenantB, email, now: new Date(first.getTime() + 14 * DAY + 1000) })).toEqual({ ok: true });
  });

  test('two tenants claiming the same person at once: exactly one wins', async () => {
    const email = nextEmail();
    const results = await Promise.all([
      store.claimFirstContact({ tenantId: tenantA, email }),
      store.claimFirstContact({ tenantId: tenantB, email }),
    ]);
    expect(results.filter((r) => r.ok)).toHaveLength(1);
    expect(results.filter((r) => !r.ok)).toEqual([{ ok: false, reason: 'wait' }]);
  });

  test('fail closed without the HMAC key', async () => {
    state.key = null;
    expect(await store.claimFirstContact({ tenantId: tenantA, email: nextEmail() })).toEqual({ ok: false, reason: 'not-configured' });
  });
});

describe('lawyer Q6: platform-wide block, stored as an HMAC', () => {
  test('a block stops every tenant, and lifting it frees them', async () => {
    const email = nextEmail();
    expect(await store.blockContact(email, 'manual')).toBe(true);
    expect(await store.blockContact(email, 'manual')).toBe(true);
    expect(await store.claimFirstContact({ tenantId: tenantA, email })).toEqual({ ok: false, reason: 'blocked' });
    expect(await store.claimFirstContact({ tenantId: tenantB, email })).toEqual({ ok: false, reason: 'blocked' });
    expect(await admin!.contactBlock.count({ where: { subjectHash: hashOf(email) } })).toBe(1);
    await store.unblockContactBySubject(hashOf(email));
    expect(await store.claimFirstContact({ tenantId: tenantB, email })).toEqual({ ok: true });
  });

  test('the NG-42 one-click unsubscribe of a first message lands on the block list', async () => {
    const email = nextEmail();
    const mail = withOptOut(
      { to: `Ayşe <${email}>`, subject: 's', html: '<p>x</p>', text: 'x' },
      { baseUrl: 'https://app.example.invalid', secret: SECRET, source: 'first-message', tenantId: tenantA, subjectHashKey: state.key }
    );
    const t = new URL(mail.listUnsubscribe!).searchParams.get('t')!;
    const res = await optOut.POST(
      new NextRequest(`http://localhost/api/email/opt-out?t=${encodeURIComponent(t)}`, {
        method: 'POST',
        body: 'List-Unsubscribe=One-Click',
        headers: { 'content-type': 'application/x-www-form-urlencoded' },
      })
    );
    expect(res.status).toBe(200);
    const row = await admin!.contactBlock.findUniqueOrThrow({ where: { subjectHash: hashOf(email) } });
    expect(row.source).toBe('opt-out-link');
    expect(await store.claimFirstContact({ tenantId: tenantB, email })).toEqual({ ok: false, reason: 'blocked' });
  });

  test('an NG-42 unsubscribe with no block row still stops the claim (NG-97 review B5)', async () => {
    const email = nextEmail();
    const target = emailOptOutHash(email);
    optOutRows.push(target);
    await admin!.auditEvent.create({ data: { tenantId: null, type: EMAIL_UNSUBSCRIBED, target, data: { source: 'test' } } });
    expect(await store.claimFirstContact({ tenantId: tenantB, email })).toEqual({ ok: false, reason: 'blocked' });
    expect(await admin!.contactBlock.count({ where: { subjectHash: hashOf(email) } })).toBe(0);
  });

  test('an NG-42 decline holds only the tenant it was given to (NG-97 review B5)', async () => {
    const email = nextEmail();
    const target = emailOptOutHash(email);
    optOutRows.push(target);
    await admin!.auditEvent.create({ data: { tenantId: tenantA, type: EMAIL_DECLINED, target, data: { source: 'test' } } });
    expect(await store.claimFirstContact({ tenantId: tenantA, email })).toEqual({ ok: false, reason: 'blocked' });
    expect(await store.claimFirstContact({ tenantId: tenantB, email })).toEqual({ ok: true });
  });

  test('neither table holds the address', async () => {
    const email = nextEmail();
    await store.claimFirstContact({ tenantId: tenantA, email });
    await store.blockContact(email, 'manual');
    const local = email.split('@')[0]!;
    const blocks = await admin!.$queryRaw<{ row: string }[]>`SELECT row_to_json(b)::text AS row FROM "ContactBlock" b`;
    const ledger = await admin!.$queryRaw<{ row: string }[]>`SELECT row_to_json(f)::text AS row FROM "FirstContact" f`;
    for (const { row } of [...blocks, ...ledger]) {
      expect(row).not.toContain('@');
      expect(row).not.toContain(local);
    }
  });
});

describe('RLS, measured over fabrika_app', () => {
  test('outside the system scope the block list is empty and cannot be written', async () => {
    const email = nextEmail();
    await store.blockContact(email, 'manual');
    expect(await state.rls!.contactBlock.count()).toBe(0);
    await expect(state.rls!.contactBlock.create({ data: { subjectHash: 'f'.repeat(64), source: 'manual' } })).rejects.toThrow();
  });

  test("a tenant sees only its own ledger rows and cannot delete them", async () => {
    const email = nextEmail();
    await store.claimFirstContact({ tenantId: tenantA, email });
    const seenByB = await withTenantOn(state.rls!, tenantB, (tx) => tx.firstContact.count({ where: { subjectHash: hashOf(email) } }));
    expect(seenByB).toBe(0);
    await expect(
      withTenantOn(state.rls!, tenantA, (tx) => tx.firstContact.deleteMany({ where: { subjectHash: requireId(hashOf(email), 'subjectHash') } }))
    ).rejects.toThrow(/permission denied/i);
  });
});
