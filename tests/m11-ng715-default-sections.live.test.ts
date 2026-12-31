import { afterAll, beforeAll, beforeEach, describe, expect, test, vi } from 'vitest';
import type { PrismaClient } from '@prisma/client';
import { envValue } from './helpers/dotenv';
import { assertRlsSubjectRole, requireRlsTestUrl, skipOrFailInCi } from './helpers/live-db-role';

/**
 * NG-715: the Part B default sections are one process-wide object. A save by tenant A on a part
 * whose stored content has no `sections` (or an empty list) used to write A's text, lock and
 * author into that shared object, and tenant B's read, new part or export then showed them.
 *
 * Real database over the RLS role (NOBYPASSRLS, asserted); only the session, `revalidatePath`
 * and the routing of `withTenant` to that client are replaced. `.live`: needs Postgres,
 * `pnpm db:setup` and `pnpm db:rls-role`.
 *
 * Two stored shapes are covered: `absent` (the `sections` key is missing) and `empty` (`[]`).
 */

const SUITE = 'm11-ng715-default-sections.live';
const RLS_URL = envValue('DATABASE_URL_RLS_TEST');
const ADMIN_URL = envValue('DATABASE_URL');
const RUN = `ng715-${Date.now().toString(36)}`;
const SEC = '1.1_objectives';
const MARK = 'NG715-TENANT-A-SECRET-TEXT';
const A_NAME = 'Ayla Kiracı';
const B_NAME = 'Bora Kiracı';

const state = vi.hoisted(() => ({ rls: undefined as unknown }));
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
    withTenant: (tenantId: string, cb: Parameters<typeof actual.withTenant>[1]) =>
      actual.withTenantOn(state.rls as never, tenantId, cb),
  };
});

const { createDbClient } = await import('@/lib/db');
const m11 = await import('@/modules/m11/server/actions');
const exportRoute = await import('@/app/api/documents/export/route');

type Variant = 'absent' | 'empty';
const VARIANTS: Record<Variant, Record<string, unknown>> = {
  absent: { revisions: [], comments: [], presence: [] },
  empty: { sections: [], revisions: [], comments: [], presence: [] },
};

type Tenant = { id: string; userId: string; name: string; oppId: string; parts: Record<Variant, string> };

let admin: PrismaClient | undefined;
let ready = false;
let skipReason = '';
let A: Tenant;
let B: Tenant;
const tenantIds: string[] = [];
const userIds: string[] = [];

function signIn(t: Tenant, name: string) {
  session.tenantId = t.id;
  session.userId = t.userId;
  session.name = name;
  session.email = `${RUN}-${name.length}@example.test`;
}

async function makeTenant(label: string, userName: string): Promise<Tenant> {
  const t = await admin!.tenant.create({
    data: { name: `${RUN}-${label}`, slug: `${RUN}-${label}`.toLowerCase(), country: 'TR', kind: 'ORGANIZATION' },
    select: { id: true },
  });
  tenantIds.push(t.id);
  await admin!.subscription.create({ data: { tenantId: t.id, planId: 'ultra', status: 'ACTIVE' } });
  await admin!.moduleState.createMany({
    data: ['M2', 'M10', 'M11'].map((moduleId) => ({ tenantId: t.id, moduleId, status: 'ON' as const, changedBy: SUITE })),
  });
  const u = await admin!.user.create({ data: { email: `${RUN}-${label}@example.com`, name: userName } });
  userIds.push(u.id);
  await admin!.membership.create({ data: { tenantId: t.id, userId: u.id, role: 'TENANT_OWNER' } });
  const ws = await admin!.workspace.create({ data: { tenantId: t.id, name: RUN, slug: `${RUN}-${label}`.toLowerCase() }, select: { id: true } });
  const opp = await admin!.opportunity.create({
    data: { tenantId: t.id, workspaceId: ws.id, title: `${RUN}-${label}`, ownerId: u.id },
    select: { id: true },
  });
  const parts = {} as Record<Variant, string>;
  for (const v of Object.keys(VARIANTS) as Variant[]) {
    const p = await admin!.applicationPart.create({
      data: { tenantId: t.id, opportunityId: opp.id, part: 'PART_B', content: VARIANTS[v] as never },
      select: { id: true },
    });
    parts[v] = p.id;
  }
  return { id: t.id, userId: u.id, name: userName, oppId: opp.id, parts };
}

/** Stored Part B sections of a part, read straight from the database (not through the action). */
async function storedSections(partId: string): Promise<Array<Record<string, unknown>> | undefined> {
  const r = await admin!.applicationPart.findUnique({ where: { id: partId }, select: { content: true } });
  return (r!.content as { sections?: Array<Record<string, unknown>> }).sections;
}

function sectionOf(sections: Array<Record<string, unknown>> | undefined) {
  return sections?.find((s) => s.key === SEC);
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
  A = await makeTenant('a', A_NAME);
  B = await makeTenant('b', B_NAME);
  ready = true;
});

afterAll(async () => {
  if (admin) {
    const where = { tenantId: { in: tenantIds } };
    await admin.applicationPart.deleteMany({ where });
    await admin.opportunity.deleteMany({ where });
    await admin.workspace.deleteMany({ where });
    await admin.membership.deleteMany({ where });
    await admin.moduleState.deleteMany({ where });
    await admin.subscription.deleteMany({ where });
    await admin.tenant.deleteMany({ where: { id: { in: tenantIds } } });
    await admin.user.deleteMany({ where: { id: { in: userIds } } });
    await admin.$disconnect();
  }
  await (state.rls as PrismaClient | undefined)?.$disconnect();
});

beforeEach(async (ctx) => {
  if (!ready) ctx.skip(skipReason || 'live database not available');
  // Every test starts from the stored shape under test, with no sections on either tenant.
  for (const t of [A, B]) {
    for (const v of Object.keys(VARIANTS) as Variant[]) {
      await admin!.applicationPart.update({ where: { id: t.parts[v] }, data: { content: VARIANTS[v] as never } });
    }
  }
});

describe.each(Object.keys(VARIANTS) as Variant[])('stored shape: %s', (variant) => {
  /**
   * A saves its own section on a part with no stored sections, without taking the lock first. The
   * server accepts a save on a free section, and on this path the section object being written is
   * the process-wide default: text, author, id and lock all land on it. (A lock taken first would
   * store a copy of the sections, and the save would then write that copy instead.)
   */
  async function tenantADirtiesSection() {
    signIn(A, A_NAME);
    const saved = await m11.updateSectionContent(A.parts[variant], SEC, MARK, 'OrgA', 'ng715');
    expect(saved.success).toBe(true);
  }

  test('B reads its own default Part B and sees no text, lock or author from A', async () => {
    await tenantADirtiesSection();

    signIn(B, B_NAME);
    const read = await m11.getPartBData(B.parts[variant]);
    const sec = read.sections.find((s) => s.key === SEC)!;
    expect(sec.content).toBe('');
    expect(sec.lockedBy ?? null).toBeNull();
    expect(sec.lockedByName ?? null).toBeNull();
    expect(sec.lastModifiedBy ?? null).toBeNull();
    expect(JSON.stringify(read)).not.toContain(MARK);
    expect(JSON.stringify(read)).not.toContain(A.userId);
    expect(JSON.stringify(read)).not.toContain(A_NAME);
  });

  test('B can take the section lock on its own part, attributed to B only', async () => {
    await tenantADirtiesSection();

    signIn(B, B_NAME);
    const lock = await m11.acquireSectionLock(B.parts[variant], SEC, 'OrgB');
    expect(lock.success).toBe(true);
    const sec = sectionOf(await storedSections(B.parts[variant]));
    expect(sec).toMatchObject({ lockedBy: B.userId, lockedByName: B_NAME, content: '' });
    expect(JSON.stringify(sec)).not.toContain(A.userId);
  });

  test('a new Part B created for B starts with an empty frame, stored without A text', async () => {
    await tenantADirtiesSection();

    signIn(B, B_NAME);
    const created = await m11.createApplicationPart(B.oppId, 'PART_B');
    const sections = (created.content as { sections: Array<Record<string, unknown>> }).sections;
    expect(sections.length).toBeGreaterThan(0);
    const fresh = sectionOf(sections)!;
    expect(fresh.content).toBe('');
    expect(fresh.lockedBy ?? null).toBeNull();
    expect(fresh.lockedByName ?? null).toBeNull();
    expect(JSON.stringify(created)).not.toContain(MARK);

    // The stored row, not only the returned value, must not carry A's text.
    const stored = await storedSections(created.id);
    expect(JSON.stringify(stored)).not.toContain(MARK);
    expect(sectionOf(stored)?.content).toBe('');
    expect(sectionOf(stored)?.lockedBy ?? null).toBeNull();
  });

  test('B export of its Part B has the empty frame and not A text; A export still shows A text', async () => {
    await tenantADirtiesSection();
    const exportPart = (partId: string) =>
      exportRoute.GET(new Request(`http://localhost/api/documents/export?type=PART_B&format=html&partId=${partId}`));

    signIn(B, B_NAME);
    const bRes = await exportPart(B.parts[variant]);
    expect(bRes.status).toBe(200);
    const bHtml = await bRes.text();
    expect(bHtml).toContain('Objectives and Ambition');
    expect(bHtml).not.toContain(MARK);
    expect(bHtml).not.toContain(A_NAME);

    // Positive control: the exporter does render stored text, so the B result above is meaningful.
    signIn(A, A_NAME);
    const aRes = await exportPart(A.parts[variant]);
    expect(await aRes.text()).toContain(MARK);
  });
});
