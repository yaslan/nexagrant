import { afterAll, beforeAll, describe, expect, test } from 'vitest';
import type { PrismaClient } from '@prisma/client';
import { createDbClient, withTenantOn } from '@/lib/db';
import { markOutreachStepSent, type MarkOutreachSentResult } from '@/modules/m8/server/outreach-sent';
import { declineInvitedSeat, type DeclineSeatOutcome } from '@/modules/m8/server/seat-transitions';
import { envValue } from './helpers/dotenv';
import { backendPid, waitForLockWaitOrSettle } from './helpers/lock-wait';
import { assertRlsSubjectRole, requireRlsTestUrl, skipOrFailInCi } from './helpers/live-db-role';

/**
 * NG-564 (NG-553 Ö1): the "Gönderdim" mark against a seat that is declined while the mark is in flight.
 *
 * `markOutreachStepSent` takes the ConsortiumSeat row lock first (outreach-sent.ts, "NG-553 lock
 * order"). Nothing else in the suite pins that lock: remove it and the NG-553 race tests still pass,
 * because the series-row lock alone makes them wait.
 *
 * Connection A declines the seat that owns the DRAFTED step (`declineInvitedSeat`): it writes the
 * seat row to DECLINED and keeps the transaction open. Connection B runs the mark on that step. The
 * only thing that can refuse the mark is the seat row lock: B must wait for A and then read a seat
 * that is no longer INVITED, answering `not_markable` and writing nothing. Without the seat lock B
 * reads the seat as INVITED before A commits, and writes SENT: `marked`.
 *
 * The decline does not touch the DRAFTED step (`stopOutreachForSeat` cancels PENDING rows only), and
 * the series has no PENDING row here, so the series-row lock is not taken by A either. The mark's
 * own series lock is free, so the seat lock is the only one B can wait on.
 *
 * Control: A declines the OTHER seat of the same opportunity. B must answer `marked` without waiting
 * (`settled`): the seat lock is per seat, not per opportunity.
 *
 * No fixed sleep: A commits only once B is seen waiting on a row lock (or has finished).
 *
 * `.live`: needs the docker-compose Postgres, `pnpm db:setup` and `pnpm db:rls-role`.
 */

const SUITE = 'm8-outreach-seat-decline-race.live';
const RLS_URL = envValue('DATABASE_URL_RLS_TEST');
const ADMIN_URL = envValue('DATABASE_URL');
const RUN = `ng564-decline-${Date.now().toString(36)}`;

let rls: PrismaClient | undefined;
let admin: PrismaClient | undefined;
const tenants: string[] = [];
const users: string[] = [];

interface Fixture {
  tenantId: string;
  userId: string;
  opportunityId: string;
  markSeatId: string;
  otherSeatId: string;
  markStepId: string;
}

/**
 * Two INVITED seats on one opportunity, each with its own organisation. The mark seat carries a
 * DRAFTED day-1 step and the closed rest of its series (no PENDING row: see the file header).
 */
async function makeSeat(key: string): Promise<Fixture> {
  const seriesId = `SER-${RUN}-${key}`;
  const t = await admin!.tenant.create({
    data: { name: `${RUN} ${key}`, slug: `${RUN}-${key}`, country: 'TR', kind: 'ORGANIZATION' },
    select: { id: true },
  });
  tenants.push(t.id);
  const user = await admin!.user.create({ data: { email: `${RUN}-${key}@example.test` }, select: { id: true } });
  users.push(user.id);
  await admin!.membership.create({ data: { tenantId: t.id, userId: user.id, role: 'TENANT_OWNER' } });
  const ws = await admin!.workspace.create({
    data: { tenantId: t.id, name: `${RUN} ${key}`, slug: `${RUN}-${key}` },
    select: { id: true },
  });
  const opp = await admin!.opportunity.create({
    data: { tenantId: t.id, workspaceId: ws.id, title: `${RUN} ${key}` },
    select: { id: true },
  });
  const markSeat = await admin!.consortiumSeat.create({
    data: { tenantId: t.id, opportunityId: opp.id, roleKey: 'research', required: true, status: 'INVITED', organizationId: `ORG-${RUN}-${key}-mark` },
    select: { id: true },
  });
  const otherSeat = await admin!.consortiumSeat.create({
    data: { tenantId: t.id, opportunityId: opp.id, roleKey: 'pilot', required: true, status: 'INVITED', organizationId: `ORG-${RUN}-${key}-other` },
    select: { id: true },
  });
  const markStep = await admin!.outreachStep.create({
    data: {
      tenantId: t.id, seatId: markSeat.id, organizationId: `ORG-${RUN}-${key}-mark`, seriesId,
      day: 1, dueAt: new Date('2026-12-09T09:00:00Z'), status: 'DRAFTED',
    },
    select: { id: true },
  });
  // MISSED rows keep the series open (closedSeriesIds): a DONE row would close it and refuse the mark.
  for (const day of [5, 10, 14]) {
    await admin!.outreachStep.create({
      data: {
        tenantId: t.id, seatId: markSeat.id, organizationId: `ORG-${RUN}-${key}-mark`, seriesId,
        day, dueAt: new Date(`2026-12-${String(day + 8).padStart(2, '0')}T09:00:00Z`), status: 'CANCELLED', outcome: 'MISSED', doneAt: new Date('2026-12-01T09:00:00Z'),
      },
    });
  }
  return {
    tenantId: t.id,
    userId: user.id,
    opportunityId: opp.id,
    markSeatId: markSeat.id,
    otherSeatId: otherSeat.id,
    markStepId: markStep.id,
  };
}

beforeAll(async () => {
  const rlsUrl = requireRlsTestUrl(RLS_URL, SUITE);
  if (!ADMIN_URL) skipOrFailInCi(SUITE, 'DATABASE_URL is not set');
  if (!rlsUrl || !ADMIN_URL) return;

  rls = createDbClient(rlsUrl);
  admin = createDbClient(ADMIN_URL);
  await rls.$connect();
  await assertRlsSubjectRole(rls, SUITE);
});

afterAll(async () => {
  if (!admin) return;
  for (const id of tenants) await admin.tenant.delete({ where: { id } }).catch(() => undefined);
  await admin.user.deleteMany({ where: { id: { in: users } } }).catch(() => undefined);
  await admin.auditEvent.deleteMany({ where: { tenantId: { in: tenants } } }).catch(() => undefined);
  await admin.$disconnect();
  await rls?.$disconnect();
});

/**
 * Declines `seatIdToDecline` on connection A inside an open transaction, starts the mark of the
 * DRAFTED step on connection B while A still holds the decline, and commits A once B waits on a lock
 * (or has finished). Returns the decline's outcome, the mark's answer, and how B was found.
 */
async function markWhileSeatIsDeclined(
  f: Fixture,
  seatIdToDecline: string,
): Promise<{ declined: DeclineSeatOutcome; result: MarkOutreachSentResult; before: 'lock_wait' | 'settled' }> {
  let markP!: Promise<MarkOutreachSentResult>;
  let markPid: number | undefined;
  let before!: 'lock_wait' | 'settled';
  let declined!: DeclineSeatOutcome;
  await withTenantOn(rls!, f.tenantId, async (tx) => {
    declined = await declineInvitedSeat(tx, {
      tenantId: f.tenantId,
      seatId: seatIdToDecline,
      opportunityId: f.opportunityId,
      now: new Date(),
    });
    markP = withTenantOn(rls!, f.tenantId, async (t) => {
      markPid = await backendPid(t);
      return markOutreachStepSent(t, { tenantId: f.tenantId, stepId: f.markStepId, actorId: f.userId, now: new Date() });
    });
    before = await waitForLockWaitOrSettle(admin!, () => markPid, markP);
  }, { timeout: 20_000 });
  return { declined, result: await markP, before };
}

describe('markOutreachStepSent while its seat is declined (NG-564 Ö1)', () => {
  test('control: declining the other seat of the opportunity leaves the mark marked, without waiting', async () => {
    const f = await makeSeat('control');
    const { declined, result, before } = await markWhileSeatIsDeclined(f, f.otherSeatId);
    expect(declined).toBe('declined');
    expect(result).toBe('marked');
    // The seat lock is per seat: B does not queue behind a decline of another seat.
    expect(before).toBe('settled');
    const row = await admin!.outreachStep.findUnique({ where: { id: f.markStepId }, select: { status: true } });
    expect(row).toEqual({ status: 'SENT' });
  });

  test('a seat declined by another transaction mid-mark is not marked: not_markable, the row stays DRAFTED', async () => {
    const f = await makeSeat('race');
    const { declined, result, before } = await markWhileSeatIsDeclined(f, f.markSeatId);
    expect(declined).toBe('declined');
    // B queued on the seat row lock held by the decline, not on a series row.
    expect(before).toBe('lock_wait');
    expect(result).toBe('not_markable');

    const row = await admin!.outreachStep.findUnique({ where: { id: f.markStepId }, select: { status: true, doneAt: true } });
    expect(row).toEqual({ status: 'DRAFTED', doneAt: null });
    expect(await admin!.auditEvent.count({ where: { target: f.markStepId } })).toBe(0);
  });
});
