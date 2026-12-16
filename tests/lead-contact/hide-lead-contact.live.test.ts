import { afterAll, beforeAll, describe, expect, test, vi } from 'vitest';
import type { PrismaClient } from '@prisma/client';
import { envValue } from '../helpers/dotenv';
import { assertRlsSubjectRole, requireRlsTestUrl, skipOrFailInCi } from '../helpers/live-db-role';

/**
 * NG-516 (K-591271 = A) on a real database, measured as `fabrika_app` (NOBYPASSRLS).
 *
 * The administrator hides one outside person through the real server action, and the rest of the
 * product must see the result:
 *  - a MEMBER and a PIPELINE_MANAGER are refused, and the person stays visible;
 *  - a TENANT_OWNER hides the person: `deletedAt` + `deletionReason: admin_hidden`, one
 *    `lead_contact.hidden` AuditEvent with the reason only (no name);
 *  - a second hide answers already_hidden and writes no second audit row;
 *  - another tenant's person answers NOT_FOUND and is not touched;
 *  - the hidden person leaves `getLead`; the neighbour in the same organisation stays;
 *  - a contact-log note naming the hidden person is refused (PERSON_NOT_FOUND); the same note to
 *    the neighbour is accepted (positive control);
 *  - the single-person export (DSAR) still returns the hidden person's rows;
 *  - the purge keeps the hidden row at 179 days and deletes it at 181 days, measured from the
 *    `deletedAt` that the real hide action wrote.
 *
 * Module access is mocked open: the fixture tenant has no ModuleState rows, and the module gate is
 * tested elsewhere. The tenant check, the role check and the tenant filter are NOT mocked.
 *
 * `.live`: needs the docker-compose Postgres, `pnpm db:setup` and `pnpm db:rls-role`.
 */

const SUITE = 'lead-contact-hide.live';
const RLS_URL = envValue('DATABASE_URL_RLS_TEST');
const ADMIN_URL = envValue('DATABASE_URL');
const RUN = `ng516-${Date.now().toString(36)}`;
const DAY_MS = 24 * 60 * 60 * 1000;

const state = vi.hoisted(() => ({ rls: undefined as PrismaClient | undefined }));
const session = vi.hoisted(() => ({ userId: '', tenantId: '', role: '' }));

vi.mock('@/lib/auth', () => ({
  auth: async () => ({ user: { id: session.userId }, tenantId: session.tenantId, role: session.role }),
}));

vi.mock('@/lib/db', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/db')>();
  return {
    ...actual,
    withTenant: (tenantId: string, cb: Parameters<typeof actual.withTenant>[1]) =>
      actual.withTenantOn(state.rls!, tenantId, cb),
    get prisma() {
      return state.rls!;
    },
  };
});

vi.mock('@/lib/modules/access', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/modules/access')>();
  return { ...actual, assertModuleAccess: vi.fn(async () => ({})), assertModuleWrite: vi.fn(async () => undefined) };
});
vi.mock('next/cache', () => ({ revalidatePath: vi.fn() }));
vi.mock('next-intl/server', () => ({ getLocale: vi.fn(async () => 'tr') }));

const { createDbClient, withTenantOn } = await import('@/lib/db');
const { hideLeadContactAction } = await import('@/app/[locale]/(app)/[workspace]/musteri-hatti/actions');
const { getLead } = await import('@/modules/m18/server/leads-repo');
const { recordContactLog } = await import('@/lib/contact-log/records');
const { exportLeadContactContactLog } = await import('@/lib/lead-contact/single-export');
const { purgeHiddenLeadContacts } = await import('@/lib/lead-contact/retention');

let admin: PrismaClient | undefined;
const tenants: string[] = [];
const users: string[] = [];

type Fixture = { tenantId: string; ownerId: string; memberId: string; managerId: string; workspaceId: string };
let a: Fixture;
let b: Fixture;
let orgId = '';
let personHidden = '';
let personNeighbour = '';
let personOther = '';
let oppA = '';

async function makeUser(key: string): Promise<string> {
  const u = await admin!.user.create({ data: { email: `${RUN}-${key}@example.com`, name: `Kişi ${key}` } });
  users.push(u.id);
  return u.id;
}

async function makeTenant(key: string): Promise<Fixture> {
  const t = await admin!.tenant.create({
    data: { name: `${RUN} ${key}`, slug: `${RUN}-${key}`, country: 'TR', kind: 'ORGANIZATION' },
    select: { id: true },
  });
  tenants.push(t.id);
  const ownerId = await makeUser(`${key}-owner`);
  const memberId = await makeUser(`${key}-member`);
  const managerId = await makeUser(`${key}-manager`);
  await admin!.membership.createMany({
    data: [
      { tenantId: t.id, userId: ownerId, role: 'TENANT_OWNER' },
      { tenantId: t.id, userId: memberId, role: 'MEMBER' },
      { tenantId: t.id, userId: managerId, role: 'PIPELINE_MANAGER' },
    ],
  });
  const ws = await admin!.workspace.create({
    data: { tenantId: t.id, name: `${RUN} ${key}`, slug: `${RUN}-${key}` },
    select: { id: true },
  });
  return { tenantId: t.id, ownerId, memberId, managerId, workspaceId: ws.id };
}

async function makePerson(tenantId: string, organizationId: string, key: string): Promise<string> {
  const p = await admin!.leadContact.create({
    data: { tenantId, organizationId, fullName: `${RUN} person ${key}` },
    select: { id: true },
  });
  return p.id;
}

function signIn(f: Fixture, role: 'TENANT_OWNER' | 'TENANT_ADMIN' | 'MEMBER' | 'PIPELINE_MANAGER') {
  session.tenantId = f.tenantId;
  session.role = role;
  session.userId = role === 'TENANT_OWNER' || role === 'TENANT_ADMIN' ? f.ownerId : role === 'MEMBER' ? f.memberId : f.managerId;
}

function scopeOf(f: Fixture) {
  return { tenantId: f.tenantId, userId: f.ownerId, role: 'TENANT_OWNER' };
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
  const org = await admin.leadOrganization.create({ data: { tenantId: a.tenantId, name: `${RUN} org` }, select: { id: true } });
  orgId = org.id;
  personHidden = await makePerson(a.tenantId, orgId, 'hidden');
  personNeighbour = await makePerson(a.tenantId, orgId, 'neighbour');
  const orgB = await admin.leadOrganization.create({ data: { tenantId: b.tenantId, name: `${RUN} org b` }, select: { id: true } });
  personOther = await makePerson(b.tenantId, orgB.id, 'other');

  const opp = await admin.opportunity.create({
    data: { tenantId: a.tenantId, workspaceId: a.workspaceId, title: `${RUN} opp`, status: 'ACTIVE' },
    select: { id: true },
  });
  oppA = opp.id;
  // Person data waits for "başvur": an APPLY decision is what lets a note name a person.
  await admin.decisionLog.create({ data: { tenantId: a.tenantId, opportunityId: oppA, kind: 'APPLY', reason: RUN } });
  await admin.contactLog.create({
    data: { tenantId: a.tenantId, opportunityId: oppA, channel: 'EMAIL', leadContactId: personHidden, summary: `${RUN} earlier note`, contactedAt: new Date('2026-12-01T10:00:00.000Z') },
  });
});

afterAll(async () => {
  if (!admin) return;
  for (const id of tenants) await admin.tenant.delete({ where: { id } }).catch(() => undefined);
  if (users.length) await admin.user.deleteMany({ where: { id: { in: users } } });
  await admin.$disconnect();
  await state.rls?.$disconnect();
});

describe('hide one outside person (NG-516, K-591271 = A)', () => {
  test('a MEMBER and a PIPELINE_MANAGER are refused and the person stays visible', async () => {
    for (const role of ['MEMBER', 'PIPELINE_MANAGER'] as const) {
      signIn(a, role);
      const result = await hideLeadContactAction({ leadContactId: personHidden });
      expect(result.ok).toBe(false);
    }
    const row = await admin!.leadContact.findUnique({ where: { id: personHidden }, select: { deletedAt: true } });
    expect(row?.deletedAt).toBeNull();
  });

  test('a TENANT_OWNER hides the person: deletedAt set, one audit row with the reason only', async () => {
    signIn(a, 'TENANT_OWNER');
    const result = await hideLeadContactAction({ leadContactId: personHidden });
    expect(result).toEqual({ ok: true, data: { status: 'hidden' } });

    const row = await admin!.leadContact.findUnique({
      where: { id: personHidden },
      select: { deletedAt: true, deletionReason: true },
    });
    expect(row?.deletedAt).toBeInstanceOf(Date);
    expect(row?.deletionReason).toBe('admin_hidden');

    const audit = await admin!.auditEvent.findMany({
      where: { tenantId: a.tenantId, type: 'lead_contact.hidden', target: personHidden },
    });
    expect(audit).toHaveLength(1);
    expect(audit[0]!.actorId).toBe(a.ownerId);
    expect(audit[0]!.data).toEqual({ reason: 'admin_hidden' });
    expect(JSON.stringify(audit[0]!.data)).not.toContain(RUN);
  });

  test('a TENANT_ADMIN may hide a person too (client_pipeline_admin)', async () => {
    const pid = await makePerson(a.tenantId, orgId, 'tenant-admin');
    signIn(a, 'TENANT_ADMIN');
    const result = await hideLeadContactAction({ leadContactId: pid });
    expect(result).toEqual({ ok: true, data: { status: 'hidden' } });
    const row = await admin!.leadContact.findUnique({ where: { id: pid }, select: { deletedAt: true } });
    expect(row?.deletedAt).toBeInstanceOf(Date);
  });

  test('a second hide answers already_hidden and writes no second audit row', async () => {
    signIn(a, 'TENANT_OWNER');
    const result = await hideLeadContactAction({ leadContactId: personHidden });
    expect(result).toEqual({ ok: true, data: { status: 'already_hidden' } });
    const count = await admin!.auditEvent.count({ where: { tenantId: a.tenantId, type: 'lead_contact.hidden', target: personHidden } });
    expect(count).toBe(1);
  });

  test('another tenant’s person answers NOT_FOUND and is not touched', async () => {
    signIn(a, 'TENANT_OWNER');
    const result = await hideLeadContactAction({ leadContactId: personOther });
    expect(result).toEqual({ ok: false, code: 'NOT_FOUND' });
    const row = await admin!.leadContact.findUnique({ where: { id: personOther }, select: { deletedAt: true } });
    expect(row?.deletedAt).toBeNull();
  });

  test('a malformed id (a comma list) is refused before any write', async () => {
    signIn(a, 'TENANT_OWNER');
    const result = await hideLeadContactAction({ leadContactId: `${personNeighbour},${personHidden}` });
    expect(result.ok).toBe(false);
    const row = await admin!.leadContact.findUnique({ where: { id: personNeighbour }, select: { deletedAt: true } });
    expect(row?.deletedAt).toBeNull();
  });

  test('the hidden person leaves getLead; the neighbour stays', async () => {
    const lead = await withTenantOn(state.rls!, a.tenantId, (tx) => getLead(tx, a.tenantId, orgId));
    const ids = (lead?.contacts ?? []).map((c) => c.id);
    expect(ids).toContain(personNeighbour);
    expect(ids).not.toContain(personHidden);
  });

  test('a note naming the neighbour is accepted (control), a note naming the hidden person is refused', async () => {
    const control = await recordContactLog(scopeOf(a), {
      opportunityId: oppA,
      channel: 'EMAIL',
      leadContactId: personNeighbour,
      summary: `${RUN} note to neighbour`,
    });
    expect('contactLog' in control).toBe(true);

    const refused = await recordContactLog(scopeOf(a), {
      opportunityId: oppA,
      channel: 'EMAIL',
      leadContactId: personHidden,
      summary: `${RUN} note to hidden person`,
    });
    expect(refused).toEqual({ refused: 'PERSON_NOT_FOUND' });
  });

  test('the single-person export (DSAR) still returns the hidden person’s rows', async () => {
    const out = await exportLeadContactContactLog(scopeOf(a), personHidden);
    expect('rows' in out).toBe(true);
    if ('rows' in out) expect(out.rows.map((r) => r.summary)).toContain(`${RUN} earlier note`);
  });

  test('the purge keeps the hidden row at 179 days and deletes it at 181 days', async () => {
    const row = await admin!.leadContact.findUnique({ where: { id: personHidden }, select: { deletedAt: true } });
    const hiddenAt = row!.deletedAt!.getTime();

    // The purge never takes a `now` in the future (purgeClock clamps it to the real clock, NG-375),
    // so the test moves the system clock itself. The row keeps the deletedAt the real hide action wrote.
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      // Scoped to this file's tenant: the moved clock makes the cutoff about tomorrow, so an
      // unscoped run would also delete hidden rows that other live files keep on purpose.
      vi.setSystemTime(new Date(hiddenAt + 179 * DAY_MS));
      await purgeHiddenLeadContacts({ retentionDays: 180, tenantIds: [a.tenantId] });
      expect(await admin!.leadContact.findUnique({ where: { id: personHidden } })).not.toBeNull();

      vi.setSystemTime(new Date(hiddenAt + 181 * DAY_MS));
      await purgeHiddenLeadContacts({ retentionDays: 180, tenantIds: [a.tenantId] });
      expect(await admin!.leadContact.findUnique({ where: { id: personHidden } })).toBeNull();
    } finally {
      vi.useRealTimers();
    }
    expect(await admin!.leadContact.findUnique({ where: { id: personNeighbour } })).not.toBeNull();
  });
});
