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
  carryCallChanges,
  systemAlertHeartbeat,
  type PropagationResult,
  type TopicChangeEvent,
} from '@/lib/calls/call-changes';
import { ALERT_DEDUPE_KEY_KEY, ALERT_REPEAT_COUNT_KEY } from '@/lib/observability/system-alert';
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

describe.skipIf(!HAS_DB)('NG-418 K3-a: a fan-out failing for over 48 h raises one standing alert (live)', () => {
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

  test('last success 49 h ago: alert once, the second failing run folds into it', async () => {
    const hb = heartbeatFor('h49');
    await hb.markOk(new Date(NOW.getTime() - 49 * HOUR));

    const first = await carryCallChanges([EVENT], SYNC, failing, { now: NOW, loadReplay: noReplay, heartbeat: hb });
    expect(first).toMatchObject({ fanoutFailed: true });
    const afterFirst = await staleAlerts(hb.key);
    expect(afterFirst).toHaveLength(1);
    expect(afterFirst[0]).toMatchObject({ level: 'error' });
    expect(afterFirst[0]?.message).toContain('49 h');
    expect(afterFirst[0]?.meta).toMatchObject({ hoursSince: 49, replayWindowHours: 72, seenBy: SYNC });

    // The failing run did not move the heartbeat.
    expect((await hb.lastOk())?.toISOString()).toBe(new Date(NOW.getTime() - 49 * HOUR).toISOString());

    await carryCallChanges([EVENT], SYNC, failing, { now: new Date(NOW.getTime() + 60_000), loadReplay: noReplay, heartbeat: hb });
    const afterSecond = await staleAlerts(hb.key);
    expect(afterSecond.map((a) => a.id)).toEqual(afterFirst.map((a) => a.id));
    expect((afterSecond[0]?.meta as Record<string, unknown>)[ALERT_REPEAT_COUNT_KEY]).toBe(2);
  });

  test('last success 47 h ago: no alert', async () => {
    const hb = heartbeatFor('h47');
    await hb.markOk(new Date(NOW.getTime() - 47 * HOUR));
    await carryCallChanges([EVENT], SYNC, failing, { now: NOW, loadReplay: noReplay, heartbeat: hb });
    expect(await staleAlerts(hb.key)).toHaveLength(0);
  });

  test('a run that reaches every tenant moves the heartbeat; the next run raises nothing', async () => {
    const hb = heartbeatFor('recover');
    await hb.markOk(new Date(NOW.getTime() - 30 * HOUR));
    await carryCallChanges([EVENT], SYNC, reaching, { now: NOW, loadReplay: noReplay, heartbeat: hb });
    expect((await hb.lastOk())?.toISOString()).toBe(NOW.toISOString());

    // An older `now` (a slower sync finishing later) does not move it back.
    await hb.markOk(new Date(NOW.getTime() - HOUR));
    expect((await hb.lastOk())?.toISOString()).toBe(NOW.toISOString());

    await carryCallChanges([EVENT], SYNC, failing, { now: new Date(NOW.getTime() + 47 * HOUR), loadReplay: noReplay, heartbeat: hb });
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
