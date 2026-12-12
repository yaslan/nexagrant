import { afterAll, beforeAll, beforeEach, describe, expect, test, vi } from 'vitest';
import { systemRls } from './helpers/system-role';
import type { Prisma, PrismaClient } from '@prisma/client';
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
      actual.withSystemScopeOn(systemRls(), p, c, cb),
  };
});
vi.mock('@/lib/env', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/env')>();
  return { ...actual, emailOptOutSecret: () => SECRET, contactSubjectHashKey: () => state.key };
});

const { createDbClient, withTenantOn } = await import('@/lib/db');
const store = await import('@/lib/email/first-contact-store');
const { contactSubjectHash } = await import('@/lib/email/first-contact');
const { withOptOut, emailOptOutHash, legacyEmailOptOutHash, resubscribePayloadFor } = await import('@/lib/email/opt-out');
const { EMAIL_UNSUBSCRIBED, EMAIL_DECLINED, OPT_OUT_TARGET_LOCK_NAMESPACE, liftOptOut, recordOptOut } = await import('@/lib/email/opt-out-store');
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

/**
 * Deterministic lock tests (NG-97 Ö1/Ö2). An in-flight claim is simulated by an admin transaction
 * that takes the same advisory lock claimFirstContact takes (hashtextextended(subjectHash, 54)),
 * writes, and only commits when `release` resolves. Instead of hoping two Promise.all calls
 * interleave, the test waits until the other side is queued on that lock in pg_locks.
 */
const LOCK_WAIT_MS = 5_000;

/**
 * Holds a claim's locks: the subject lock (namespace 54), then the opt-out target locks (namespace
 * 55, NG-522) in the same order claimFirstContact takes them, and writes its ledger row.
 */
function holdClaimLock(
  subjectHash: string,
  tenantId: string | null,
  targets: string[] = []
): { locked: Promise<void>; release: () => void; done: Promise<void> } {
  let markLocked!: () => void;
  let release!: () => void;
  const locked = new Promise<void>((resolve) => (markLocked = resolve));
  const released = new Promise<void>((resolve) => (release = resolve));
  const done = admin!.$transaction(
    async (tx) => {
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${subjectHash}, 54))`;
      for (const target of targets) {
        await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${target}, ${OPT_OUT_TARGET_LOCK_NAMESPACE}::bigint))`;
      }
      if (tenantId) await tx.firstContact.create({ data: { tenantId, subjectHash, sentAt: new Date() } });
      markLocked();
      await released;
    },
    { timeout: 30_000 }
  );
  return { locked, release, done };
}

/**
 * How many sessions are queued (not granted) on the advisory lock `key` in `namespace`. Only this
 * database's locks count (O-3): another database on the same server can hold the same key.
 */
async function queuedOnAdvisoryLock(key: string, namespace: 54 | 55): Promise<number> {
  const rows = await admin!.$queryRaw<{ n: number }[]>`
    SELECT count(*)::int AS n FROM pg_locks
    WHERE locktype = 'advisory' AND NOT granted
      AND database = (SELECT oid FROM pg_database WHERE datname = current_database())
      AND classid::text::bigint = ((hashtextextended(${key}, ${namespace}::bigint) >> 32) & 4294967295)
      AND objid::text::bigint = (hashtextextended(${key}, ${namespace}::bigint) & 4294967295)`;
  return rows[0]?.n ?? 0;
}

/** Polls until a session queues on the lock; throws if none does within LOCK_WAIT_MS. */
async function waitUntilQueued(key: string, namespace: 54 | 55 = 54): Promise<void> {
  const deadline = Date.now() + LOCK_WAIT_MS;
  while (Date.now() < deadline) {
    if ((await queuedOnAdvisoryLock(key, namespace)) > 0) return;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  throw new Error(`no session queued on the advisory lock (namespace ${namespace}) within ${LOCK_WAIT_MS} ms`);
}

/**
 * A decline of tenant A for `target` is in flight (its target lock held, its row written, not yet
 * committed). A real claim by tenant A for the same person must queue on that target lock, and once
 * the decline commits, be refused as `blocked` with no ledger row.
 */
async function expectClaimRefusedBehindDecline(email: string, target: string): Promise<void> {
  const subjectHash = hashOf(email);
  const holder = holdLocks([{ key: target, namespace: OPT_OUT_TARGET_LOCK_NAMESPACE }], (tx) =>
    tx.auditEvent.create({ data: { tenantId: tenantA, type: EMAIL_DECLINED, target, data: { source: 'test' } } }).then(() => undefined)
  );
  let claim: Promise<unknown> | undefined;
  try {
    await holder.locked;
    claim = store.claimFirstContact({ tenantId: tenantA, email });
    await waitUntilQueued(target, OPT_OUT_TARGET_LOCK_NAMESPACE);
    holder.release();
    await holder.done;
    expect(await claim).toEqual({ ok: false, reason: 'blocked' });
  } finally {
    holder.release();
    await holder.done.catch(() => undefined);
    await claim?.catch(() => undefined);
  }
  expect(await admin!.firstContact.count({ where: { subjectHash, tenantId: tenantA } })).toBe(0);
}

/**
 * Holds the given advisory locks in one admin transaction, runs `write` inside it, and commits only
 * when `release` resolves. Stands in for a writer in flight: a claim (subject lock, then target
 * locks) or an opt-out (its target lock, or its subject lock when it carries one).
 */
function holdLocks(
  locks: { key: string; namespace: 54 | 55 }[],
  write: (tx: Prisma.TransactionClient) => Promise<void>
): { locked: Promise<void>; release: () => void; done: Promise<void> } {
  let markLocked!: () => void;
  let release!: () => void;
  const locked = new Promise<void>((resolve) => (markLocked = resolve));
  const released = new Promise<void>((resolve) => (release = resolve));
  const done = admin!.$transaction(
    async (tx) => {
      for (const { key, namespace } of locks) {
        await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${key}, ${namespace}::bigint))`;
      }
      await write(tx);
      markLocked();
      await released;
    },
    { timeout: 30_000 }
  );
  return { locked, release, done };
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

  test('exact 14-day boundary on the live ledger: 13 d 23 h 59 min waits, exactly 14 d 0 ms is free', async () => {
    const email = nextEmail();
    const first = new Date();
    expect(await store.claimFirstContact({ tenantId: tenantA, email, now: first })).toEqual({ ok: true });
    expect(await store.checkFirstContact({ tenantId: tenantB, email, now: new Date(first.getTime() + 14 * DAY - 60_000) })).toEqual({
      ok: false,
      reason: 'wait',
    });
    expect(await store.checkFirstContact({ tenantId: tenantB, email, now: new Date(first.getTime() + 14 * DAY) })).toEqual({ ok: true });
  });

  test('exact 14-day boundary, sender side: its own row at exactly 14 d is still in the window (no new ledger row)', async () => {
    // The DB pre-filter is gte, so the sender's own first-message row dated exactly now - 14 d is
    // read and feeds ownInWindow: the follow-up answers ok and writes nothing. With gt that row
    // drops out and a second ledger row would be written, moving the window forward.
    const email = nextEmail();
    const subjectHash = hashOf(email);
    const first = new Date();
    expect(await store.claimFirstContact({ tenantId: tenantA, email, now: first })).toEqual({ ok: true });
    const atBoundary = new Date(first.getTime() + 14 * DAY);
    expect(await store.claimFirstContact({ tenantId: tenantA, email, now: atBoundary })).toEqual({ ok: true });
    expect(await admin!.firstContact.count({ where: { subjectHash, tenantId: tenantA } })).toBe(1);
  });

  test('NG-97 Ö1: a second tenant claiming while the first holds the lock queues, then is refused', async () => {
    // Deterministic, not a Promise.all race: tenant A's claim is in flight (lock held, ledger row
    // written, not yet committed). Tenant B's claim must queue on the lock, and only after A commits
    // must it read A's row and answer `wait`. Removing the lock from claimFirstContact makes B
    // answer `ok` at once, and waitUntilQueued throws: the test is red.
    const email = nextEmail();
    const subjectHash = hashOf(email);
    const holder = holdClaimLock(subjectHash, tenantA);
    let claimB: Promise<unknown> | undefined;
    try {
      await holder.locked;
      claimB = store.claimFirstContact({ tenantId: tenantB, email });
      await waitUntilQueued(subjectHash);
      holder.release();
      await holder.done;
      expect(await claimB).toEqual({ ok: false, reason: 'wait' });
    } finally {
      holder.release();
      await holder.done.catch(() => undefined);
      await claimB?.catch(() => undefined);
    }
    expect(await admin!.firstContact.count({ where: { subjectHash, tenantId: tenantB } })).toBe(0);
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
    // NG-502 D-5: the lift goes through liftOptOut (the block row and the AuditEvent opt-outs), not the deprecated unblockContactBySubject.
    expect(await liftOptOut(resubscribePayloadFor(email, hashOf(email), SECRET, Date.now()))).toBe('lifted');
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
    // Written before NG-502: the keyless SHA-256 target, which the claim must still read (NG-502 Ö-3).
    const email = nextEmail();
    const target = legacyEmailOptOutHash(email);
    optOutRows.push(target);
    await admin!.auditEvent.create({ data: { tenantId: null, type: EMAIL_UNSUBSCRIBED, target, data: { source: 'test' } } });
    expect(await store.claimFirstContact({ tenantId: tenantB, email })).toEqual({ ok: false, reason: 'blocked' });
    expect(await admin!.contactBlock.count({ where: { subjectHash: hashOf(email) } })).toBe(0);
  });

  test('NG-97 Ö2: an unsubscribe queues behind an in-flight claim for the same person, and then holds', async () => {
    // recordOptOut takes the claim's advisory lock. Holding that lock stands in for a claim
    // between its read and its ledger row: the opt-out must wait for it. Without the lock in
    // recordOptOut nothing queues, waitUntilQueued throws, and the test is red.
    const email = nextEmail();
    const hash = emailOptOutHash(email, SECRET);
    const subjectHash = hashOf(email);
    optOutRows.push(hash);
    const holder = holdClaimLock(subjectHash, null);
    let recording: Promise<void> | undefined;
    try {
      await holder.locked;
      recording = recordOptOut({ kind: 'unsubscribe', hash, source: 'invitation', tenantId: tenantA, subject: subjectHash });
      await waitUntilQueued(subjectHash);
      holder.release();
      await holder.done;
      await recording;
    } finally {
      holder.release();
      await holder.done.catch(() => undefined);
      await recording?.catch(() => undefined);
    }
    expect(await admin!.auditEvent.count({ where: { type: EMAIL_UNSUBSCRIBED, target: hash } })).toBe(1);
    expect(await store.claimFirstContact({ tenantId: tenantB, email })).toEqual({ ok: false, reason: 'blocked' });
  });

  test('NG-522: a decline (no subject) queues behind a claim in flight for the same person, then holds', async () => {
    // The race of NG-513 Ö2: the claim reads the opt-outs, then a decline commits before the claim
    // writes its ledger row. The decline carries no subject lock, so it must take the target lock
    // the claim holds. Here the claim is in flight (subject lock and both target locks held, its row
    // written). The decline must queue on the target lock. Removing lockOptOutTarget from recordOptOut
    // makes the decline answer at once, waitUntilQueued throws, and the test is red.
    const email = nextEmail();
    const target = emailOptOutHash(email, SECRET);
    const legacy = legacyEmailOptOutHash(email);
    const subjectHash = hashOf(email);
    optOutRows.push(target);
    const holder = holdClaimLock(subjectHash, tenantA, [target, legacy]);
    let declining: Promise<void> | undefined;
    try {
      await holder.locked;
      declining = recordOptOut({ kind: 'decline', hash: target, source: 'first-message', tenantId: tenantA });
      await waitUntilQueued(target, OPT_OUT_TARGET_LOCK_NAMESPACE);
      holder.release();
      await holder.done;
      await declining;
    } finally {
      holder.release();
      await holder.done.catch(() => undefined);
      await declining?.catch(() => undefined);
    }
    expect(await admin!.auditEvent.count({ where: { tenantId: tenantA, type: EMAIL_DECLINED, target } })).toBe(1);
    // The decline committed after the claim: from now on tenant A is refused.
    expect(await store.claimFirstContact({ tenantId: tenantA, email })).toEqual({ ok: false, reason: 'blocked' });
  });

  test('NG-522: a legacy (NG-42 SHA-256) decline also queues behind the claim', async () => {
    // The same race through a link issued before NG-502: its `h` is the keyless SHA-256 target.
    const email = nextEmail();
    const legacy = legacyEmailOptOutHash(email);
    const subjectHash = hashOf(email);
    optOutRows.push(legacy);
    const holder = holdClaimLock(subjectHash, tenantA, [emailOptOutHash(email, SECRET), legacy]);
    let declining: Promise<void> | undefined;
    try {
      await holder.locked;
      declining = recordOptOut({ kind: 'decline', hash: legacy, source: 'first-message', tenantId: tenantA });
      await waitUntilQueued(legacy, OPT_OUT_TARGET_LOCK_NAMESPACE);
      holder.release();
      await holder.done;
      await declining;
    } finally {
      holder.release();
      await holder.done.catch(() => undefined);
      await declining?.catch(() => undefined);
    }
    expect(await admin!.auditEvent.count({ where: { tenantId: tenantA, type: EMAIL_DECLINED, target: legacy } })).toBe(1);
    expect(await store.claimFirstContact({ tenantId: tenantA, email })).toEqual({ ok: false, reason: 'blocked' });
  });

  // NG-504 B-1: the claim side, measured with the REAL claimFirstContact. The holder below stands in
  // for the writer; the claim must queue on the lock, and only the committed writer's row can refuse it.
  // Removing a lock line from claimFirstContact (first-contact-store.ts:68 subject, :72 target) makes
  // the claim answer `ok` at once, waitUntilQueued throws, and the test is red.
  test('NG-504 B-1: a claim queues on a decline in flight (HMAC target, ns 55), then is refused', async () => {
    const email = nextEmail();
    const target = emailOptOutHash(email, SECRET);
    optOutRows.push(target);
    await expectClaimRefusedBehindDecline(email, target);
  });

  test('NG-504 B-1: a claim queues on a legacy decline in flight (NG-42 SHA-256 target, ns 55), then is refused', async () => {
    const email = nextEmail();
    const legacy = legacyEmailOptOutHash(email);
    optOutRows.push(legacy);
    await expectClaimRefusedBehindDecline(email, legacy);
  });

  test('NG-504 B-1: a claim queues on an unsubscribe in flight (subject lock, ns 54), then is refused', async () => {
    const email = nextEmail();
    const subjectHash = hashOf(email);
    const holder = holdLocks([{ key: subjectHash, namespace: 54 }], (tx) =>
      tx.contactBlock.create({ data: { subjectHash, source: 'opt-out-link' } }).then(() => undefined)
    );
    let claim: Promise<unknown> | undefined;
    try {
      await holder.locked;
      claim = store.claimFirstContact({ tenantId: tenantA, email });
      await waitUntilQueued(subjectHash, 54);
      holder.release();
      await holder.done;
      expect(await claim).toEqual({ ok: false, reason: 'blocked' });
    } finally {
      holder.release();
      await holder.done.catch(() => undefined);
      await claim?.catch(() => undefined);
    }
    expect(await admin!.firstContact.count({ where: { subjectHash, tenantId: tenantA } })).toBe(0);
  });

  test('an NG-42 decline holds only the tenant it was given to (NG-97 review B5)', async () => {
    // Written after NG-502: the HMAC target under the opt-out secret.
    const email = nextEmail();
    const target = emailOptOutHash(email, SECRET);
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
