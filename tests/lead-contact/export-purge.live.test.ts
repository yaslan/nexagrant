import { afterAll, beforeAll, describe, expect, test, vi } from 'vitest';
import type { PrismaClient } from '@prisma/client';
import { envValue } from '../helpers/dotenv';
import { assertRlsSubjectRole, requireRlsTestUrl, skipOrFailInCi } from '../helpers/live-db-role';

/**
 * NG-496 (avukat Q3 + Q4, 08.12.2026) on a real database, measured as `fabrika_app` (NOBYPASSRLS).
 *
 *  Q3 — single-person export (GET /api/lead-contacts/{id}/contact-log/export):
 *   - a MEMBER is refused (403) and gets no row;
 *   - the administrator gets exactly that one person's rows, not a neighbour's; the export writes
 *     one `lead_contact.contact_log_exported` AuditEvent;
 *   - another tenant's person answers 404;
 *   - two ids in one request (`a,b`) are refused (400); a second id in the query string is ignored.
 *
 *  Q4 — 180-day purge (purgeHiddenLeadContacts):
 *   - hidden 181 days: deleted, with its ContactLog rows (database cascade);
 *   - hidden 179 days and visible: kept;
 *   - the Deal that named the purged person keeps existing with primaryContactId cleared;
 *   - an e-mail opt-out AuditEvent (NG-42 `email.unsubscribed`) is untouched;
 *   - a second run deletes nothing (idempotent).
 *
 * `.live`: needs the docker-compose Postgres, `pnpm db:setup` and `pnpm db:rls-role`.
 */

const SUITE = 'lead-contact-export-purge.live';
const RLS_URL = envValue('DATABASE_URL_RLS_TEST');
const ADMIN_URL = envValue('DATABASE_URL');
const RUN = `ng496-${Date.now().toString(36)}`;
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

const { createDbClient } = await import('@/lib/db');
const { GET } = await import('@/app/api/lead-contacts/[id]/contact-log/export/route');
const { purgeHiddenLeadContacts, LEAD_CONTACT_PURGED } = await import('@/lib/lead-contact/retention');

let admin: PrismaClient | undefined;
const tenants: string[] = [];
const users: string[] = [];

type Fixture = { tenantId: string; ownerId: string; memberId: string; workspaceId: string };
let a: Fixture;
let b: Fixture;
let oppA = '';
let personA = '';
let personNeighbour = '';
let personB = '';
let personOld = '';
let personRecent = '';
let personVisible = '';
let dealOnOld = '';
const OPT_OUT_HASH = `${RUN}-optout-hash`;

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
  await admin!.membership.createMany({
    data: [
      { tenantId: t.id, userId: ownerId, role: 'TENANT_OWNER' },
      { tenantId: t.id, userId: memberId, role: 'MEMBER' },
    ],
  });
  const ws = await admin!.workspace.create({
    data: { tenantId: t.id, name: `${RUN} ${key}`, slug: `${RUN}-${key}` },
    select: { id: true },
  });
  return { tenantId: t.id, ownerId, memberId, workspaceId: ws.id };
}

async function makePerson(tenantId: string, key: string, deletedAt: Date | null = null): Promise<string> {
  const org = await admin!.leadOrganization.create({
    data: { tenantId, name: `${RUN} org ${key}` },
    select: { id: true },
  });
  const p = await admin!.leadContact.create({
    data: { tenantId, organizationId: org.id, fullName: `${RUN} person ${key}`, deletedAt },
    select: { id: true },
  });
  return p.id;
}

async function makeOpportunity(f: Fixture): Promise<string> {
  const opp = await admin!.opportunity.create({
    data: { tenantId: f.tenantId, workspaceId: f.workspaceId, title: `${RUN} opp`, status: 'ACTIVE' },
    select: { id: true },
  });
  return opp.id;
}

async function logFor(tenantId: string, opportunityId: string, leadContactId: string, at: string, summary: string) {
  await admin!.contactLog.create({
    data: {
      tenantId,
      opportunityId,
      channel: 'EMAIL',
      leadContactId,
      summary,
      contactedAt: new Date(at),
    },
  });
}

function signIn(f: Fixture, role: 'TENANT_OWNER' | 'MEMBER') {
  session.tenantId = f.tenantId;
  session.userId = role === 'TENANT_OWNER' ? f.ownerId : f.memberId;
  session.role = role;
}

function exportRequest(id: string, query = '') {
  return GET(new Request(`http://localhost/api/lead-contacts/${id}/contact-log/export${query}`), {
    params: Promise.resolve({ id }),
  });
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
  oppA = await makeOpportunity(a);
  personA = await makePerson(a.tenantId, 'a');
  personNeighbour = await makePerson(a.tenantId, 'neighbour');
  personB = await makePerson(b.tenantId, 'b');

  await logFor(a.tenantId, oppA, personA, '2027-01-10T10:00:00.000Z', `${RUN} first note`);
  await logFor(a.tenantId, oppA, personA, '2027-02-01T10:00:00.000Z', `${RUN} second note`);
  await logFor(a.tenantId, oppA, personNeighbour, '2027-01-11T10:00:00.000Z', `${RUN} neighbour note`);
});

afterAll(async () => {
  if (!admin) return;
  await admin.auditEvent.deleteMany({ where: { target: OPT_OUT_HASH } });
  for (const id of tenants) await admin.tenant.delete({ where: { id } }).catch(() => undefined);
  if (users.length) await admin.user.deleteMany({ where: { id: { in: users } } });
  await admin.$disconnect();
  await state.rls?.$disconnect();
});

describe('Q3: single-person export', () => {
  test('a MEMBER is refused and receives no row', async () => {
    signIn(a, 'MEMBER');
    const res = await exportRequest(personA);
    expect(res.status).toBe(403);
    const body = await res.text();
    expect(body).not.toContain(RUN);
  });

  test('the administrator gets only that person’s rows, and an audit row is written', async () => {
    signIn(a, 'TENANT_OWNER');
    const res = await exportRequest(personA);
    expect(res.status).toBe(200);
    const body = (await res.json()) as { rows: { summary: string }[] };
    expect(body.rows.map((r) => r.summary)).toEqual([`${RUN} first note`, `${RUN} second note`]);
    expect(JSON.stringify(body)).not.toContain(`${RUN} neighbour note`);

    const audit = await admin!.auditEvent.findMany({
      where: { tenantId: a.tenantId, type: 'lead_contact.contact_log_exported', target: personA },
    });
    expect(audit).toHaveLength(1);
    expect(audit[0]!.actorId).toBe(a.ownerId);
    expect(audit[0]!.data).toEqual({ count: 2 });
  });

  test('another tenant’s person answers 404 and leaks nothing', async () => {
    signIn(a, 'TENANT_OWNER');
    const res = await exportRequest(personB);
    expect(res.status).toBe(404);
    expect(await res.text()).not.toContain(RUN);
  });

  test('two ids in one request are refused', async () => {
    signIn(a, 'TENANT_OWNER');
    const res = await exportRequest(`${personA},${personNeighbour}`);
    expect(res.status).toBe(400);
  });

  test('a second id in the query string does not widen the answer', async () => {
    signIn(a, 'TENANT_OWNER');
    const res = await exportRequest(personA, `?leadContactId=${personNeighbour}&all=1`);
    expect(res.status).toBe(200);
    const body = (await res.json()) as { rows: unknown[] };
    expect(body.rows).toHaveLength(2);
  });
});

describe('Q4: 180-day purge of hidden people', () => {
  test('hidden 181 days goes with its rows; hidden 179 days and visible stay; opt-out and deal behave', async () => {
    const now = Date.now();
    personOld = await makePerson(a.tenantId, 'old', new Date(now - 181 * DAY_MS));
    personRecent = await makePerson(a.tenantId, 'recent', new Date(now - 179 * DAY_MS));
    personVisible = await makePerson(a.tenantId, 'visible', null);
    await logFor(a.tenantId, oppA, personOld, '2026-06-01T10:00:00.000Z', `${RUN} old note`);
    await logFor(a.tenantId, oppA, personRecent, '2026-06-01T10:00:00.000Z', `${RUN} recent note`);
    const deal = await admin!.deal.create({
      data: { tenantId: a.tenantId, organizationId: (await admin!.leadOrganization.findFirstOrThrow({
        where: { tenantId: a.tenantId }, select: { id: true },
      })).id, title: `${RUN} deal`, primaryContactId: personOld },
      select: { id: true },
    });
    dealOnOld = deal.id;
    await admin!.auditEvent.create({
      data: { tenantId: null, type: 'email.unsubscribed', target: OPT_OUT_HASH, data: { source: 'invitation' } },
    });

    // Scoped to this file's tenant: the purge otherwise runs over every tenant in the shared test DB,
    // and hide-lead-contact.live runs it with a moved clock that would take these rows too.
    const result = await purgeHiddenLeadContacts({ retentionDays: 180, tenantIds: [a.tenantId] });
    expect(result.deletedCount).toBe(1);

    expect(await admin!.leadContact.findUnique({ where: { id: personOld }, select: { id: true } })).toBeNull();
    expect(await admin!.contactLog.count({ where: { tenantId: a.tenantId, leadContactId: personOld } })).toBe(0);
    expect(await admin!.leadContact.findUnique({ where: { id: personRecent }, select: { id: true } })).not.toBeNull();
    expect(await admin!.contactLog.count({ where: { tenantId: a.tenantId, leadContactId: personRecent } })).toBe(1);
    expect(await admin!.leadContact.findUnique({ where: { id: personVisible }, select: { id: true } })).not.toBeNull();

    const kept = await admin!.deal.findUnique({ where: { id: dealOnOld }, select: { primaryContactId: true } });
    expect(kept).not.toBeNull();
    expect(kept!.primaryContactId).toBeNull();

    expect(await admin!.auditEvent.count({ where: { type: 'email.unsubscribed', target: OPT_OUT_HASH } })).toBe(1);
    const audit = await admin!.auditEvent.findMany({ where: { tenantId: a.tenantId, type: LEAD_CONTACT_PURGED } });
    expect(audit.length).toBeGreaterThanOrEqual(1);
  });

  test('a second run deletes nothing for this tenant (idempotent)', async () => {
    const before = await admin!.auditEvent.count({ where: { tenantId: a.tenantId, type: LEAD_CONTACT_PURGED } });
    await purgeHiddenLeadContacts({ retentionDays: 180, tenantIds: [a.tenantId] });
    const after = await admin!.auditEvent.count({ where: { tenantId: a.tenantId, type: LEAD_CONTACT_PURGED } });
    expect(after).toBe(before);
    expect(await admin!.leadContact.findUnique({ where: { id: personOld }, select: { id: true } })).toBeNull();
    expect(await admin!.leadContact.findUnique({ where: { id: personRecent }, select: { id: true } })).not.toBeNull();
  });
});
