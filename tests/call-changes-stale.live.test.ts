import { afterAll, describe, expect, test, vi } from 'vitest';

/**
 * NG-418 (PR #494 review K3-a) — real Postgres; the sync's carry runs as `fabrika_app`
 * (NOBYPASSRLS), as the jobs do in production. A change whose fan-out keeps failing must not
 * fall out of the 72 h replay window unnoticed: once the last successful fan-out is older than
 * 48 h, every sync raises (or repeats) one standing error alert.
 *
 *   49 h  run 1 writes the stale alert once; run 2, still failing, folds into the same row.
 *   47 h  no alert.
 *   ok    a run that reaches every tenant moves the heartbeat; the next run raises nothing.
 *
 * Each case uses its own heartbeat key (`meta.heartbeat`), so the stale alert's dedupeKey is this
 * file's own and other suites' syncs (which move the default heartbeat) cannot interfere.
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

import { createDbClient, prisma } from '@/lib/db';
import {
  FANOUT_HEARTBEAT_SOURCE,
  alertIfFanoutStale,
  carryCallChanges,
  systemAlertHeartbeat,
  type PropagationResult,
  type TopicChangeEvent,
} from '@/lib/calls/call-changes';
import { ALERT_DEDUPE_KEY_KEY, ALERT_REPEAT_COUNT_KEY, ALERT_RESOLVED_BY_KEY } from '@/lib/observability/system-alert';
import { assertRlsSubjectRole, requireRlsTestUrl, skipOrFailInCi } from './helpers/live-db-role';

const OWNER = OWNER_URL ?? 'postgresql://fabrika:fabrika@localhost:5432/fabrika';
const admin = createDbClient(OWNER);
const SUITE = 'call-changes stale fan-out live test';

const HAS_DB =
  requireRlsTestUrl(RLS_URL, SUITE) !== undefined &&
  (await admin.$queryRaw`SELECT 1`.then(() => true).catch(() => false));
if (RLS_URL && !HAS_DB) skipOrFailInCi(SUITE, 'Postgres is unreachable (`docker compose up -d`)');
if (HAS_DB) await assertRlsSubjectRole(prisma, SUITE);

const RUN = `ng418-${Math.random().toString(36).slice(2, 10)}`;
const SYNC = `${RUN}_sync`;
const HOUR = 3_600_000;
const NOW = new Date();

/** A change of this run whose fan-out dies: the heartbeat must stay where it was. */
const EVENT: TopicChangeEvent = { topicId: `${RUN}-topic`, identifier: `${RUN}-IDENT`, changeId: `${RUN}-change`, fields: ['deadlines'] };
const failing = async (): Promise<PropagationResult> => {
  throw new Error('fan-out down');
};
const reaching = async (): Promise<PropagationResult> => ({
  tenants: 1,
  tenantsFailed: 0,
  opportunitiesFlagged: 0,
  notificationsDispatched: 0,
  opportunitiesWithoutRecipient: 0,
  errors: [],
});
const noReplay = async () => [];

const keys: string[] = [];
function heartbeatFor(label: string) {
  const key = `${RUN}-${label}`;
  keys.push(key);
  return systemAlertHeartbeat(prisma, key);
}
const staleAlerts = (key: string) =>
  admin.systemAlert.findMany({
    where: { source: FANOUT_HEARTBEAT_SOURCE, resolvedAt: null, meta: { path: [ALERT_DEDUPE_KEY_KEY], equals: `${FANOUT_HEARTBEAT_SOURCE}:${key}-stale` } },
    select: { id: true, level: true, message: true, meta: true },
  });

describe.skipIf(!HAS_DB)('NG-418 K3-a / NG-419: a fan-out failing for over 36 h raises one standing alert (live)', () => {
  afterAll(async () => {
    // Literal source, and a skipped empty key: a teardown filter that cannot drop out (tests/teardown-where-guard.test.ts).
    const source = 'call-changes';
    expect(source).toBe(FANOUT_HEARTBEAT_SOURCE);
    for (const key of keys) {
      if (!key) continue;
      await admin.systemAlert.deleteMany({ where: { source, meta: { path: ['heartbeat'], equals: key } } });
      await admin.systemAlert.deleteMany({
        where: { source, meta: { path: [ALERT_DEDUPE_KEY_KEY], equals: `${source}:${key}-stale` } },
      });
    }
    await admin.systemAlert.deleteMany({ where: { source: SYNC } });
    await admin.$disconnect();
  });

  // NG-419 K2: the sync runs daily 02:00 UTC; the last success T0 is 02:00, runs at T0+24/48/72.
  test('the T0+48 h run (last success 48 h ago) raises the alert: alert once, the T0+72 failing run folds into it', async () => {
    const hb = heartbeatFor('h48');
    await hb.markOk(new Date(NOW.getTime() - 48 * HOUR));

    const first = await carryCallChanges([EVENT], SYNC, failing, { now: NOW, loadReplay: noReplay, heartbeat: hb });
    expect(first).toMatchObject({ fanoutFailed: true });
    const afterFirst = await staleAlerts(hb.key);
    expect(afterFirst).toHaveLength(1);
    expect(afterFirst[0]).toMatchObject({ level: 'error' });
    expect(afterFirst[0]?.message).toContain('48 h');
    expect(afterFirst[0]?.meta).toMatchObject({ hoursSince: 48, replayWindowHours: 72, seenBy: SYNC });

    // The failing run did not move the heartbeat.
    expect((await hb.lastOk())?.toISOString()).toBe(new Date(NOW.getTime() - 48 * HOUR).toISOString());

    await carryCallChanges([EVENT], SYNC, failing, { now: new Date(NOW.getTime() + 60_000), loadReplay: noReplay, heartbeat: hb });
    const afterSecond = await staleAlerts(hb.key);
    expect(afterSecond.map((a) => a.id)).toEqual(afterFirst.map((a) => a.id));
    expect((afterSecond[0]?.meta as Record<string, unknown>)[ALERT_REPEAT_COUNT_KEY]).toBe(2);
  });

  test('last success 24 h ago (T0+24 run) and 36 h ago (the limit): no alert', async () => {
    for (const label of ['h24', 'h36']) {
      const hb = heartbeatFor(label);
      await hb.markOk(new Date(NOW.getTime() - (label === 'h24' ? 24 : 36) * HOUR));
      await carryCallChanges([EVENT], SYNC, failing, { now: NOW, loadReplay: noReplay, heartbeat: hb });
      expect(await staleAlerts(hb.key)).toHaveLength(0);
    }
  });

  // NG-419 K1: the first successful run after a stale streak closes the standing alert.
  test('a successful run closes the open stale alert (resolvedAt set, producer marker)', async () => {
    const hb = heartbeatFor('close');
    await hb.markOk(new Date(NOW.getTime() - 48 * HOUR));
    await carryCallChanges([EVENT], SYNC, failing, { now: NOW, loadReplay: noReplay, heartbeat: hb });
    expect(await staleAlerts(hb.key)).toHaveLength(1);

    await carryCallChanges([EVENT], SYNC, reaching, { now: new Date(NOW.getTime() + HOUR), loadReplay: noReplay, heartbeat: hb });
    expect(await staleAlerts(hb.key)).toHaveLength(0);
    const closed = await admin.systemAlert.findMany({
      where: { source: FANOUT_HEARTBEAT_SOURCE, meta: { path: [ALERT_DEDUPE_KEY_KEY], equals: `${FANOUT_HEARTBEAT_SOURCE}:${hb.key}-stale` } },
      select: { resolvedAt: true, meta: true },
    });
    expect(closed).toHaveLength(1);
    expect(closed[0]?.resolvedAt).not.toBeNull();
    expect((closed[0]?.meta as Record<string, unknown>)[ALERT_RESOLVED_BY_KEY]).toBe('producer');
  });

  // NG-419 K4: a sync that ran once and then stopped never reaches carryCallChanges again. The daily
  // alerts-sweep checks the heartbeat on its own (alertIfFanoutStale), so the alert appears with no
  // sync run at all. NOTE (K2-a): this heartbeat was written by a success first. A sync that NEVER
  // succeeded has no row, and the next test pins that it raises nothing (open question in the report).
  test('a sync that ran once and then stopped: the alerts-sweep check alone raises the stale alert', async () => {
    const hb = heartbeatFor('nosync');
    await hb.markOk(new Date(NOW.getTime() - 48 * HOUR));
    expect(await staleAlerts(hb.key)).toHaveLength(0);
    await alertIfFanoutStale(hb, NOW, 'alerts-sweep');
    const rows = await staleAlerts(hb.key);
    expect(rows).toHaveLength(1);
    expect(rows[0]?.meta).toMatchObject({ hoursSince: 48, seenBy: 'alerts-sweep' });
  });

  // NG-423 (replaces the NG-419 K2-a "never ran is silent" pin): no heartbeat row at all means no
  // sync has ever succeeded. The expected-since instant is the job's worker `known_since`, injected
  // here. (a) scheduled 48 h ago and never succeeded: the alert is up.
  test('NG-423 (a): never succeeded, scheduled 48 h ago: the stale alert is up (never-ok)', async () => {
    const hb = heartbeatFor('never48');
    expect(await hb.lastOk()).toBeNull();
    await alertIfFanoutStale(hb, NOW, 'alerts-sweep', async () => new Date(NOW.getTime() - 48 * HOUR));
    const rows = await staleAlerts(hb.key);
    expect(rows).toHaveLength(1);
    expect(rows[0]?.meta).toMatchObject({ never: true, hoursSince: 48, seenBy: 'alerts-sweep' });
  });

  // (b) scheduled 12 h ago and never succeeded (a fresh install): no alert.
  test('NG-423 (b): never succeeded, scheduled 12 h ago: no alert', async () => {
    const hb = heartbeatFor('never12');
    await alertIfFanoutStale(hb, NOW, 'alerts-sweep', async () => new Date(NOW.getTime() - 12 * HOUR));
    expect(await staleAlerts(hb.key)).toHaveLength(0);
  });

  // (c) the first successful run after (a) closes the standing alert.
  test('NG-423 (c): the first successful run after the never-ok alert closes it', async () => {
    const hb = heartbeatFor('never48ok');
    const scheduledSince = async () => new Date(NOW.getTime() - 48 * HOUR);
    await alertIfFanoutStale(hb, NOW, 'alerts-sweep', scheduledSince);
    expect(await staleAlerts(hb.key)).toHaveLength(1);
    await carryCallChanges([EVENT], SYNC, reaching, {
      now: NOW,
      loadReplay: noReplay,
      heartbeat: hb,
      scheduledSince,
    });
    expect(await hb.lastOk()).toEqual(NOW);
    expect(await staleAlerts(hb.key)).toHaveLength(0);
  });

  // NG-419 K5: a legacy heartbeat row, written before meta.lastOkAt existed, has only resolvedAt.
  test('legacy heartbeat row (no meta.lastOkAt): its resolvedAt is the instant, and the next success writes lastOkAt', async () => {
    const hb = heartbeatFor('legacy');
    const legacyAt = new Date(NOW.getTime() - 48 * HOUR);
    await admin.systemAlert.create({
      data: {
        level: 'info',
        source: FANOUT_HEARTBEAT_SOURCE,
        message: 'legacy heartbeat',
        meta: { heartbeat: hb.key },
        resolvedAt: legacyAt,
      },
    });
    expect((await hb.lastOk())?.toISOString()).toBe(legacyAt.toISOString());

    await alertIfFanoutStale(hb, NOW, SYNC);
    expect(await staleAlerts(hb.key)).toHaveLength(1);

    await hb.markOk(NOW);
    const row = await admin.systemAlert.findFirstOrThrow({
      where: { source: FANOUT_HEARTBEAT_SOURCE, meta: { path: ['heartbeat'], equals: hb.key } },
      select: { meta: true, resolvedAt: true },
    });
    expect((row.meta as Record<string, unknown>).lastOkAt).toBe(NOW.toISOString());
    expect(row.resolvedAt?.toISOString()).toBe(NOW.toISOString());
  });

  test('a run that reaches every tenant moves the heartbeat; the next run raises nothing', async () => {
    const hb = heartbeatFor('recover');
    await hb.markOk(new Date(NOW.getTime() - 30 * HOUR));
    await carryCallChanges([EVENT], SYNC, reaching, { now: NOW, loadReplay: noReplay, heartbeat: hb });
    expect((await hb.lastOk())?.toISOString()).toBe(NOW.toISOString());

    // An older `now` (a slower sync finishing later) does not move it back.
    await hb.markOk(new Date(NOW.getTime() - HOUR));
    expect((await hb.lastOk())?.toISOString()).toBe(NOW.toISOString());

    await carryCallChanges([EVENT], SYNC, failing, { now: new Date(NOW.getTime() + 24 * HOUR), loadReplay: noReplay, heartbeat: hb });
    expect(await staleAlerts(hb.key)).toHaveLength(0);
    // One heartbeat row, born resolved: it is never an open alert.
    const rows = await admin.systemAlert.findMany({
      where: { source: FANOUT_HEARTBEAT_SOURCE, meta: { path: ['heartbeat'], equals: hb.key } },
      select: { level: true, resolvedAt: true },
    });
    expect(rows).toEqual([{ level: 'info', resolvedAt: NOW }]);
  });

  test('NG-418 K2-1 (a): a reopened heartbeat row still raises the stale alert, and the next success closes it again', async () => {
    const hb = heartbeatFor('reopen');
    await hb.markOk(new Date(NOW.getTime() - 49 * HOUR));
    // Admin "reopen": resolvedAt goes back to null (by id: the row is found first, then updated).
    const reopened = await admin.systemAlert.findFirstOrThrow({
      where: { source: 'call-changes', meta: { path: ['heartbeat'], equals: hb.key } },
      select: { id: true },
    });
    await admin.systemAlert.update({ where: { id: reopened.id }, data: { resolvedAt: null } });
    await carryCallChanges([EVENT], SYNC, failing, { now: NOW, loadReplay: noReplay, heartbeat: hb });
    expect(await staleAlerts(hb.key)).toHaveLength(1);

    // A successful run moves the instant and resolves the row again.
    await carryCallChanges([EVENT], SYNC, reaching, { now: NOW, loadReplay: noReplay, heartbeat: hb });
    expect((await hb.lastOk())?.toISOString()).toBe(NOW.toISOString());
    const row = await admin.systemAlert.findFirstOrThrow({
      where: { source: FANOUT_HEARTBEAT_SOURCE, meta: { path: ['heartbeat'], equals: hb.key } },
      select: { resolvedAt: true },
    });
    expect(row.resolvedAt?.toISOString()).toBe(NOW.toISOString());
  });

  test('NG-418 K2-1 (b): an admin "resolve" (resolvedAt = now) does not mask a 60 h failing streak', async () => {
    const hb = heartbeatFor('resolved-by-admin');
    await hb.markOk(new Date(NOW.getTime() - 60 * HOUR));
    const resolvedByAdmin = await admin.systemAlert.findFirstOrThrow({
      where: { source: 'call-changes', meta: { path: ['heartbeat'], equals: hb.key } },
      select: { id: true },
    });
    await admin.systemAlert.update({ where: { id: resolvedByAdmin.id }, data: { resolvedAt: NOW } });
    // The instant is still the 60 h old success, not the admin's timestamp.
    expect((await hb.lastOk())?.toISOString()).toBe(new Date(NOW.getTime() - 60 * HOUR).toISOString());
    await carryCallChanges([EVENT], SYNC, failing, { now: NOW, loadReplay: noReplay, heartbeat: hb });
    expect(await staleAlerts(hb.key)).toHaveLength(1);
  });
});
