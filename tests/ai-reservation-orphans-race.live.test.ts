import { afterAll, afterEach, beforeAll, describe, expect, test, vi } from 'vitest';
import type { Prisma } from '@prisma/client';
import type { JobHelpers } from 'graphile-worker';

/**
 * NG-395 — the two guards of the orphaned M18 reservation sweep that a free-running race cannot
 * see, made deterministic, on a real Postgres under `fabrika_app` (NOBYPASSRLS, asserted).
 *
 * releaseOrphanReservations scans candidates without a lock, takes the tenant credit lock (M6),
 * reads the candidates again under it (M4) and refunds what is left. releaseAiReservation is
 * idempotent, so the balance stays right even without either guard as long as the two sweeps do
 * not overlap; what breaks is the count (`released`, and with it the job's alert) or, without the
 * lock, the ledger itself. Whether the old race test (ai-reservation-orphans.live viii) overlapped
 * was a matter of timing, and both mutants passed it (NG-387 crw-gnd-2, A7/A8).
 *
 * The harness: `@/lib/llm` is wrapped (production code unchanged). Before a sweep refunds, its
 * transaction waits at a gate until the OTHER sweep has read the same candidate while this
 * refund is still uncommitted. That is the case when the other sweep is either
 *   (a) waiting on this tenant's credit lock (seen in pg_locks: an ungranted advisory lock on the
 *       tenant key) — it scanned before it asked for the lock; this is the correct code's path; or
 *   (b) at the refund gate as well — only possible without the lock (M6 mutant).
 * Neither depends on a sleep, so the overlap is forced on every run:
 *   • correct code: (a); the second sweep re-reads under the lock after the first committed and
 *     finds nothing → one refund, `released` 1, one alert;
 *   • M4 mutant (no re-read): (a), then the second sweep refunds its stale candidate — the write is
 *     a no-op, but `released` is 2 and the job alerts twice → red;
 *   • M6 mutant (no lock): (b), both write `refund:M18` → two refunds, balance +2 → red.
 *
 * Also here:
 *   • Ö-2 (NG-387 crw-gnd): releaseAiReservation's contract "call with the tenant lock held" —
 *     every call in this file records whether its transaction holds the tenant's advisory lock;
 *   • K2-3 (NG-387 crw-gnd-2, A4): a `usage:M18` debit whose refId is not `M18:…` is not refunded,
 *     so the `refId LIKE` guard is no longer untested.
 *
 * Isolation: like ai-reservation-orphans.live, the sweep is cross-tenant and other live suites run
 * at once. This file dates its rows and its sweep in 1999 (T0) with the cut-off on 1998-12-29; the
 * other file's rows (2000-11 … 2001-01) are after this file's `now`, and this file's rows are
 * before the other file's cut-off, so neither sweep sees the other's rows. recordAlert is
 * captured, not written: an alert row here would fold into the other file's open alert and move
 * its counts. Refuses the shared local `fabrika` database.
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
      if (i > 0 && t.slice(0, i) === key) {
        const v = t.slice(i + 1).replace(/^["']|["']$/g, '');
        return v || undefined;
      }
    }
    return undefined;
  };
  const ownerUrl = process.env.DATABASE_URL ?? read('DATABASE_URL');
  const rlsUrl = process.env.DATABASE_URL_RLS_TEST ?? read('DATABASE_URL_RLS_TEST');
  if (rlsUrl) process.env.DATABASE_URL = rlsUrl;
  return { rlsUrl, ownerUrl };
});

/** The cut-off the job reads (ORPHAN_SWEEP_SINCE): T0 - 3 days. */
const SINCE_ISO = vi.hoisted(() => '1998-12-29T00:00:00.000Z');

type ReleaseParams = { tenantId: string; module: string; refId: string };
type ReleaseCall = ReleaseParams & { lockHeld: boolean };

/** Shared with the `@/lib/llm` wrapper below. `gate` = null: releases pass straight through. */
const harness = vi.hoisted(() => ({
  gate: null as null | ((params: ReleaseParams) => Promise<void>),
  calls: [] as ReleaseCall[],
}));

/** recordAlert, captured (see the file comment). */
const alerts = vi.hoisted(() => ({ events: [] as { source: string; meta: unknown }[] }));

vi.mock('@/lib/env', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/env')>();
  return { ...actual, orphanSweepSince: () => new Date(SINCE_ISO), reservationOrphanMinutes: () => 60 };
});

vi.mock('@/lib/observability/system-alert', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/observability/system-alert')>();
  return {
    ...actual,
    recordAlert: async (input: { source: string; meta?: unknown }) => {
      alerts.events.push({ source: input.source, meta: input.meta });
      return { status: 'recorded' as const, id: `captured-${alerts.events.length}` };
    },
  };
});

vi.mock('@/lib/llm', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/llm')>();
  return {
    ...actual,
    releaseAiReservation: async (tx: Prisma.TransactionClient, params: ReleaseParams) => {
      const [held] = await tx.$queryRaw<{ held: boolean }[]>`
        SELECT EXISTS (
          SELECT 1 FROM pg_locks l, (SELECT hashtextextended(${params.tenantId}, 0) AS k) key
           WHERE l.locktype = 'advisory' AND l.granted AND l.pid = pg_backend_pid() AND l.objsubid = 1
             AND l.classid = ((key.k >> 32) & 4294967295)::oid AND l.objid = (key.k & 4294967295)::oid
        ) AS held`;
      harness.calls.push({ ...params, lockHeld: held?.held === true });
      if (harness.gate) await harness.gate(params);
      return actual.releaseAiReservation(tx, params);
    },
  };
});

const { createDbClient, prisma } = await import('@/lib/db');
const { releaseOrphanReservations, ORPHAN_ALERT_SOURCE } = await import('@/lib/ai/reservation-orphans');
const { aiReservationOrphansTask } = await import('@/lib/jobs/tasks/ai-reservation-orphans');
const { assertRlsSubjectRole, isGithubActions, requireRlsTestUrl, skipOrFailInCi, usedDatabaseName } = await import('./helpers/live-db-role');
const { presentIds } = await import('./helpers/teardown-guard');

const SUITE = 'ai-reservation-orphans-race.live';
const admin = createDbClient(OWNER_URL ?? 'postgresql://fabrika:fabrika@localhost:5432/fabrika');

const REACHABLE =
  requireRlsTestUrl(RLS_URL, SUITE) !== undefined &&
  (await admin.$queryRaw`SELECT 1`.then(() => true).catch(() => false));
if (RLS_URL && !REACHABLE) skipOrFailInCi(SUITE, 'Postgres is unreachable (`docker compose up -d`)');
const DB_NAME = REACHABLE ? await usedDatabaseName(prisma, admin, SUITE) : undefined;
const SHARED = DB_NAME === 'fabrika' && !isGithubActions();
if (SHARED) skipOrFailInCi(SUITE, 'the sweep works across every tenant; refusing to run on the shared "fabrika" database, so its tests did NOT run');
const HAS_DB = DB_NAME !== undefined && !SHARED;
if (HAS_DB) await assertRlsSubjectRole(prisma, SUITE);

const RUN = `ng395-${Math.random().toString(36).slice(2, 10)}`;
/** This file's clock (see the file comment). */
const T0 = new Date('1999-01-01T00:00:00.000Z');
const SINCE = new Date(SINCE_ISO);
const MIN = 60_000;
/** How long the gate waits for an overlap before it fails the test (never reached when the code is right). */
const GATE_TIMEOUT_MS = 20_000;

const tenantIds: string[] = [];
let passed = 0;

async function makeTenant(key: string): Promise<string> {
  const t = await admin.tenant.create({
    data: { name: `${RUN} ${key}`, slug: `${RUN}-${key}`, country: 'TR', kind: 'ORGANIZATION' },
    select: { id: true },
  });
  tenantIds.push(t.id);
  await admin.creditLedger.create({ data: { tenantId: t.id, delta: 20, reason: 'purchase', createdAt: new Date(T0.getTime() - 400 * 24 * 60 * MIN) } });
  return t.id;
}

/** What reserveM18Action writes, two hours before T0, then the process died. */
async function orphan(tenantId: string, refId = `M18:enrich-organization:${RUN}-${Math.random().toString(36).slice(2, 10)}`): Promise<string> {
  await admin.creditLedger.create({ data: { tenantId, delta: -1, reason: 'usage:M18', refId, createdAt: new Date(T0.getTime() - 120 * MIN) } });
  return refId;
}

async function balance(tenantId: string): Promise<number> {
  const r = await admin.creditLedger.aggregate({ where: { tenantId }, _sum: { delta: true } });
  return r._sum.delta ?? 0;
}

const refunds = (refId: string) => admin.creditLedger.count({ where: { refId, reason: { startsWith: 'refund:' } } });

/** Transactions waiting (ungranted) for `tenantId`'s credit lock, as lockTenantCredits takes it. */
async function lockWaiters(tenantId: string): Promise<number> {
  const [row] = await admin.$queryRaw<{ n: number }[]>`
    SELECT count(*)::int AS n FROM pg_locks l, (SELECT hashtextextended(${tenantId}, 0) AS k) key
     WHERE l.locktype = 'advisory' AND NOT l.granted AND l.objsubid = 1
       AND l.classid = ((key.k >> 32) & 4294967295)::oid AND l.objid = (key.k & 4294967295)::oid`;
  return row?.n ?? 0;
}

type Overlap = 'lock-wait' | 'both-at-refund';

/**
 * The refund gate for one race on `tenantId`: every release waits until the other sweep has read
 * the candidate while this refund is uncommitted (see the file comment). Returns what it saw.
 */
function armGate(tenantId: string): { seen: Overlap[] } {
  const seen: Overlap[] = [];
  let arrived = 0;
  harness.gate = async (params) => {
    if (params.tenantId !== tenantId) return;
    arrived += 1;
    const deadline = Date.now() + GATE_TIMEOUT_MS;
    for (;;) {
      if (arrived >= 2) {
        seen.push('both-at-refund');
        return;
      }
      if ((await lockWaiters(tenantId)) > 0) {
        seen.push('lock-wait');
        return;
      }
      if (Date.now() > deadline) throw new Error(`${SUITE}: no overlap within ${GATE_TIMEOUT_MS} ms — the harness did not force the race`);
      await new Promise((res) => setTimeout(res, 10));
    }
  };
  return { seen };
}

function helpers(): JobHelpers {
  const noop = () => {};
  return {
    job: { id: RUN, attempts: 1, max_attempts: 3 } as unknown as JobHelpers['job'],
    logger: { info: noop, warn: noop, error: noop, debug: noop } as unknown as JobHelpers['logger'],
  } as unknown as JobHelpers;
}

const orphanAlertEvents = () => alerts.events.filter((e) => e.source === ORPHAN_ALERT_SOURCE);

/**
 * K2-1 (NG-395 crw-gnd): a run killed earlier leaves an unrefunded `usage:M18` debit in this file's
 * window, and the sweep would refund it into THIS run's counts (`released`, balance). Such a debit is
 * one with no `refund:M18` row and no AiUsageLog marker with the same refId, i.e. exactly what the
 * sweep would pick. Only tenants named `ng395-*` that own such a debit inside [from, to) are
 * removed, and the WHOLE tenant goes, settled rows included (its delivered or refunded debits too):
 * one unrefunded debit is enough. Its CreditLedger rows go by the cascade; its AiUsageLog rows do not
 * (no relation to Tenant), so they are deleted first. Other tenants' rows are not touched. Returns how
 * many tenants were removed. The prefix is a literal in the deleteMany
 * `where` (tests/teardown-where-guard: a parameter there is not a guarded value).
 */
async function clearLeftovers(from: Date, to: Date): Promise<number> {
  const debits = await admin.creditLedger.findMany({
    where: { reason: 'usage:M18', refId: { not: null }, createdAt: { gte: from, lt: to }, tenant: { name: { startsWith: 'ng395-' } } },
    select: { tenantId: true, refId: true },
  });
  const refIds = debits.flatMap((d) => (d.refId === null ? [] : [d.refId]));
  if (refIds.length === 0) return 0;
  const settled = new Set<string>([
    ...(await admin.creditLedger.findMany({ where: { reason: 'refund:M18', refId: { in: refIds } }, select: { refId: true } })).flatMap((r) => (r.refId === null ? [] : [r.refId])),
    ...(await admin.aiUsageLog.findMany({ where: { refId: { in: refIds } }, select: { refId: true } })).flatMap((r) => (r.refId === null ? [] : [r.refId])),
  ]);
  const stale = [...new Set(debits.flatMap((d) => (d.refId !== null && !settled.has(d.refId) ? [d.tenantId] : [])))];
  if (stale.length === 0) return 0;
  await admin.aiUsageLog.deleteMany({ where: { tenantId: { in: presentIds(stale) } } });
  await admin.tenant.deleteMany({ where: { id: { in: presentIds(stale) }, name: { startsWith: 'ng395-' } } });
  return stale.length;
}

describe.skipIf(!HAS_DB)('orphan sweep race guards (NG-395, live, fabrika_app)', () => {
  afterEach(({ task }) => {
    harness.gate = null;
    if (task.result?.state === 'pass') passed++;
  });

  beforeAll(async () => {
    // K2-1: this file's window only (its rows are dated 1998-12-31 22:00 and before T0 = 1999-01-01).
    const removed = await clearLeftovers(new Date('1998-12-29T00:00:00.000Z'), new Date('1998-12-31T23:00:00.000Z'));
    process.stderr.write(`${SUITE}: removed ${removed} leftover test tenant(s) from earlier killed runs\n`);
  });

  afterAll(async () => {
    process.stderr.write(`${SUITE}: ${passed} tests passed on database "${DB_NAME}"\n`);
    // No relation from AiUsageLog to Tenant: no cascade, so its rows go first (NG-402 K3-1).
    await admin.aiUsageLog.deleteMany({ where: { tenantId: { in: presentIds(tenantIds) } } });
    await admin.creditLedger.deleteMany({ where: { tenantId: { in: presentIds(tenantIds) } } });
    await admin.tenant.deleteMany({ where: { id: { in: presentIds(tenantIds) } } });
    await admin.$disconnect();
  });

  test.each([1, 2, 3])('M4/M6 race %i: two sweeps that both read the orphan refund it once, released 1', async (round) => {
    const tenantId = await makeTenant(`race-${round}`);
    const refId = await orphan(tenantId);
    harness.calls = [];
    const gate = armGate(tenantId);

    const results = await Promise.all([
      releaseOrphanReservations(T0, { olderThanMinutes: 60, since: SINCE }),
      releaseOrphanReservations(T0, { olderThanMinutes: 60, since: SINCE }),
    ]);

    // M6 (no tenant lock): both sweeps write refund:M18.
    expect(await refunds(refId)).toBe(1);
    expect(await balance(tenantId)).toBe(20);
    // M4 (no re-read under the lock): the second sweep counts its stale candidate.
    expect(results.map((r) => r.released).sort()).toEqual([0, 1]);
    expect(results.reduce((s, r) => s + r.credits, 0)).toBe(1);
    // The overlap was forced: the second sweep had scanned and was waiting on the lock.
    expect(gate.seen).toEqual(['lock-wait']);
    // Ö-2: releaseAiReservation ran under its tenant's credit lock, once.
    expect(harness.calls.filter((c) => c.tenantId === tenantId)).toEqual([{ tenantId, module: 'M18', refId, lockHeld: true }]);
  });

  test('M4/M6 race through the job: two concurrent runs open ONE orphan alert event', async () => {
    const tenantId = await makeTenant('race-job');
    const refId = await orphan(tenantId);
    harness.calls = [];
    const before = orphanAlertEvents().length;
    const gate = armGate(tenantId);

    await Promise.all([
      aiReservationOrphansTask({ _cron: { ts: T0.toISOString() } }, helpers()),
      aiReservationOrphansTask({ _cron: { ts: T0.toISOString() } }, helpers()),
    ]);

    expect(await refunds(refId)).toBe(1);
    expect(await balance(tenantId)).toBe(20);
    const events = orphanAlertEvents().slice(before);
    expect(events).toHaveLength(1);
    expect(events[0]?.meta).toMatchObject({ released: 1, credits: 1 });
    expect(gate.seen).toEqual(['lock-wait']);
    expect(harness.calls.every((c) => c.lockHeld)).toBe(true);
  });

  test('K2-3 / K3-2: a usage:M18 debit whose refId does not START with `M18:` is not refunded (the refId LIKE guard)', async () => {
    const tenantId = await makeTenant('foreign-ref');
    // An M17 run's refId shape (`runRef`), filed under usage:M18: the reason alone must not decide.
    const foreign = await orphan(tenantId, `${RUN}-analysis:${T0.getTime()}`);
    // K3-2: `M18:` appears in the MIDDLE of the refId, not as its prefix. `LIKE '%M18:%'` would refund it.
    const middle = await orphan(tenantId, `${RUN}-M18:x`);
    const own = await orphan(tenantId);

    const swept = await releaseOrphanReservations(T0, { olderThanMinutes: 60, since: SINCE });

    expect(await refunds(foreign)).toBe(0);
    expect(await refunds(middle)).toBe(0);
    expect(await refunds(own)).toBe(1);
    expect(swept).toMatchObject({ released: 1, credits: 1 });
    // 20 granted, 3 debits, 1 refund (own only).
    expect(await balance(tenantId)).toBe(18);
  });
});
