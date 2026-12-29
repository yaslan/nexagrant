import { afterAll, beforeAll, describe, expect, test, vi } from 'vitest';
import type { PrismaClient } from '@prisma/client';
import { envValue } from './helpers/dotenv';
import { assertRlsSubjectRole, requireRlsTestUrl, skipOrFailInCi } from './helpers/live-db-role';
import { presentIds } from './helpers/teardown-guard';

/**
 * NG-455 — a pipeline note survives a page load, on a real database, over `fabrika_app`
 * (NOBYPASSRLS, asserted). Nothing is mocked but the session and the routing of `withTenant` to
 * that client.
 *
 * Before NG-455 `addOpportunityNote` wrote to a process-local buffer that never held a
 * database-loaded card, ignored the `false` it got back and answered `success: true`; the board
 * page never loaded notes; `createOpportunity` put the first note in a column the board does not
 * read. Each test below failed against that code.
 *
 *  - a posted note is a row, under the session user, and the board loader reads it back;
 *  - the first note typed into the "new opportunity" form is a row too;
 *  - another tenant can neither read the note, post on the opportunity, nor write a row in the
 *    first tenant's name (RLS), nor attach a row to its opportunity (composite foreign key);
 *  - a note on an opportunity that is not there is refused, not reported as saved.
 *
 * `.live`: needs the docker-compose Postgres, `pnpm db:setup` and `pnpm db:rls-role`.
 */

const SUITE = 'opportunity-note.live';
const RLS_URL = envValue('DATABASE_URL_RLS_TEST');
const ADMIN_URL = envValue('DATABASE_URL');
const RUN = `ng455-${Date.now().toString(36)}`;

const state = vi.hoisted(() => ({ rls: undefined as PrismaClient | undefined }));
const session = vi.hoisted(() => ({ tenantId: '', userId: '', role: 'TENANT_OWNER' }));
vi.mock('@/lib/auth', () => ({
  auth: async () => ({ user: { id: session.userId }, tenantId: session.tenantId, role: session.role }),
}));
vi.mock('next/cache', () => ({ revalidatePath: () => undefined }));
// G0 scoring runs after a create and reads many tables; it is not what this suite measures.
vi.mock('@/lib/scoring/g0-compute', () => ({ rescoreOpportunityG0: async () => null }));

vi.mock('@/lib/db', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/db')>();
  return {
    ...actual,
    withTenant: (tenantId: string, cb: Parameters<typeof actual.withTenant>[1]) =>
      actual.withTenantOn(state.rls!, tenantId, cb),
  };
});

const { createDbClient, withTenantOn } = await import('@/lib/db');
const actions = await import('@/app/[locale]/(app)/[workspace]/pipeline/actions');
const { findBoardOpportunities } = await import('@/lib/k5-pipeline/opportunity-notes');

type Fixture = { tenantId: string; userId: string; workspaceId: string; workspaceSlug: string; opportunityId: string };

let admin: PrismaClient | undefined;
let ready = false;
let skipReason = '';
const tenants: string[] = [];
const users: string[] = [];
let a: Fixture;
let b: Fixture;

async function makeFixture(key: string): Promise<Fixture> {
  const tenant = await admin!.tenant.create({
    data: { name: `${RUN} ${key}`, slug: `${RUN}-${key}`, country: 'TR', kind: 'ORGANIZATION' },
    select: { id: true },
  });
  tenants.push(tenant.id);
  // NG-658: the pipeline writes need the M5 module on (assertModuleAccess('M5')).
  await admin!.moduleState.create({ data: { tenantId: tenant.id, moduleId: 'M5', status: 'ON', changedBy: 'ng658 test' } });
  const user = await admin!.user.create({ data: { email: `${RUN}-${key}@example.com`, name: `Yazar ${key}` } });
  users.push(user.id);
  await admin!.membership.create({ data: { tenantId: tenant.id, userId: user.id, role: 'TENANT_OWNER' } });
  const workspaceSlug = `${RUN}-${key}`;
  const workspace = await admin!.workspace.create({
    data: { tenantId: tenant.id, name: `${RUN} ${key}`, slug: workspaceSlug },
    select: { id: true },
  });
  const opportunity = await admin!.opportunity.create({
    data: { tenantId: tenant.id, workspaceId: workspace.id, title: `${RUN} ${key}` },
    select: { id: true },
  });
  return { tenantId: tenant.id, userId: user.id, workspaceId: workspace.id, workspaceSlug, opportunityId: opportunity.id };
}

function signIn(f: Fixture) {
  session.tenantId = f.tenantId;
  session.userId = f.userId;
  session.role = 'TENANT_OWNER';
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
    await state.rls.$connect();
  } catch (e) {
    skipReason = `database unavailable: ${e instanceof Error ? e.message : String(e)}`;
    skipOrFailInCi(SUITE, skipReason);
    return;
  }
  await assertRlsSubjectRole(state.rls, SUITE);
  a = await makeFixture('a');
  b = await makeFixture('b');
  ready = true;
});

afterAll(async () => {
  if (admin) {
    // Notes and opportunities go with the workspace / tenant (cascade).
    await admin.auditEvent.deleteMany({ where: { tenantId: { in: presentIds(tenants) } } });
    await admin.workspace.deleteMany({ where: { tenantId: { in: presentIds(tenants) } } });
    await admin.tenant.deleteMany({ where: { id: { in: presentIds(tenants) } } });
    await admin.user.deleteMany({ where: { id: { in: presentIds(users) } } });
    await admin.$disconnect();
  }
  await state.rls?.$disconnect();
});

describe('addOpportunityNote', () => {
  test('a posted note is a row under the session user, and the board reads it back', async (ctx) => {
    if (!ready) return ctx.skip(skipReason);
    signIn(a);

    const res = await actions.addOpportunityNote({ opportunityId: a.opportunityId, text: '  Kalıcı not  ' });
    expect(res.success).toBe(true);

    const rows = await admin!.opportunityNote.findMany({ where: { opportunityId: a.opportunityId } });
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ tenantId: a.tenantId, authorUserId: a.userId, text: 'Kalıcı not' });
    if (res.success) expect(res.note.id).toBe(rows[0]?.id);

    // What the board page renders after a reload.
    const board = await withTenantOn(state.rls!, a.tenantId, (tx) => findBoardOpportunities(tx, a.tenantId));
    const card = board.find((o) => o.id === a.opportunityId);
    expect(card?.notesList).toHaveLength(1);
    expect(card?.notesList?.[0]).toMatchObject({ text: 'Kalıcı not', authorId: a.userId, authorName: 'Yazar a' });
  });

  test('notes come back oldest first, so the count and the order survive a reload', async (ctx) => {
    if (!ready) return ctx.skip(skipReason);
    signIn(a);
    expect((await actions.addOpportunityNote({ opportunityId: a.opportunityId, text: 'İkinci not' })).success).toBe(true);

    const board = await withTenantOn(state.rls!, a.tenantId, (tx) => findBoardOpportunities(tx, a.tenantId));
    const texts = board.find((o) => o.id === a.opportunityId)?.notesList?.map((n) => n.text);
    expect(texts).toEqual(['Kalıcı not', 'İkinci not']);
  });

  test('a note on an opportunity that is not there is refused, not reported as saved', async (ctx) => {
    if (!ready) return ctx.skip(skipReason);
    signIn(a);
    const res = await actions.addOpportunityNote({ opportunityId: `${RUN}-missing`, text: 'boşluğa' });
    expect(res).toEqual({ success: false, error: 'OPPORTUNITY_NOT_FOUND' });

    const gone = await admin!.opportunity.create({
      data: { tenantId: a.tenantId, workspaceId: a.workspaceId, title: `${RUN} gone`, deletedAt: new Date() },
      select: { id: true },
    });
    expect(await actions.addOpportunityNote({ opportunityId: gone.id, text: 'silinmişe' })).toEqual({
      success: false,
      error: 'OPPORTUNITY_NOT_FOUND',
    });
    expect(await admin!.opportunityNote.count({ where: { opportunityId: gone.id } })).toBe(0);
  });

  // NG-467 O-3 / B-1: the board window is the newest 50, oldest first, and the count is the real total.
  // 50 is the edge (nothing falls out), 51 drops one, 52 drops two.
  async function expectBoardWindow(total: number): Promise<void> {
    const shown = Math.min(total, 50);
    const busy = await admin!.opportunity.create({
      data: { tenantId: a.tenantId, workspaceId: a.workspaceId, title: `${RUN} busy-${total}` },
      select: { id: true },
    });
    const base = Date.now() + 60_000;
    await admin!.opportunityNote.createMany({
      data: Array.from({ length: total }, (_, i) => ({
        tenantId: a.tenantId,
        opportunityId: busy.id,
        authorUserId: a.userId,
        text: `bulk-${i}`,
        createdAt: new Date(base + i),
      })),
    });

    const board = await withTenantOn(state.rls!, a.tenantId, (tx) => findBoardOpportunities(tx, a.tenantId));
    const card = board.find((o) => o.id === busy.id);
    const texts = card?.notesList?.map((n) => n.text);
    expect(texts).toHaveLength(shown);
    // The oldest (total - shown) notes fall out of the window; the rest stay in posting order.
    expect(texts).toEqual(Array.from({ length: shown }, (_, i) => `bulk-${total - shown + i}`));
    // The count is every note on the card, not the length of the window.
    expect(card?.noteCount).toBe(total);
    // The notes are not deleted: the cap is a read limit, not a retention rule.
    expect(await admin!.opportunityNote.count({ where: { opportunityId: busy.id } })).toBe(total);
  }

  test('the board loads 50 of 50 notes, none dropped, and counts 50 (NG-467 edge)', async (ctx) => {
    if (!ready) return ctx.skip(skipReason);
    await expectBoardWindow(50);
  });

  test('the board loads the newest 50 of 51 notes and counts 51 (NG-467 O-3, B-1)', async (ctx) => {
    if (!ready) return ctx.skip(skipReason);
    await expectBoardWindow(51);
  });

  test('the board loads the newest 50 of 52 notes and counts 52 (NG-467 O-3, B-1)', async (ctx) => {
    if (!ready) return ctx.skip(skipReason);
    await expectBoardWindow(52);
  });

  test('another tenant can neither read, post on, nor write a row into the first tenant', async (ctx) => {
    if (!ready) return ctx.skip(skipReason);
    signIn(b);
    const before = await admin!.opportunityNote.count({ where: { opportunityId: a.opportunityId } });

    expect(await actions.addOpportunityNote({ opportunityId: a.opportunityId, text: 'başkasının' })).toEqual({
      success: false,
      error: 'OPPORTUNITY_NOT_FOUND',
    });
    expect(await admin!.opportunityNote.count({ where: { opportunityId: a.opportunityId } })).toBe(before);

    // RLS on read: tenant B sees none of A's notes, even naming A.
    expect(
      await withTenantOn(state.rls!, b.tenantId, (tx) => tx.opportunityNote.count({ where: { tenantId: a.tenantId } })),
    ).toBe(0);
    const boardB = await withTenantOn(state.rls!, b.tenantId, (tx) => findBoardOpportunities(tx, b.tenantId));
    expect(boardB.some((o) => o.id === a.opportunityId)).toBe(false);

    // RLS on write: a row in A's name.
    await expect(
      withTenantOn(state.rls!, b.tenantId, (tx) =>
        tx.opportunityNote.create({ data: { tenantId: a.tenantId, opportunityId: a.opportunityId, text: 'sızma' } }),
      ),
    ).rejects.toThrow();
    // Composite foreign key: B's own tenantId on A's opportunity.
    await expect(
      withTenantOn(state.rls!, b.tenantId, (tx) =>
        tx.opportunityNote.create({ data: { tenantId: b.tenantId, opportunityId: a.opportunityId, text: 'sızma' } }),
      ),
    ).rejects.toThrow();
    expect(await admin!.opportunityNote.count({ where: { opportunityId: a.opportunityId } })).toBe(before);
  });
});

describe('createOpportunity', () => {
  test('the first note typed into the form is a note row, under the session user', async (ctx) => {
    if (!ready) return ctx.skip(skipReason);
    signIn(a);
    const res = await actions.createOpportunity({
      workspaceSlug: a.workspaceSlug,
      title: `${RUN} formdan`,
      notes: 'Formdaki ilk not',
    });
    expect(res.success).toBe(true);
    const id = res.success && 'opportunity' in res ? res.opportunity.id : '';
    expect(id).not.toBe('');

    const rows = await admin!.opportunityNote.findMany({ where: { opportunityId: id } });
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ tenantId: a.tenantId, authorUserId: a.userId, text: 'Formdaki ilk not' });

    const board = await withTenantOn(state.rls!, a.tenantId, (tx) => findBoardOpportunities(tx, a.tenantId));
    expect(board.find((o) => o.id === id)?.notesList?.map((n) => n.text)).toEqual(['Formdaki ilk not']);
  });

  test('no note typed, no note row', async (ctx) => {
    if (!ready) return ctx.skip(skipReason);
    signIn(a);
    const res = await actions.createOpportunity({ workspaceSlug: a.workspaceSlug, title: `${RUN} notsuz` });
    const id = res.success && 'opportunity' in res ? res.opportunity.id : '';
    expect(id).not.toBe('');
    expect(await admin!.opportunityNote.count({ where: { opportunityId: id } })).toBe(0);
  });
});
