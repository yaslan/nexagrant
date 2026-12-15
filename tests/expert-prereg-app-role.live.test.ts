import { systemRls } from './helpers/system-role';
import { randomUUID } from 'node:crypto';
import type { PrismaClient } from '@prisma/client';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { createDbClient, prisma } from '@/lib/db';
import type { Mailer, MailMessage } from '@/lib/email/mailer';
import { exportExpertPreRegistrationsCsv, listExpertPreRegistrations } from '@/lib/expert-prereg/server/admin';
import { FOUNDER_SEAT_LIMIT, REGISTRATION_IP_LIMIT } from '@/lib/expert-prereg/server/constants';
import { hashExpertIp, registerExpertPreRegistration } from '@/lib/expert-prereg/server/register';
import { getRemainingFounderSeats } from '@/lib/expert-prereg/server/seats';
import { verifyExpertPreRegistration } from '@/lib/expert-prereg/server/verify';
import { acquireExpertPreRegLiveLock } from './helpers/expert-prereg-live-lock';
import { envValue } from './helpers/dotenv';
import { assertRlsSubjectRole, requireRlsTestUrl, skipOrFailInCi } from './helpers/live-db-role';
import { EXPERT_PREREG_ATTEMPT_LOCK, holdTestDbLock } from './helpers/test-db-lock';
import { requireId } from './helpers/teardown-guard';

/**
 * FO-45 (TASK-MVC6CTSCLO6LI, Ö-1) — the expert flow as the app role, under RLS.
 *
 * The other expert live files connect as `DATABASE_URL`, which is SUPERUSER +
 * BYPASSRLS, so RLS never runs there and a dropped `withSystemScopeOn` would go
 * green. This file runs register → verify → admin list → CSV → seats on a client
 * built from `DATABASE_URL_RLS_TEST` (role `fabrika_app`), and checks that the
 * same table is empty without a scope. Removing a `withSystemScopeOn` from the
 * flow turns this file red.
 *
 * Rows carry the `expertprereg-app-` prefix and are removed afterwards. Skipped
 * with a reason locally when the RLS role is not configured; in CI it fails.
 */

const SUITE = 'expert pre-registration app-role live test';
const PREFIX = 'expertprereg-app-';
const RUN = `${Date.now()}-${randomUUID().slice(0, 8)}`;
const BASE = 'https://fonbridge.test';
const RLS_URL = requireRlsTestUrl(envValue('DATABASE_URL_RLS_TEST'), SUITE);

// Decided before the suite is collected: skipIf reads it at definition time.
const rls: PrismaClient | undefined = RLS_URL ? createDbClient(RLS_URL) : undefined;
const reachable = rls ? await rls.$queryRaw`SELECT 1`.then(() => true).catch(() => false) : false;
if (rls && !reachable) skipOrFailInCi(SUITE, 'database unavailable');
const ready = reachable;
let releaseLock: (() => Promise<void>) | null = null;
let releaseAttemptLock: (() => Promise<void>) | null = null;
const OWNER_URL = envValue('DATABASE_URL');

const address = `${PREFIX}${RUN}@example.org`;
const failedAddress = `${PREFIX}${RUN}-mailfail@example.org`;
// FO-26: an IP of this run only (TEST-NET-2), so its attempt rows are this file's alone.
const SALT = 'app-role-live-salt-0123456789abcdef';
const IP = `198.51.100.${1 + (Number.parseInt(RUN.slice(-2), 16) % 254)}`;
const ipHash = hashExpertIp(IP, SALT) ?? '';
// NG-393: one IP per limit test (TEST-NET-3, TEST-NET-1), so the other cases' attempts do not count there.
const OCTET = 1 + (Number.parseInt(RUN.slice(-2), 16) % 254);
const MAILFAIL_IP = `203.0.113.${OCTET}`;
const MAILOK_IP = `192.0.2.${OCTET}`;
const mailFailIpHash = hashExpertIp(MAILFAIL_IP, SALT) ?? '';
const mailOkIpHash = hashExpertIp(MAILOK_IP, SALT) ?? '';

const valid = {
  fullName: 'App Role Expert',
  email: address,
  province: '06',
  title: 'Araştırmacı',
  organization: 'Test Üniversitesi',
  isFreelancer: false,
  expertiseAreas: ['digital-ict'],
  roles: ['researcher'],
  programmes: ['horizon-europe-h2020'],
  languages: ['en'],
  kvkkAccepted: true,
  visibilityConsent: true,
  locale: 'en',
};

function recorder() {
  const sent: MailMessage[] = [];
  const mailer: Mailer = vi.fn(async (message: MailMessage) => {
    sent.push(message);
  });
  return { sent, mailer };
}

function tokenFromMail(message: MailMessage): string {
  const match = message.text?.match(/token=([0-9a-f]{64})/);
  if (!match) throw new Error('no token in mail');
  return match[1]!;
}

async function cleanup() {
  await prisma.expertPreRegistration.deleteMany({ where: { email: { startsWith: PREFIX } } });
  await prisma.expertPreRegAttempt.deleteMany({ where: { ipHash: requireId(ipHash, 'ipHash') } });
  await prisma.expertPreRegAttempt.deleteMany({ where: { ipHash: requireId(mailFailIpHash, 'mailFailIpHash') } });
  await prisma.expertPreRegAttempt.deleteMany({ where: { ipHash: requireId(mailOkIpHash, 'mailOkIpHash') } });
}

beforeAll(async () => {
  if (!ready || !rls) return;
  // A BYPASSRLS role here would pass for the wrong reason: refuse it.
  await assertRlsSubjectRole(rls, SUITE);
  releaseLock = await acquireExpertPreRegLiveLock();
  // NG-399: this file reads and writes ExpertPreRegAttempt directly; the intake DDL block of the
  // policy-set file runs on that table. Taken after the expert lock (INTAKE_DDL_LOCKS order).
  if (!OWNER_URL) throw new Error('DATABASE_URL is not set');
  releaseAttemptLock = await holdTestDbLock(OWNER_URL, EXPERT_PREREG_ATTEMPT_LOCK);
  await cleanup();
});

afterAll(async () => {
  if (ready) await cleanup();
  await rls?.$disconnect();
  await prisma.$disconnect();
  await releaseAttemptLock?.();
  await releaseLock?.();
});

describe('expert pre-registration as fabrika_app (live Postgres, RLS on)', () => {
  it.skipIf(!ready)('registers, verifies, lists, exports and counts seats through the RLS role', async () => {
    if (!rls) throw new Error('setup did not run');
    const { sent, mailer } = recorder();
    const now = new Date();

    const registered = await registerExpertPreRegistration(valid, {
      db: systemRls(),
      mailer,
      baseUrl: BASE,
      now,
      ip: null,
      salt: null,
    });
    expect(registered).toEqual({ kind: 'created' });
    expect(sent).toHaveLength(1);

    const verified = await verifyExpertPreRegistration(tokenFromMail(sent[0]!), { db: systemRls(), now });
    expect(verified).toMatchObject({ ok: true, locale: 'en' });
    if (!verified.ok) throw new Error('verification failed');

    const rows = await listExpertPreRegistrations({ q: PREFIX }, { db: systemRls() });
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ email: address, status: 'verified', organization: 'Test Üniversitesi' });

    const csv = await exportExpertPreRegistrationsCsv({ q: PREFIX }, { db: systemRls() });
    const lines = csv.replace(/^﻿/, '').split('\r\n').filter(Boolean);
    expect(lines).toHaveLength(2);
    expect(lines[1]).toContain(address);

    // Without the scope the aggregate sees no row and the strip shows every seat free.
    // Other runs can only take more numbers, so this bound holds when they run alongside.
    const seats = await getRemainingFounderSeats(systemRls());
    expect(seats).toBeLessThanOrEqual(Math.max(0, FOUNDER_SEAT_LIMIT - (verified.founderNumber ?? FOUNDER_SEAT_LIMIT)));
  });

  it.skipIf(!ready)('writes the 409 attempt row through the RLS role, and the row is invisible without a scope', async () => {
    if (!rls) throw new Error('setup did not run');
    const { sent, mailer } = recorder();
    // The address was verified by the test above: a second registration is a 409.
    const again = await registerExpertPreRegistration(valid, { db: systemRls(), mailer, baseUrl: BASE, now: new Date(), ip: IP, salt: SALT });
    expect(again).toEqual({ kind: 'duplicate' });
    expect(sent).toHaveLength(0);

    // FO-26 M1: ExpertPreRegAttempt is RLS on with system_scope only, like ExpertPreRegistration.
    const sql = `SELECT count(*)::int AS n FROM "ExpertPreRegAttempt" WHERE "ipHash" = $1`;
    const asApp = await rls.$queryRawUnsafe<{ n: number }[]>(sql, ipHash);
    const asOwner = await prisma.$queryRawUnsafe<{ n: number }[]>(sql, ipHash);
    expect(asApp[0]?.n).toBe(0);
    expect(asOwner[0]?.n).toBe(1);
    // Without the scope the app role cannot empty the counter either.
    const removed = await rls.$executeRawUnsafe(`DELETE FROM "ExpertPreRegAttempt" WHERE "ipHash" = $1`, ipHash);
    expect(removed).toBe(0);
  });

  it.skipIf(!ready)('removes the new row when the mail fails, through the RLS role', async () => {
    if (!rls) throw new Error('setup did not run');
    const mailer: Mailer = vi.fn(async () => {
      throw new Error('smtp down');
    });

    const result = await registerExpertPreRegistration(
      { ...valid, email: failedAddress },
      { db: systemRls(), mailer, baseUrl: BASE, now: new Date(), ip: null, salt: null }
    );
    expect(result).toEqual({ kind: 'unavailable', error: 'mail_failed' });
    expect(mailer).toHaveBeenCalledTimes(1);

    // Counted as the owner: without the rollback's scope the app role cannot see the row to delete it.
    const left = await prisma.expertPreRegistration.count({ where: { email: failedAddress } });
    expect(left).toBe(0);
  });

  // NG-392: under 'public-intake' the table takes no UPDATE or DELETE; the re-issue and the restore after
  // a failed mail go through expert_prereg_reissue / expert_prereg_rollback. Measured as the app role.
  it.skipIf(!ready)('re-issues a pending link, and a failed mail on the re-issue puts the old link back, through the RLS role', async () => {
    if (!rls) throw new Error('setup did not run');
    const reissueAddress = `${PREFIX}${RUN}-reissue@example.org`;
    const first = recorder();
    const t0 = new Date();
    expect(
      await registerExpertPreRegistration({ ...valid, email: reissueAddress }, { db: systemRls(), mailer: first.mailer, baseUrl: BASE, now: t0, ip: null, salt: null })
    ).toEqual({ kind: 'created' });
    const oldToken = tokenFromMail(first.sent[0]!);
    // NG-398 K2-2: the resend cooldown is the database's clock (now()), not this test's `now`. The first link is
    // pushed six minutes back on the owner connection, so the re-issues below are past the cooldown on both clocks.
    await prisma.expertPreRegistration.update({ where: { email: reissueAddress }, data: { lastSubmittedAt: new Date(t0.getTime() - 6 * 60_000) } });
    const before = await prisma.expertPreRegistration.findUniqueOrThrow({ where: { email: reissueAddress } });

    // Past the resend cooldown: the re-issue's mail fails, so the row's link must come back as it was.
    // NG-398: the expiry the re-issue writes must be within 24 h of the DATABASE clock, so the re-issue time is real now.
    // The cooldown is moved by the lastSubmittedAt update above, not by this clock.
    const t1 = new Date();
    const failing: Mailer = vi.fn(async () => {
      throw new Error('smtp down');
    });
    expect(
      await registerExpertPreRegistration({ ...valid, email: reissueAddress }, { db: systemRls(), mailer: failing, baseUrl: BASE, now: t1, ip: null, salt: null })
    ).toEqual({ kind: 'unavailable', error: 'mail_failed' });
    const restored = await prisma.expertPreRegistration.findUniqueOrThrow({ where: { email: reissueAddress } });
    // NG-398 K1 (sec-gnd on PR #482): the link comes back; the failed mail keeps its place in the day
    // quota and starts the cooldown, so the rollback cannot reset either.
    for (const k of ['verifyTokenHash', 'verifyTokenExpiresAt', 'ipHash', 'verifyMailWindowStart'] as const) {
      expect(restored[k], k).toEqual(before[k]);
    }
    expect(restored.verifyMailCount, 'verifyMailCount').toBe(before.verifyMailCount + 1);
    expect(restored.lastSubmittedAt!.getTime(), 'lastSubmittedAt').toBeGreaterThan(before.lastSubmittedAt!.getTime());

    // The failed mail's cooldown is pushed back the same way, so the next re-issue is past it.
    await prisma.expertPreRegistration.update({ where: { email: reissueAddress }, data: { lastSubmittedAt: new Date(t1.getTime() - 6 * 60_000) } });

    // A re-issue whose mail goes out moves the link: the old token is dead, the new one verifies.
    const second = recorder();
    expect(
      await registerExpertPreRegistration({ ...valid, email: reissueAddress }, { db: systemRls(), mailer: second.mailer, baseUrl: BASE, now: t1, ip: null, salt: null })
    ).toEqual({ kind: 'created' });
    const moved = await prisma.expertPreRegistration.findUniqueOrThrow({ where: { email: reissueAddress } });
    expect(moved.verifyTokenHash).not.toBe(before.verifyTokenHash);
    expect(moved.verifyMailCount).toBe(before.verifyMailCount + 2);
    expect(moved.createdAt).toEqual(before.createdAt);
    expect(await verifyExpertPreRegistration(oldToken, { db: systemRls(), now: t1 })).toMatchObject({ ok: false, error: 'invalid' });
    expect(await verifyExpertPreRegistration(tokenFromMail(second.sent[0]!), { db: systemRls(), now: t1 })).toMatchObject({ ok: true });
  });

  it.skipIf(!ready)('sees no row of the table without a scope, while the owner sees the row', async () => {
    if (!rls) throw new Error('setup did not run');
    const sql = `SELECT count(*)::int AS n FROM "ExpertPreRegistration" WHERE email = $1`;
    const asApp = await rls.$queryRawUnsafe<{ n: number }[]>(sql, address);
    const asOwner = await prisma.$queryRawUnsafe<{ n: number }[]>(sql, address);
    expect(asApp[0]?.n).toBe(0);
    expect(asOwner[0]?.n).toBe(1);
  });
});

describe('NG-393: the per-IP limit holds when the mail fails (live Postgres, RLS on)', () => {
  // A new row whose mail fails is removed (nobody got the link). Before NG-393 nothing else was kept,
  // so the IP window counted 0 for it: one IP could make the server send (or try) mail without end.
  // The attempt now stays in ExpertPreRegAttempt; the rollback undoes the row only.
  it.skipIf(!ready)(`answers rate_limited after REGISTRATION_IP_LIMIT failed mails from one IP`, async () => {
    if (!rls) throw new Error('setup did not run');
    const mailer: Mailer = vi.fn(async () => {
      throw new Error('smtp down');
    });
    const now = new Date();
    const kinds: string[] = [];
    for (let i = 0; i < REGISTRATION_IP_LIMIT + 2; i += 1) {
      const result = await registerExpertPreRegistration(
        { ...valid, email: `${PREFIX}${RUN}-ipfail-${i}@example.org` },
        { db: systemRls(), mailer, baseUrl: BASE, now, ip: MAILFAIL_IP, salt: SALT }
      );
      kinds.push(result.kind === 'unavailable' ? `unavailable:${result.error}` : result.kind);
    }
    expect(kinds).toEqual([
      ...Array.from({ length: REGISTRATION_IP_LIMIT }, () => 'unavailable:mail_failed'),
      'rate_limited',
      'rate_limited',
    ]);
    expect(mailer).toHaveBeenCalledTimes(REGISTRATION_IP_LIMIT);
    // The rows are gone (rollback), the attempts stay (one per failed mail).
    expect(await prisma.expertPreRegistration.count({ where: { email: { startsWith: `${PREFIX}${RUN}-ipfail-` } } })).toBe(0);
    expect(await prisma.expertPreRegAttempt.count({ where: { ipHash: mailFailIpHash } })).toBe(REGISTRATION_IP_LIMIT);
  });

  it.skipIf(!ready)('a series whose mails go out is limited as before: REGISTRATION_IP_LIMIT created, then rate_limited', async () => {
    if (!rls) throw new Error('setup did not run');
    const { mailer, sent } = recorder();
    const now = new Date();
    const kinds: string[] = [];
    for (let i = 0; i < REGISTRATION_IP_LIMIT + 1; i += 1) {
      const result = await registerExpertPreRegistration(
        { ...valid, email: `${PREFIX}${RUN}-ipok-${i}@example.org` },
        { db: systemRls(), mailer, baseUrl: BASE, now, ip: MAILOK_IP, salt: SALT }
      );
      kinds.push(result.kind);
    }
    expect(kinds).toEqual([...Array.from({ length: REGISTRATION_IP_LIMIT }, () => 'created'), 'rate_limited']);
    expect(sent).toHaveLength(REGISTRATION_IP_LIMIT);
    // A new row counts through its own createdAt: no attempt row next to it (no double count).
    expect(await prisma.expertPreRegAttempt.count({ where: { ipHash: mailOkIpHash } })).toBe(0);
  });
});
