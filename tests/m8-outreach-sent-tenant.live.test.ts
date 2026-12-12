import { afterAll, beforeAll, describe, expect, test } from 'vitest';
import type { PrismaClient } from '@prisma/client';
import { createDbClient, withTenantOn } from '@/lib/db';
import { markOutreachStepSent } from '@/modules/m8/server/outreach-sent';
import { envValue } from './helpers/dotenv';
import { assertRlsSubjectRole, requireRlsTestUrl, skipOrFailInCi } from './helpers/live-db-role';

/**
 * NG-19 B-1/O-5: "Gönderdim" on a real database, measured as `fabrika_app` (NOBYPASSRLS).
 *
 * Tenant B names tenant A's DRAFTED step id. The mark must answer `not_found` and the row must stay
 * DRAFTED. The control runs the same call as tenant A on its own step: it answers `marked`, so the
 * refusal above is not a call that never reached the row.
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

interface Fixture {
  tenantId: string;
  stepId: string;
}

async function makeTenant(key: string): Promise<Fixture> {
  const org = `ORG-${RUN}-${key}`;
  const t = await admin!.tenant.create({
    data: { name: `${RUN} ${key}`, slug: `${RUN}-${key}`, country: 'TR', kind: 'ORGANIZATION' },
    select: { id: true },
  });
  tenants.push(t.id);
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
  return { tenantId: t.id, stepId: step.id };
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
  await admin.$disconnect();
  await rls?.$disconnect();
});

describe('markOutreachStepSent across tenants (NG-19 B-1, O-5)', () => {
  test('tenant B cannot mark tenant A\'s step: not_found, and the row stays DRAFTED', async () => {
    const result = await withTenantOn(rls!, b.tenantId, (tx) =>
      markOutreachStepSent(tx, { tenantId: b.tenantId, stepId: a.stepId, now: new Date() }),
    );
    expect(result).toBe('not_found');

    const row = await admin!.outreachStep.findUnique({ where: { id: a.stepId }, select: { status: true, doneAt: true } });
    expect(row).toEqual({ status: 'DRAFTED', doneAt: null });
  });

  test('control: tenant A marks its own step; the row becomes SENT', async () => {
    const result = await withTenantOn(rls!, a.tenantId, (tx) =>
      markOutreachStepSent(tx, { tenantId: a.tenantId, stepId: a.stepId, now: new Date() }),
    );
    expect(result).toBe('marked');

    const row = await admin!.outreachStep.findUnique({ where: { id: a.stepId }, select: { status: true } });
    expect(row).toEqual({ status: 'SENT' });
  });
});
