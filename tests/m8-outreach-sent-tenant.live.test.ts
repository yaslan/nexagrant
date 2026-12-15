import { afterAll, beforeAll, describe, expect, test } from 'vitest';
import type { PrismaClient } from '@prisma/client';
import { createDbClient, withTenantOn } from '@/lib/db';
import { OUTREACH_STEP_MARKED_SENT, markOutreachStepSent } from '@/modules/m8/server/outreach-sent';
import { envValue } from './helpers/dotenv';
import { assertRlsSubjectRole, requireRlsTestUrl, skipOrFailInCi } from './helpers/live-db-role';

/**
 * NG-19 B-1/O-5: "Gönderdim" on a real database, measured as `fabrika_app` (NOBYPASSRLS).
 *
 * Tenant B names tenant A's DRAFTED step id. The mark must answer `not_found` and the row must stay
 * DRAFTED. The control runs the same call as tenant A on its own step: it answers `marked`, so the
 * refusal above is not a call that never reached the row.
 *
 * NG-539: the mark writes one AuditEvent (who, when) in the same transaction. The refused mark leaves
 * none; the control leaves exactly one, in tenant A, with A's user as actor; a second mark of the
 * same step is refused and adds none; tenant B cannot read A's audit row under RLS.
 *
 * `.live`: needs the docker-compose Postgres, `pnpm db:setup` and `pnpm db:rls-role`.
 */

const SUITE = 'm8-outreach-sent-tenant.live';
const RLS_URL = envValue('DATABASE_URL_RLS_TEST');
const ADMIN_URL = envValue('DATABASE_URL');
const RUN = `ng19-sent-${Date.now().toString(36)}`;

let rls: PrismaClient | undefined;
let admin: PrismaClient | undefined;
const tenants: string[] = [];
const users: string[] = [];

interface Fixture {
  tenantId: string;
  stepId: string;
  userId: string;
}

async function makeTenant(key: string): Promise<Fixture> {
  const org = `ORG-${RUN}-${key}`;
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
  const step = await admin!.outreachStep.create({
    data: { tenantId: t.id, seatId: seat.id, organizationId: org, seriesId: `SER-${RUN}-${key}`, day: 1, dueAt: new Date('2026-12-09T09:00:00Z'), status: 'DRAFTED' },
    select: { id: true },
  });
  return { tenantId: t.id, stepId: step.id, userId: user.id };
}

let a: Fixture;
let b: Fixture;

beforeAll(async () => {
  const rlsUrl = requireRlsTestUrl(RLS_URL, SUITE);
  if (!ADMIN_URL) skipOrFailInCi(SUITE, 'DATABASE_URL is not set');
  if (!rlsUrl || !ADMIN_URL) return;

  rls = createDbClient(rlsUrl);
  admin = createDbClient(ADMIN_URL);
  await rls.$connect();
  await assertRlsSubjectRole(rls, SUITE);

  a = await makeTenant('a');
  b = await makeTenant('b');
});

afterAll(async () => {
  if (!admin) return;
  for (const id of tenants) await admin.tenant.delete({ where: { id } }).catch(() => undefined);
  await admin.user.deleteMany({ where: { id: { in: users } } }).catch(() => undefined);
  await admin.auditEvent.deleteMany({ where: { tenantId: { in: tenants } } }).catch(() => undefined);
  await admin.$disconnect();
  await rls?.$disconnect();
});

describe('markOutreachStepSent across tenants (NG-19 B-1, O-5)', () => {
  test('tenant B cannot mark tenant A\'s step: not_found, and the row stays DRAFTED', async () => {
    const result = await withTenantOn(rls!, b.tenantId, (tx) =>
      markOutreachStepSent(tx, { tenantId: b.tenantId, stepId: a.stepId, actorId: b.userId, now: new Date() }),
    );
    expect(result).toBe('not_found');

    const row = await admin!.outreachStep.findUnique({ where: { id: a.stepId }, select: { status: true, doneAt: true } });
    expect(row).toEqual({ status: 'DRAFTED', doneAt: null });
    // NG-539: a refused mark records nobody.
    expect(await admin!.auditEvent.count({ where: { target: a.stepId } })).toBe(0);
  });

  test('control: tenant A marks its own step; the row becomes SENT', async () => {
    const now = new Date();
    const result = await withTenantOn(rls!, a.tenantId, (tx) =>
      markOutreachStepSent(tx, { tenantId: a.tenantId, stepId: a.stepId, actorId: a.userId, now }),
    );
    expect(result).toBe('marked');

    const row = await admin!.outreachStep.findUnique({ where: { id: a.stepId }, select: { status: true, doneAt: true } });
    expect(row).toEqual({ status: 'SENT', doneAt: now });

    // NG-539: exactly one audit row, in tenant A, naming A's user and the time of the mark.
    const audit = await admin!.auditEvent.findMany({
      where: { target: a.stepId },
      select: { tenantId: true, actorId: true, type: true, createdAt: true, data: true },
    });
    expect(audit).toEqual([
      {
        tenantId: a.tenantId,
        actorId: a.userId,
        type: OUTREACH_STEP_MARKED_SENT,
        createdAt: now,
        data: { from: 'DRAFTED', to: 'SENT', seatId: expect.any(String), day: 1 },
      },
    ]);
  });

  test('NG-539: a second mark of the same step is refused and adds no audit row', async () => {
    const result = await withTenantOn(rls!, a.tenantId, (tx) =>
      markOutreachStepSent(tx, { tenantId: a.tenantId, stepId: a.stepId, actorId: a.userId, now: new Date() }),
    );
    expect(result).toBe('not_markable');
    expect(await admin!.auditEvent.count({ where: { target: a.stepId } })).toBe(1);
  });

  test('NG-539: tenant B cannot read tenant A\'s audit row under RLS; tenant A can', async () => {
    const seenByB = await withTenantOn(rls!, b.tenantId, (tx) => tx.auditEvent.count({ where: { target: a.stepId } }));
    expect(seenByB).toBe(0);
    const seenByA = await withTenantOn(rls!, a.tenantId, (tx) => tx.auditEvent.count({ where: { target: a.stepId } }));
    expect(seenByA).toBe(1);
  });

  test('NG-539: the audit row and the status change share one transaction: a failed audit write leaves the step DRAFTED', async () => {
    // Tenant B's own step, untouched so far. The status write runs on the real transaction; only the
    // audit insert is made to fail, as a broken audit table would.
    await expect(
      withTenantOn(rls!, b.tenantId, (tx) => {
        const failingAudit = new Proxy(tx, {
          get: (target, key, receiver) =>
            key === 'auditEvent'
              ? { create: async () => { throw new Error('audit insert failed'); } }
              : Reflect.get(target, key, receiver),
        });
        return markOutreachStepSent(failingAudit, { tenantId: b.tenantId, stepId: b.stepId, actorId: b.userId, now: new Date() });
      }),
    ).rejects.toThrow('audit insert failed');

    const row = await admin!.outreachStep.findUnique({ where: { id: b.stepId }, select: { status: true, doneAt: true } });
    expect(row).toEqual({ status: 'DRAFTED', doneAt: null });
    expect(await admin!.auditEvent.count({ where: { target: b.stepId } })).toBe(0);
  });
});
