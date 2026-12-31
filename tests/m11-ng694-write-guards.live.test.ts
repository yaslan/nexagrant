import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test, vi } from 'vitest';
import type { PrismaClient } from '@prisma/client';
import { envValue } from './helpers/dotenv';
import { assertRlsSubjectRole, requireRlsTestUrl, skipOrFailInCi } from './helpers/live-db-role';

/**
 * NG-694 review fixes (B1, B2, O1) for the M11 section write actions. Real database over the RLS
 * role (NOBYPASSRLS, asserted); only the session, `revalidatePath` and the routing of `withTenant`
 * to that client are replaced. `.live`: needs Postgres, `pnpm db:setup` and `pnpm db:rls-role`.
 *
 * B1: a section locked by someone else within 60 s refuses a save (`reason: 'locked'`) and writes
 *     nothing; the lock stays with its owner. Free, own or expired locks save as before.
 * B2: `addSectionComment` takes the author name from the session, not from an argument.
 * O1: a missing part/section or a database failure never reports `success: true`.
 */

const SUITE = 'm11-ng694-write-guards.live';
const RLS_URL = envValue('DATABASE_URL_RLS_TEST');
const ADMIN_URL = envValue('DATABASE_URL');
const RUN = `ng694g-${Date.now().toString(36)}`;
const SEC = 'sec1';
const MISSING_PART = 'cmissing0000000000000000';

/**
 * `gate`: a rendezvous for the race tests. It is armed only for the first transactions that
 * touch the part table; each one waits, AFTER its own commit, until `need` of them have finished.
 * Two read-modify-write calls therefore both read before either writes (the race this file
 * exists to catch), while a lock-based write is not stuck behind it: the row lock is released by
 * the commit that comes before the wait.
 */
type Gate = { arrive: () => Promise<void> };
const state = vi.hoisted(() => ({ rls: undefined as unknown, outage: false, gate: undefined as Gate | undefined }));
const session = vi.hoisted(() => ({ tenantId: '', userId: '', name: '', email: '' }));
vi.mock('@/lib/auth', () => ({
  auth: async () => ({
    user: { id: session.userId, name: session.name, email: session.email },
    tenantId: session.tenantId,
    role: 'TENANT_OWNER',
  }),
}));
vi.mock('next/cache', () => ({ revalidatePath: () => undefined }));
vi.mock('@/lib/db', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/db')>();
  return {
    ...actual,
    // During an outage only the part table fails: the module-access check still runs, so the
    // action reaches its own `try` block, which is where a database error must become success: false.
    withTenant: async (tenantId: string, cb: Parameters<typeof actual.withTenant>[1]) => {
      let touchedPart = false;
      const result = await actual.withTenantOn(state.rls as never, tenantId, (tx: Parameters<typeof cb>[0]) => {
        const base = state.outage ? partTableOutage(tx) : tx;
        const watched = new Proxy(base, {
          get(target, prop) {
            if (prop === 'applicationPart') touchedPart = true;
            return Reflect.get(target, prop);
          },
        });
        return cb(watched as typeof tx);
      });
      if (touchedPart && state.gate) await state.gate.arrive();
      return result;
    },
  };
});

function partTableOutage<T extends object>(tx: T): T {
  return new Proxy(tx, {
    get(target, prop, receiver) {
      if (prop === 'applicationPart') throw new Error('simulated database outage');
      return Reflect.get(target, prop, receiver);
    },
  });
}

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

type Snapshot = {
  lockedBy: unknown;
  lockedByName: unknown;
  lockedAt: unknown;
  content: unknown;
  lastModifiedBy: unknown;
  revisions: number;
  comments: Array<{ authorName: string; text: string }>;
};

async function row(label: string): Promise<Snapshot> {
  const r = await admin!.applicationPart.findUnique({ where: { id: partId }, select: { content: true } });
  const c = r!.content as {
    sections: Array<Record<string, unknown>>;
    revisions: unknown[];
    comments: Array<{ authorName: string; text: string }>;
  };
  const s = c.sections.find((x) => x.key === SEC)!;
  const out: Snapshot = {
    lockedBy: s.lockedBy,
    lockedByName: s.lockedByName,
    lockedAt: s.lockedAt,
    content: s.content,
    lastModifiedBy: s.lastModifiedBy ?? null,
    revisions: c.revisions.length,
    comments: c.comments.map((x) => ({ authorName: x.authorName, text: x.text })),
  };
  console.log('NG694G_ROW ' + JSON.stringify({ label, ...out }));
  return out;
}

function signIn(userId: string, name: string, email = `${name || 'anon'}@example.test`) {
  session.tenantId = tenantId;
  session.userId = userId;
  session.name = name;
  session.email = email;
}

/**
 * Two calls in one test, each with its own session. The auth mock reads the session when the action
 * is invoked (the action's first synchronous step), so switching `signIn` between two invocations
 * (without awaiting in between) gives each call its own user.
 */
function gate(need: number): Gate {
  let got = 0;
  let open!: () => void;
  const released = new Promise<void>((resolve) => (open = resolve));
  return {
    arrive: async () => {
      const order = got;
      got += 1;
      if (got >= need) open();
      await released;
      // The later arrival resumes later: its stale write (if any) lands after the first one's, so a
      // lost update shows up in the database instead of depending on the order the driver answers.
      if (order > 0) await new Promise((r) => setTimeout(r, 150 * order));
    },
  };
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
  state.outage = false;
  await seed();
});

describe('B1: a save respects a fresh lock held by someone else (NG-694)', () => {
  test('B holds a fresh lock: A cannot save, B keeps the lock, the row is unchanged', async () => {
    signIn(bId, 'Bora Test');
    expect((await m11.acquireSectionLock(partId, SEC, 'Org')).success).toBe(true);
    const before = await row('B kilitledi');

    signIn(aId, 'Ayla Test');
    const res = await m11.updateSectionContent(partId, SEC, 'A yazmaya çalıştı', 'Org', 'ng694');
    expect(res.success).toBe(false);
    expect(res).toMatchObject({ reason: 'locked', lockedBy: 'Bora Test' });
    const after = await row('A kaydetmeyi denedi (B kilitliyken)');
    expect(after).toEqual(before);
    expect(after.lockedBy).toBe(bId);
    expect(after.content).toBe('orig');
  });

  test('the owner saves on its own fresh lock', async () => {
    signIn(bId, 'Bora Test');
    await m11.acquireSectionLock(partId, SEC, 'Org');
    const res = await m11.updateSectionContent(partId, SEC, 'B yazdı', 'Org', 'ng694');
    expect(res.success).toBe(true);
    const r = await row('B kendi kilidiyle kaydetti');
    expect(r.content).toBe('B yazdı');
    expect(r.lockedBy).toBe(bId);
  });

  test('an expired lock (older than 60 s) does not block a save, and A takes it', async () => {
    const old = new Date(Date.now() - 61_000).toISOString();
    await seed({ lockedBy: bId, lockedByName: 'Bora Test', lockedAt: old });
    signIn(aId, 'Ayla Test');
    const res = await m11.updateSectionContent(partId, SEC, 'süresi dolmuş kilit', 'Org', 'ng694');
    expect(res.success).toBe(true);
    const r = await row('B kilidi 61 sn önce, A kaydetti');
    expect(r.lockedBy).toBe(aId);
    expect(r.content).toBe('süresi dolmuş kilit');
  });

  test('an unlocked section saves as before', async () => {
    signIn(aId, 'Ayla Test');
    const res = await m11.updateSectionContent(partId, SEC, 'kilitsiz', 'Org', 'ng694');
    expect(res.success).toBe(true);
    expect((await row('kilitsiz kaydet')).content).toBe('kilitsiz');
  });
});

describe('B1 (restore): restoring an old revision respects a fresh lock (NG-694, review 3)', () => {
  const REV = 'rev-ng694-old';

  async function seedWithRevision(lockedBy: string | null, lockedByName: string | null) {
    await admin!.applicationPart.update({
      where: { id: partId },
      data: {
        content: {
          sections: [
            {
              key: SEC,
              ...SEED_SECTION,
              content: 'B metni',
              lockedBy,
              lockedByName,
              lockedAt: lockedBy ? new Date().toISOString() : null,
            },
          ],
          revisions: [
            {
              id: REV,
              sectionKey: SEC,
              authorName: 'Ayla Test',
              authorOrg: 'Org',
              timestamp: new Date(Date.now() - 3_600_000).toISOString(),
              wordCount: 2,
              summary: 'ng694 restore',
              content: 'eski metin',
            },
          ],
          comments: [],
          presence: [],
        } as never,
      },
    });
  }

  test('B holds a fresh lock: A cannot restore an old revision over B text', async () => {
    await seedWithRevision(bId, 'Bora Test');
    const before = await row('B kilitli, A eski sürümü geri yüklemeye çalıştı (öncesi)');

    signIn(aId, 'Ayla Test');
    const res = await m11.restoreSectionRevision(partId, SEC, REV);
    expect(res).toMatchObject({ success: false, reason: 'locked', lockedBy: 'Bora Test' });
    const after = await row('A geri yükleme reddedildi (sonrası)');
    expect(after).toEqual(before);
    expect(after.content).toBe('B metni');
    expect(after.lockedBy).toBe(bId);
  });

  test('an unlocked section restores the revision as before', async () => {
    await seedWithRevision(null, null);
    signIn(aId, 'Ayla Test');
    const res = await m11.restoreSectionRevision(partId, SEC, REV);
    expect(res).toEqual({ success: true, content: 'eski metin' });
    expect((await row('kilitsiz geri yükleme')).content).toBe('eski metin');
  });
});

describe('B2: the comment author is the session user (NG-694)', () => {
  test('addSectionComment records the session name; the browser cannot pick it', async () => {
    signIn(aId, 'Ayla Test');
    const res = await m11.addSectionComment(partId, SEC, 'Org', 'yorum metni');
    expect(res.success).toBe(true);
    if (!res.success) return;
    expect(res.comment.authorName).toBe('Ayla Test');
    const r = await row('A yorum yazdı');
    expect(r.comments.map((c) => c.authorName)).toEqual(['Ayla Test']);
  });
});

describe('O1: a missing part or a database failure is never reported as success (NG-694)', () => {
  test('acquire, release, save and comment on a missing part return success: false', async () => {
    signIn(aId, 'Ayla Test');
    expect((await m11.acquireSectionLock(MISSING_PART, SEC, 'Org')).success).toBe(false);
    expect((await m11.releaseSectionLock(MISSING_PART, SEC)).success).toBe(false);
    expect((await m11.updateSectionContent(MISSING_PART, SEC, 'x', 'Org')).success).toBe(false);
    expect((await m11.addSectionComment(MISSING_PART, SEC, 'Org', 'x')).success).toBe(false);
  });

  test('a missing section returns success: false for acquire and save', async () => {
    signIn(aId, 'Ayla Test');
    expect((await m11.acquireSectionLock(partId, 'no-such-section', 'Org')).success).toBe(false);
    expect((await m11.updateSectionContent(partId, 'no-such-section', 'x', 'Org')).success).toBe(false);
  });

  test('a database failure returns success: false for acquire, release, save and comment', async () => {
    signIn(aId, 'Ayla Test');
    state.outage = true;
    try {
      expect((await m11.acquireSectionLock(partId, SEC, 'Org')).success).toBe(false);
      expect((await m11.releaseSectionLock(partId, SEC)).success).toBe(false);
      expect((await m11.updateSectionContent(partId, SEC, 'x', 'Org')).success).toBe(false);
      expect((await m11.addSectionComment(partId, SEC, 'Org', 'x')).success).toBe(false);
    } finally {
      state.outage = false;
    }
    const r = await row('veritabanı hatası sonrası (hiçbir şey yazılmadı)');
    expect(r.lockedBy).toBeNull();
    expect(r.content).toBe('orig');
    expect(r.comments).toEqual([]);
  });
});

describe('O2: an empty session display name never becomes a blank author (NG-694)', () => {
  test('a session with neither name nor email locks and comments under the user id, not ""', async () => {
    signIn(aId, '', '');
    const lock = await m11.acquireSectionLock(partId, SEC, 'Org');
    expect(lock.success).toBe(true);
    const r = await row('O2: adsız oturum kilit aldı');
    expect(r.lockedByName).toBe(aId);
    const cmt = await m11.addSectionComment(partId, SEC, 'Org', 'adsız yorum');
    expect(cmt.success).toBe(true);
    if (!cmt.success) return;
    expect(cmt.comment.authorName).toBe(aId);
  });
});

/**
 * Race tests (NG-694, review R1). Each pair of calls is started back to back, each under its own
 * session, with the gate armed so both reads happen before either write. The old two-transaction
 * read-then-write path loses one of the writes; the locked path must keep both or refuse one.
 */
describe('R1: concurrent writes to one part keep every committed change (NG-694)', () => {
  const SEC2 = 'sec2';

  async function seedTwoSections(extraSection?: Record<string, unknown>) {
    const sections = [
      { key: SEC, ...SEED_SECTION },
      { key: SEC2, ...SEED_SECTION, ...(extraSection ?? {}) },
    ];
    await admin!.applicationPart.update({
      where: { id: partId },
      data: { content: { sections, revisions: [], comments: [], presence: [], budget: [] } as never },
    });
  }

  afterEach(() => {
    state.gate = undefined;
  });

  test('two users lock the same section at the same time: exactly one holds it, the other gets locked', async () => {
    state.gate = gate(2);
    signIn(aId, 'Ayla Test');
    const pa = m11.acquireSectionLock(partId, SEC, 'Org');
    signIn(bId, 'Bora Test');
    const pb = m11.acquireSectionLock(partId, SEC, 'Org');
    const [ra, rb] = await Promise.all([pa, pb]);
    const results = [ra, rb];
    expect(results.filter((r) => r.success)).toHaveLength(1);
    const refused = results.find((r) => !r.success);
    expect(refused).toMatchObject({ success: false, reason: 'locked' });
    const r = await row('aynı bölüm için iki kilit');
    expect(r.lockedBy === aId || r.lockedBy === bId).toBe(true);
  });

  test('two users save different sections at the same time: both texts are in the database', async () => {
    await seedTwoSections();
    state.gate = gate(2);
    signIn(aId, 'Ayla Test');
    const pa = m11.updateSectionContent(partId, SEC, 'A metni', 'Org', 'ng694');
    signIn(bId, 'Bora Test');
    const pb = m11.updateSectionContent(partId, SEC2, 'B metni', 'Org', 'ng694');
    const [ra, rb] = await Promise.all([pa, pb]);
    expect(ra.success).toBe(true);
    expect(rb.success).toBe(true);
    const stored = await admin!.applicationPart.findUnique({ where: { id: partId }, select: { content: true } });
    const sections = (stored!.content as { sections: Array<{ key: string; content: string }> }).sections;
    expect(sections.find((s) => s.key === SEC)?.content).toBe('A metni');
    expect(sections.find((s) => s.key === SEC2)?.content).toBe('B metni');
  });

  test('a save and a presence heartbeat at the same time: the saved text is in the database', async () => {
    await seedTwoSections();
    state.gate = gate(2);
    signIn(aId, 'Ayla Test');
    const pa = m11.updateSectionContent(partId, SEC, 'kaydedilen metin', 'Org', 'ng694');
    signIn(bId, 'Bora Test');
    const pb = m11.updatePresenceHeartbeat(partId, 'Org', SEC2);
    const [ra] = await Promise.all([pa, pb]);
    expect(ra.success).toBe(true);
    const r = await row('kayıt ile heartbeat aynı anda');
    expect(r.content).toBe('kaydedilen metin');
  });

  test('a save and a partner budget line (token) at the same time: text and budget line are both stored', async () => {
    const { hashSecretToken } = await import('@/lib/secret-token');
    const token = `ng694-token-${RUN}`;
    const partA = await admin!.applicationPart.create({
      data: {
        tenantId,
        opportunityId: (await admin!.opportunity.findFirstOrThrow({ where: { tenantId }, select: { id: true } })).id,
        part: 'PART_A',
        magicTokenHash: hashSecretToken(token),
        content: { sections: [{ key: SEC, ...SEED_SECTION }], revisions: [], comments: [], presence: [], budget: [] } as never,
      },
      select: { id: true },
    });
    try {
      state.gate = gate(2);
      signIn(aId, 'Ayla Test');
      // The save is invoked first (its session is read synchronously), then the token call.
      const saveP = m11.updateSectionContent(partA.id, SEC, 'A metni (kısmi)', 'Org', 'ng694');
      const budgetP = m11.addBudgetLineByToken(token, 'Ortak Ortak', 12);
      const [rs, rb] = await Promise.all([saveP, budgetP]);
      expect(rs.success).toBe(true);
      expect(rb.success).toBe(true);
      const stored = await admin!.applicationPart.findUnique({ where: { id: partA.id }, select: { content: true } });
      const c = stored!.content as { sections: Array<{ key: string; content: string }>; budget: Array<{ partnerName: string }> };
      expect(c.sections.find((s) => s.key === SEC)?.content).toBe('A metni (kısmi)');
      expect(c.budget.map((b) => b.partnerName)).toEqual(['Ortak Ortak']);
    } finally {
      await admin!.applicationPart.delete({ where: { id: partA.id } });
    }
  });
});
