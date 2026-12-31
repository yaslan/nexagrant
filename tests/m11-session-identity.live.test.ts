import { afterAll, beforeAll, beforeEach, describe, expect, test, vi } from 'vitest';
import type { PrismaClient } from '@prisma/client';
import { envValue } from './helpers/dotenv';
import { assertRlsSubjectRole, requireRlsTestUrl, skipOrFailInCi } from './helpers/live-db-role';

/**
 * NG-694 / NG-686 — the M11 section lock, save and presence identify the editor from the server
 * session, never from the browser. Real database over the RLS role (NOBYPASSRLS, asserted); only
 * the session, `revalidatePath` and the routing of `withTenant` to that client are replaced.
 *
 * Before the fix, the browser's `userId` argument became the lock owner, the saved author and the
 * presence row, so a session of user A could act under user B's id (see the NG-694 report for the
 * pre-fix rows). After it, the owner is the session user; a session with no user id writes nothing
 * (NG-686: no empty `lockedBy`). A stored empty `lockedBy` counts as unlocked.
 *
 * `.live`: needs the docker-compose Postgres, `pnpm db:setup` and `pnpm db:rls-role`.
 */

const SUITE = 'm11-session-identity.live';
const RLS_URL = envValue('DATABASE_URL_RLS_TEST');
const ADMIN_URL = envValue('DATABASE_URL');
const RUN = `ng694-${Date.now().toString(36)}`;
const SEC = 'sec1';

const state = vi.hoisted(() => ({ rls: undefined as unknown }));
const session = vi.hoisted(() => ({ tenantId: '', userId: '', name: '' }));
vi.mock('@/lib/auth', () => ({
  auth: async () => ({
    user: { id: session.userId, name: session.name, email: `${session.name || 'anon'}@example.test` },
    tenantId: session.tenantId,
    role: 'TENANT_OWNER',
  }),
}));
vi.mock('next/cache', () => ({ revalidatePath: () => undefined }));
vi.mock('@/lib/db', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/db')>();
  return {
    ...actual,
    withTenant: (tenantId: string, cb: Parameters<typeof actual.withTenant>[1]) =>
      actual.withTenantOn(state.rls as never, tenantId, cb),
  };
});

const { createDbClient } = await import('@/lib/db');
const m11 = await import('@/modules/m11/server/actions');

let admin: PrismaClient | undefined;
let ready = false;
let skipReason = '';
let tenantId = '';
let partId = '';
let aId = '';
let bId = '';
const tenants: string[] = [];
const users: string[] = [];

const SEED_SECTION = {
  partGroup: '1_EXCELLENCE',
  title: 'Sec 1',
  targetPages: 1,
  maxWords: 500,
  content: 'orig',
  lockedBy: null,
  lockedByName: null,
  lockedByOrg: null,
  lockedAt: null,
};

async function seed(extra: Record<string, unknown> = {}) {
  const content = {
    sections: [{ key: SEC, ...SEED_SECTION, ...extra }],
    revisions: [],
    comments: [],
    presence: [],
  };
  await admin!.applicationPart.update({ where: { id: partId }, data: { content: content as never } });
}

async function row(label: string) {
  const r = await admin!.applicationPart.findUnique({ where: { id: partId }, select: { content: true } });
  const c = r!.content as { sections: Array<Record<string, unknown>>; presence: Array<{ userId: string; name: string }> };
  const s = c.sections.find((x) => x.key === SEC)!;
  const out = {
    label,
    lockedBy: s.lockedBy,
    lockedByName: s.lockedByName,
    lastModifiedBy: s.lastModifiedBy ?? null,
    content: s.content,
    presence: c.presence.map((p) => ({ userId: p.userId, name: p.name })),
  };
  console.log('NG694_ROW ' + JSON.stringify(out));
  return out;
}

function signIn(userId: string, name: string) {
  session.tenantId = tenantId;
  session.userId = userId;
  session.name = name;
}

beforeAll(async () => {
  const rlsUrl = requireRlsTestUrl(RLS_URL, SUITE);
  if (!ADMIN_URL) skipOrFailInCi(SUITE, 'DATABASE_URL is not set');
  if (!rlsUrl || !ADMIN_URL) {
    skipReason = 'DATABASE_URL_RLS_TEST / DATABASE_URL not set. Run `pnpm db:rls-role`.';
    return;
  }
  state.rls = createDbClient(rlsUrl);
  admin = createDbClient(ADMIN_URL);
  try {
    await (state.rls as PrismaClient).$connect();
  } catch (e) {
    skipReason = `database unavailable: ${e instanceof Error ? e.message : String(e)}`;
    skipOrFailInCi(SUITE, skipReason);
    return;
  }
  await assertRlsSubjectRole(state.rls as PrismaClient, SUITE);

  const t = await admin.tenant.create({
    data: { name: RUN, slug: RUN, country: 'TR', kind: 'ORGANIZATION' },
    select: { id: true },
  });
  tenantId = t.id;
  tenants.push(tenantId);
  await admin.subscription.create({ data: { tenantId, planId: 'ultra', status: 'ACTIVE' } });
  await admin.moduleState.createMany({
    data: ['M2', 'M10', 'M11'].map((moduleId) => ({ tenantId, moduleId, status: 'ON' as const, changedBy: SUITE })),
  });
  const ua = await admin.user.create({ data: { email: `${RUN}-a@example.com`, name: 'Ayla Test' } });
  const ub = await admin.user.create({ data: { email: `${RUN}-b@example.com`, name: 'Bora Test' } });
  aId = ua.id;
  bId = ub.id;
  users.push(aId, bId);
  await admin.membership.createMany({
    data: [aId, bId].map((userId) => ({ tenantId, userId, role: 'TENANT_OWNER' })),
  });
  const ws = await admin.workspace.create({ data: { tenantId, name: RUN, slug: RUN }, select: { id: true } });
  const opp = await admin.opportunity.create({
    data: { tenantId, workspaceId: ws.id, title: RUN, ownerId: aId },
    select: { id: true },
  });
  const part = await admin.applicationPart.create({
    data: { tenantId, opportunityId: opp.id, part: 'PART_B', content: { sections: [] } as never },
    select: { id: true },
  });
  partId = part.id;
  ready = true;
});

afterAll(async () => {
  if (admin) {
    const where = { tenantId: { in: tenants } };
    await admin.applicationPart.deleteMany({ where });
    await admin.opportunity.deleteMany({ where });
    await admin.workspace.deleteMany({ where });
    await admin.membership.deleteMany({ where });
    await admin.moduleState.deleteMany({ where });
    await admin.subscription.deleteMany({ where });
    await admin.tenant.deleteMany({ where: { id: { in: tenants } } });
    await admin.user.deleteMany({ where: { id: { in: users } } });
    await admin.$disconnect();
  }
  await (state.rls as PrismaClient | undefined)?.$disconnect();
});

beforeEach(async (ctx) => {
  if (!ready) ctx.skip(skipReason || 'live database not available');
  await seed();
});

describe('section lock, save and presence take the identity from the session (NG-694)', () => {
  test('a lock taken by session A is owned by A, whatever the browser sends', async () => {
    signIn(aId, 'Ayla Test');
    // The browser's only argument is the org label; B's id sent there must not become the owner.
    const res = await m11.acquireSectionLock(partId, SEC, bId);
    expect(res.success).toBe(true);
    const r = await row('acquire: oturum A, istemci B kimliğini etikete koydu');
    expect(r.lockedBy).toBe(aId);
    expect(r.lockedBy).not.toBe(bId);
  });

  test('a non-owner cannot release a lock held by another user', async () => {
    signIn(bId, 'Bora Test');
    await m11.acquireSectionLock(partId, SEC, '');
    await row('release önce: B kilidi aldı');

    signIn(aId, 'Ayla Test');
    await m11.releaseSectionLock(partId, SEC);
    const r = await row('release sonra: oturum A, B kilidini bırakmayı denedi');
    expect(r.lockedBy).toBe(bId);
  });

  test('a save is attributed to the session user, by name as well as id', async () => {
    signIn(aId, 'Ayla Test');
    const res = await m11.updateSectionContent(partId, SEC, 'Ayla tarafından yazıldı', '', 'ng694');
    expect(res.success).toBe(true);
    const r = await row('kaydet: oturum A');
    expect(r.lastModifiedBy).toBe('Ayla Test');
    expect(r.lockedBy).toBe(aId);
    expect(r.content).toBe('Ayla tarafından yazıldı');
  });

  test('a presence beat is recorded under the session user', async () => {
    signIn(aId, 'Ayla Test');
    await m11.updatePresenceHeartbeat(partId, '', SEC);
    const r = await row('presence: oturum A');
    expect(r.presence.map((p) => p.userId)).toEqual([aId]);
    expect(r.presence[0]?.name).toBe('Ayla Test');
  });

  test('NG-686: the lock owner is the session user, never an empty id from the editor', async () => {
    // The original bug: the session was up, but the editor had no identity yet and sent ''.
    // Before the fix the empty string became the owner (`lockedBy = ''`, success: true).
    signIn(aId, 'Ayla Test');
    const res = await m11.acquireSectionLock(partId, SEC, '');
    expect(res.success).toBe(true);
    const r = await row('NG-686: oturum A var, istemci boş gönderdi');
    expect(r.lockedBy).toBe(aId);
    expect(r.lockedBy).not.toBe('');
  });

  test('a session with no user id is refused and writes nothing', async () => {
    const before = await row('oturumsuz kimlik önce');
    signIn('', '');
    await expect(m11.acquireSectionLock(partId, SEC, '')).rejects.toThrow();
    const after = await row('oturumsuz kimlik sonra');
    expect(JSON.stringify(after)).toBe(JSON.stringify({ ...before, label: after.label }));
  });

  test('NG-686: a stored empty lockedBy counts as unlocked for the next real user', async () => {
    await seed({ lockedBy: '', lockedByName: '', lockedAt: new Date().toISOString() });
    await row('boş lockedBy kalmış');
    signIn(aId, 'Ayla Test');
    const res = await m11.acquireSectionLock(partId, SEC, '');
    expect(res.success).toBe(true);
    const r = await row('boş lockedBy üzerine oturum A aldı');
    expect(r.lockedBy).toBe(aId);
  });
});
