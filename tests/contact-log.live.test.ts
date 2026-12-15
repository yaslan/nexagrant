import { afterAll, beforeAll, describe, expect, test, vi } from 'vitest';
import type { PrismaClient } from '@prisma/client';
import { envValue } from './helpers/dotenv';
import { assertRlsSubjectRole, requireRlsTestUrl, skipOrFailInCi } from './helpers/live-db-role';
import { presentIds } from './helpers/teardown-guard';

/**
 * NG-56 (BE-15, spec §17.3) — `ContactLog` on a real database.
 *
 *  Export (F1, ADR-0010 row 87 "E"):
 *   - the subject's own contact rows (`createdById`) are in the per-subject export;
 *   - another person's rows are not; `leadContactId` (a pointer to a third party's
 *     LeadContact row) is not exported.
 *
 *  Writer (F2 / F6, measured as `fabrika_app`, NOBYPASSRLS, asserted):
 *   - without an APPLY decision, a person row is not written, and no row is written for a
 *     WITHDRAWN opportunity either (row count measured, not the return value);
 *   - a person of another tenant is refused by the writer, and a raw INSERT that names another
 *     tenant's person is refused by the composite foreign key `(leadContactId, tenantId)`.
 *
 * `.live`: needs the docker-compose Postgres, `pnpm db:setup` and `pnpm db:rls-role`.
 */

const SUITE = 'contact-log.live';
const RLS_URL = envValue('DATABASE_URL_RLS_TEST');
const ADMIN_URL = envValue('DATABASE_URL');
const RUN = `ng56-${Date.now().toString(36)}`;

const state = vi.hoisted(() => ({ rls: undefined as PrismaClient | undefined }));
const session = vi.hoisted(() => ({ userId: '', tenantId: '' }));

vi.mock('@/lib/auth', () => ({
  auth: async () => ({ user: { id: session.userId }, tenantId: session.tenantId }),
}));

vi.mock('@/lib/db', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/db')>();
  return {
    ...actual,
    withTenant: (tenantId: string, cb: Parameters<typeof actual.withTenant>[1]) =>
      actual.withTenantOn(state.rls!, tenantId, cb),
  };
});

const { createDbClient, withTenantOn } = await import('@/lib/db');
const { recordContactLog } = await import('@/lib/contact-log/records');
const { exportUserData } = await import('@/actions/user/export-data');

let admin: PrismaClient | undefined;
const tenants: string[] = [];
const users: string[] = [];

type Tenant = { tenantId: string; userId: string; neighbourId: string; workspaceId: string };
let a: Tenant;
let b: Tenant;
/** Opportunity with an APPLY decision, ACTIVE. */
let oppApplied = '';
/** Opportunity with no decision at all, ACTIVE. */
let oppNoDecision = '';
/** Opportunity with an APPLY decision, then WITHDRAWN. */
let oppWithdrawn = '';
/** A LeadContact in tenant A and one in tenant B. */
let leadA = '';
let leadB = '';
/** The subject's own ContactLog row (tenant A, names leadA) and the neighbour's row. */
let subjectRowId = '';
const SUBJECT_SUMMARY = `subject-summary-${RUN}`;
const NEIGHBOUR_SUMMARY = `neighbour-summary-${RUN}`;

async function makeUser(key: string): Promise<string> {
  const u = await admin!.user.create({ data: { email: `${RUN}-${key}@example.com`, name: `Kişi ${key}` } });
  users.push(u.id);
  return u.id;
}

async function makeTenant(key: string): Promise<Tenant> {
  const t = await admin!.tenant.create({
    data: { name: `${RUN} ${key}`, slug: `${RUN}-${key}`, country: 'TR', kind: 'ORGANIZATION' },
    select: { id: true },
  });
  tenants.push(t.id);
  const userId = await makeUser(`${key}-subject`);
  const neighbourId = await makeUser(`${key}-neighbour`);
  await admin!.membership.createMany({
    data: [
      { tenantId: t.id, userId, role: 'TENANT_OWNER' },
      { tenantId: t.id, userId: neighbourId, role: 'TENANT_OWNER' },
    ],
  });
  const ws = await admin!.workspace.create({
    data: { tenantId: t.id, name: `${RUN} ${key}`, slug: `${RUN}-${key}` },
    select: { id: true },
  });
  return { tenantId: t.id, userId, neighbourId, workspaceId: ws.id };
}

async function makeOpportunity(
  f: Tenant,
  key: string,
  status: 'ACTIVE' | 'WITHDRAWN',
  applied: boolean,
): Promise<string> {
  const opp = await admin!.opportunity.create({
    data: { tenantId: f.tenantId, workspaceId: f.workspaceId, title: `${RUN} ${key}`, status },
    select: { id: true },
  });
  if (applied) {
    await admin!.decisionLog.create({
      data: {
        tenantId: f.tenantId,
        opportunityId: opp.id,
        kind: 'APPLY',
        reason: 'test',
        decidedById: f.userId,
      },
    });
  }
  return opp.id;
}

async function makeLead(tenantId: string, key: string): Promise<string> {
  const org = await admin!.leadOrganization.create({
    data: { tenantId, name: `${RUN} org ${key}` },
    select: { id: true },
  });
  const lead = await admin!.leadContact.create({
    data: { tenantId, organizationId: org.id, fullName: `${RUN} person ${key}` },
    select: { id: true },
  });
  return lead.id;
}

function signIn(f: Tenant) {
  session.userId = f.userId;
  session.tenantId = f.tenantId;
}

beforeAll(async () => {
  const rlsUrl = requireRlsTestUrl(RLS_URL, SUITE);
  if (!ADMIN_URL) skipOrFailInCi(SUITE, 'DATABASE_URL is not set');
  if (!rlsUrl || !ADMIN_URL) return;

  state.rls = createDbClient(rlsUrl);
  admin = createDbClient(ADMIN_URL);
  await state.rls.$connect();
  await assertRlsSubjectRole(state.rls, SUITE);

  a = await makeTenant('a');
  b = await makeTenant('b');

  oppApplied = await makeOpportunity(a, 'applied', 'ACTIVE', true);
  oppNoDecision = await makeOpportunity(a, 'nodecision', 'ACTIVE', false);
  oppWithdrawn = await makeOpportunity(a, 'withdrawn', 'WITHDRAWN', true);
  leadA = await makeLead(a.tenantId, 'a');
  leadB = await makeLead(b.tenantId, 'b');

  // Written directly by the admin client, so the export test does not depend on the writer.
  const subjectRow = await admin.contactLog.create({
    data: {
      tenantId: a.tenantId,
      opportunityId: oppApplied,
      channel: 'EMAIL',
      leadContactId: leadA,
      summary: SUBJECT_SUMMARY,
      contactedAt: new Date('2027-01-10T10:00:00.000Z'),
      createdById: a.userId,
    },
    select: { id: true },
  });
  subjectRowId = subjectRow.id;
  await admin.contactLog.create({
    data: {
      tenantId: a.tenantId,
      opportunityId: oppApplied,
      channel: 'PHONE',
      leadContactId: leadA,
      summary: NEIGHBOUR_SUMMARY,
      contactedAt: new Date('2027-01-11T10:00:00.000Z'),
      createdById: a.neighbourId,
    },
  });
});

afterAll(async () => {
  if (admin) {
    await admin.tenant.deleteMany({ where: { id: { in: presentIds(tenants) } } });
    await admin.user.deleteMany({ where: { id: { in: presentIds(users) } } });
    await admin.$disconnect();
  }
  await state.rls?.$disconnect();
});

describe('DSAR: the subject\'s own contact rows are exported (F1, ADR-0010 row 87)', () => {
  test('includes the subject\'s row, excludes the neighbour\'s row and the leadContactId pointer', async () => {
    signIn(a);
    const result = await exportUserData();
    expect(result.success).toBe(true);

    const rows = result.data?.tables.ContactLog as Array<Record<string, unknown>> | undefined;
    expect(rows).toBeDefined();
    expect(rows).toHaveLength(1);
    const row = rows?.[0];
    if (!row) throw new Error('ContactLog export: the subject row is missing');
    expect(row.id).toBe(subjectRowId);
    expect(row.summary).toBe(SUBJECT_SUMMARY);
    expect(JSON.stringify(result.data)).not.toContain(NEIGHBOUR_SUMMARY);
    expect(row).not.toHaveProperty('leadContactId');
    expect(JSON.stringify(result.data)).not.toContain(leadA);
  });
});

describe('writer: person data waits for APPLY, measured on fabrika_app (F2 / F6)', () => {
  test('control: an applied, ACTIVE opportunity writes the person row', async () => {
    const before = await admin!.contactLog.count({ where: { opportunityId: oppApplied } });
    const res = await recordContactLog(
      { tenantId: a.tenantId, userId: a.userId, role: 'TENANT_OWNER' },
      { opportunityId: oppApplied, channel: 'MEETING', leadContactId: leadA, summary: 'Görüşme notu' },
    );
    expect(res).toHaveProperty('contactLog');
    const after = await admin!.contactLog.count({ where: { opportunityId: oppApplied } });
    expect(after - before).toBe(1);
  });

  test('no APPLY decision: refused, and zero rows are written', async () => {
    const res = await recordContactLog(
      { tenantId: a.tenantId, userId: a.userId, role: 'TENANT_OWNER' },
      { opportunityId: oppNoDecision, channel: 'EMAIL', leadContactId: leadA, summary: 'Ön görüşme' },
    );
    expect(res).toEqual({ refused: 'NOT_APPLIED' });
    expect(await admin!.contactLog.count({ where: { opportunityId: oppNoDecision } })).toBe(0);
  });

  test('WITHDRAWN (even with an APPLY decision): refused, and zero rows are written', async () => {
    const res = await recordContactLog(
      { tenantId: a.tenantId, userId: a.userId, role: 'TENANT_OWNER' },
      { opportunityId: oppWithdrawn, channel: 'EMAIL', leadContactId: leadA, summary: 'Geri çekilmiş' },
    );
    expect(res).toEqual({ refused: 'NOT_APPLIED' });
    expect(await admin!.contactLog.count({ where: { opportunityId: oppWithdrawn } })).toBe(0);
  });

  test('a person of another tenant is refused by the writer, and no row is written', async () => {
    const res = await recordContactLog(
      { tenantId: a.tenantId, userId: a.userId, role: 'TENANT_OWNER' },
      { opportunityId: oppApplied, channel: 'EMAIL', leadContactId: leadB, summary: 'Başka kiracı' },
    );
    expect(res).toEqual({ refused: 'PERSON_NOT_FOUND' });
    expect(
      await admin!.contactLog.count({ where: { opportunityId: oppApplied, leadContactId: leadB } }),
    ).toBe(0);
  });

  test('a raw INSERT naming another tenant\'s person is refused by the composite foreign key', async () => {
    const before = await admin!.contactLog.count({ where: { leadContactId: leadB } });
    await expect(
      withTenantOn(state.rls!, a.tenantId, (tx) =>
        tx.contactLog.create({
          data: {
            tenantId: a.tenantId,
            opportunityId: oppApplied,
            channel: 'EMAIL',
            leadContactId: leadB,
            summary: 'Doğrudan INSERT',
            contactedAt: new Date(),
            createdById: a.userId,
          },
        }),
      ),
    ).rejects.toThrow(/foreign key|ContactLog_leadContactId_tenantId_fkey/i);
    expect(await admin!.contactLog.count({ where: { leadContactId: leadB } })).toBe(before);
  });
});
