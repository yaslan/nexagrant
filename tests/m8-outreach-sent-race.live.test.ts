import { afterAll, beforeAll, describe, expect, test } from 'vitest';
import type { PrismaClient } from '@prisma/client';
import { createDbClient, withTenantOn } from '@/lib/db';
import { markOutreachStepSent, type MarkOutreachSentResult } from '@/modules/m8/server/outreach-sent';
import { envValue } from './helpers/dotenv';
import { assertRlsSubjectRole, requireRlsTestUrl, skipOrFailInCi } from './helpers/live-db-role';

/**
 * NG-553: the "Gönderdim" mark against a series that closes while the mark is in flight.
 *
 * Connection A (the closing side) cancels the series' later step as SUPERSEDED, the way a re-invite
 * closes an old series (NG-538), and keeps its transaction open. While A holds that write, connection B
 * runs the mark on the DRAFTED step of the same series. The seat stays INVITED, so only the series
 * closure can refuse the mark. Before the fix B reads the series before A commits, sees it open, and
 * writes SENT: the mark answers `marked` and the step of a closed series is SENT. After the fix B
 * takes the row lock on the series, waits for A to commit, reads the closed series and answers
 * `not_markable`, writing nothing.
 *
 * The control keeps A's write harmless (no closure): B must answer `marked`, so the refusal above is
 * not a mark that never reached the row.
 *
 * `.live`: needs the docker-compose Postgres, `pnpm db:setup` and `pnpm db:rls-role`.
 */

const SUITE = 'm8-outreach-sent-race.live';
const RLS_URL = envValue('DATABASE_URL_RLS_TEST');
const ADMIN_URL = envValue('DATABASE_URL');
const RUN = `ng553-race-${Date.now().toString(36)}`;
/** How long connection A keeps its closing write open while B runs. */
const HOLD_MS = 1500;

let rls: PrismaClient | undefined;
let admin: PrismaClient | undefined;
const tenants: string[] = [];
const users: string[] = [];

interface Fixture {
  tenantId: string;
  userId: string;
  markStepId: string;
  laterStepId: string;
}

async function makeSeries(key: string): Promise<Fixture> {
  const org = `ORG-${RUN}-${key}`;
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
  const seat = await admin!.consortiumSeat.create({
    data: { tenantId: t.id, opportunityId: opp.id, roleKey: 'research', required: true, status: 'INVITED', organizationId: org },
    select: { id: true },
  });
  const markStep = await admin!.outreachStep.create({
    data: { tenantId: t.id, seatId: seat.id, organizationId: org, seriesId, day: 1, dueAt: new Date('2026-12-09T09:00:00Z'), status: 'DRAFTED' },
    select: { id: true },
  });
  const laterStep = await admin!.outreachStep.create({
    data: { tenantId: t.id, seatId: seat.id, organizationId: org, seriesId, day: 2, dueAt: new Date('2026-12-11T09:00:00Z'), status: 'PENDING' },
    select: { id: true },
  });
  return { tenantId: t.id, userId: user.id, markStepId: markStep.id, laterStepId: laterStep.id };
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
 * Runs `write` on connection A inside an open transaction, starts the mark on connection B while A
 * still holds its write, keeps A open for HOLD_MS, then commits A. Returns the mark's answer.
 */
async function markWhileSeriesIsWritten(
  f: Fixture,
  write: (tx: Parameters<Parameters<typeof withTenantOn>[2]>[0]) => Promise<unknown>,
): Promise<MarkOutreachSentResult> {
  let markP!: Promise<MarkOutreachSentResult>;
  await withTenantOn(rls!, f.tenantId, async (tx) => {
    await write(tx);
    markP = withTenantOn(rls!, f.tenantId, (t) =>
      markOutreachStepSent(t, { tenantId: f.tenantId, stepId: f.markStepId, actorId: f.userId, now: new Date() }),
    );
    await Promise.race([markP.catch(() => 'error' as const), new Promise((r) => setTimeout(r, HOLD_MS))]);
  });
  return markP;
}

describe('markOutreachStepSent while the series closes (NG-553)', () => {
  test('control: a concurrent write that does not close the series leaves the mark marked', async () => {
    const f = await makeSeries('control');
    const result = await markWhileSeriesIsWritten(f, (tx) =>
      tx.outreachStep.update({ where: { id: f.laterStepId }, data: { day: 2 } }),
    );
    expect(result).toBe('marked');
    const row = await admin!.outreachStep.findUnique({ where: { id: f.markStepId }, select: { status: true } });
    expect(row).toEqual({ status: 'SENT' });
  });

  test('a series closed by another transaction mid-mark is not marked: not_markable, the row stays DRAFTED', async () => {
    const f = await makeSeries('race');
    const result = await markWhileSeriesIsWritten(f, (tx) =>
      tx.outreachStep.update({ where: { id: f.laterStepId }, data: { status: 'CANCELLED', outcome: 'SUPERSEDED' } }),
    );
    expect(result).toBe('not_markable');

    const row = await admin!.outreachStep.findUnique({ where: { id: f.markStepId }, select: { status: true, doneAt: true } });
    expect(row).toEqual({ status: 'DRAFTED', doneAt: null });
    expect(await admin!.auditEvent.count({ where: { target: f.markStepId } })).toBe(0);
  });
});
