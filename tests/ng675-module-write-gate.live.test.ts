import { afterAll, beforeAll, describe, expect, test, vi } from 'vitest';
import type { PrismaClient } from '@prisma/client';
import { envValue } from './helpers/dotenv';
import { assertRlsSubjectRole, requireRlsTestUrl, skipOrFailInCi } from './helpers/live-db-role';
import { presentIds } from './helpers/teardown-guard';

/**
 * NG-675 / NG-673 / NG-677 — every write action of M2, M10 and M11 behind the module gate, on a real
 * database over `fabrika_app` (NOBYPASSRLS, asserted). Only the session, `revalidatePath` and the
 * routing of `withTenant` to that client are replaced; the gate, the plan and the writes are real.
 *
 * Module closed: refused, and no row added or changed. A plan that grants the module read only
 * (`readOnly`) refuses the write too. Module open: the write works as before.
 *
 * `.live`: needs the docker-compose Postgres, `pnpm db:setup` and `pnpm db:rls-role`.
 */

const SUITE = 'ng675-module-write-gate.live';
const RLS_URL = envValue('DATABASE_URL_RLS_TEST');
const ADMIN_URL = envValue('DATABASE_URL');
const RUN = `ng675-${Date.now().toString(36)}`;
const MODULES = ['M2', 'M10', 'M11'] as const;

const state = vi.hoisted(() => ({ rls: undefined as unknown, readOnly: [] as string[] }));
const session = vi.hoisted(() => ({ tenantId: '', userId: '', role: 'TENANT_OWNER' }));
vi.mock('@/lib/auth', () => ({
  auth: async () => ({ user: { id: session.userId, name: 'Test Yazar' }, tenantId: session.tenantId, role: session.role }),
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

// A plan that grants a module read only, to test the `readOnly` refusal. No such plan exists in the
// catalogue today (only M1 Discover), so the entitlement read is widened for the test alone.
vi.mock('@/lib/billing', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/billing')>();
  return {
    ...actual,
    getEntitlements: async (...args: Parameters<typeof actual.getEntitlements>) => {
      const result = await actual.getEntitlements(...args);
      if (state.readOnly.length === 0) return result;
      const limits = Object.fromEntries(state.readOnly.map((moduleId) => [moduleId, { readOnly: true }]));
      return { ...result, moduleLimits: { ...(result.moduleLimits ?? {}), ...limits } };
    },
  };
});

const { createDbClient } = await import('@/lib/db');
const { issueSecretToken } = await import('@/lib/secret-token');
const m2 = await import('@/modules/m2/server/actions');
const concept = await import('@/app/[locale]/(app)/[workspace]/concept-notes/actions');
const m10 = await import('@/modules/m10/server/actions');
const m11 = await import('@/modules/m11/server/actions');
const partnerLink = await import('@/modules/m11/server/partner-link');

type Fixture = {
  tenantId: string;
  userId: string;
  workspaceId: string;
  opportunityId: string;
  templateId: string;
  noteId: string;
  docId: string;
  partId: string;
  partToken: string;
};

let admin: PrismaClient | undefined;
let ready = false;
let skipReason = '';
const tenants: string[] = [];
const users: string[] = [];
let closed: Fixture;
let open: Fixture;

async function makeFixture(key: string, status: 'ON' | 'OFF', planId?: string): Promise<Fixture> {
  const tenant = await admin!.tenant.create({
    data: { name: `${RUN} ${key}`, slug: `${RUN}-${key}`, country: 'TR', kind: 'ORGANIZATION' },
    select: { id: true },
  });
  const tenantId = tenant.id;
  tenants.push(tenantId);
  if (planId) await admin!.subscription.create({ data: { tenantId, planId, status: 'ACTIVE' } });
  await admin!.moduleState.createMany({
    data: MODULES.map((moduleId) => ({ tenantId, moduleId, status, changedBy: 'ng675 test' })),
  });
  const user = await admin!.user.create({ data: { email: `${RUN}-${key}@example.com`, name: `Yazar ${key}` } });
  users.push(user.id);
  await admin!.membership.create({ data: { tenantId, userId: user.id, role: 'TENANT_OWNER' } });
  const workspace = await admin!.workspace.create({
    data: { tenantId, name: `${RUN} ${key}`, slug: `${RUN}-${key}` },
    select: { id: true },
  });
  const opportunity = await admin!.opportunity.create({
    data: { tenantId, workspaceId: workspace.id, title: `${RUN} ${key}`, ownerId: user.id },
    select: { id: true },
  });
  const template = await admin!.conceptTemplate.create({
    data: {
      tenantId,
      key: `${RUN}-${key}`,
      name: key,
      version: '1',
      schema: [{ key: 'summary', labelKey: 'Summary', maxWords: 50, promptKey: 'p' }],
    },
    select: { id: true },
  });
  const note = await admin!.conceptNote.create({
    data: { tenantId, opportunityId: opportunity.id, templateId: template.id, content: { summary: 'before' }, createdBy: user.id },
    select: { id: true },
  });
  const doc = await admin!.followupDoc.create({
    data: { tenantId, opportunityId: opportunity.id, kind: 'NDA', version: 1 },
    select: { id: true },
  });
  const { raw, hash } = issueSecretToken();
  const part = await admin!.applicationPart.create({
    data: { tenantId, opportunityId: opportunity.id, part: 'PART_A', content: { sections: {} }, magicTokenHash: hash },
    select: { id: true },
  });
  return {
    tenantId,
    userId: user.id,
    workspaceId: workspace.id,
    opportunityId: opportunity.id,
    templateId: template.id,
    noteId: note.id,
    docId: doc.id,
    partId: part.id,
    partToken: raw,
  };
}

function signIn(f: Fixture, role = 'TENANT_OWNER') {
  session.tenantId = f.tenantId;
  session.userId = f.userId;
  session.role = role;
}

/** Every row these writes can add or change, contents included, for one tenant. */
async function snapshot(tenantId: string): Promise<string> {
  const by = { where: { tenantId }, orderBy: { id: 'asc' as const } };
  const rows = {
    conceptNote: await admin!.conceptNote.findMany(by),
    followupDoc: await admin!.followupDoc.findMany(by),
    dualApprovalStep: await admin!.dualApprovalStep.findMany(by),
    applicationPart: await admin!.applicationPart.findMany(by),
    auditEvent: await admin!.auditEvent.findMany(by),
  };
  return JSON.stringify(rows, (_k, v) => (typeof v === 'bigint' ? v.toString() : v));
}

/** Each gated write, named as the card names it. Refused with the module closed. */
const WRITES: [string, (f: Fixture) => Promise<unknown>][] = [
  ['M2 saveConceptNoteDraft', (f) => m2.saveConceptNoteDraft(f.noteId, { summary: 'after' })],
  ['M2 createConceptNote', (f) => concept.createConceptNote(f.opportunityId, f.templateId)],
  ['M2 saveSectionContent', (f) => concept.saveSectionContent(f.noteId, 'summary', 'after')],
  ['M2 updateNoteStatus', (f) => concept.updateNoteStatus(f.noteId, 'review')],
  ['M10 signDocument', (f) => m10.signDocument(f.docId)],
  ['M10 createNewVersion', (f) => m10.createNewVersion(f.docId)],
  ['M10 submitDualApprovalAction', (f) => m10.submitDualApprovalAction(f.docId)],
  ['M10 departmentApproveAction', (f) => m10.departmentApproveAction(f.docId, 'FINANCE')],
  ['M11 issuePartnerPortalLink', (f) => partnerLink.issuePartnerPortalLink(f.partId)],
  ['M11 createApplicationPart', (f) => m11.createApplicationPart(f.opportunityId, 'PART_B')],
  ['M11 acquireSectionLock', (f) => m11.acquireSectionLock(f.partId, 'sec1', f.userId, 'Yazar', 'Org')],
  ['M11 releaseSectionLock', (f) => m11.releaseSectionLock(f.partId, 'sec1', f.userId)],
  ['M11 updateSectionContent', (f) => m11.updateSectionContent(f.partId, 'sec1', 'text', f.userId, 'Yazar', 'Org')],
  ['M11 addSectionComment', (f) => m11.addSectionComment(f.partId, 'sec1', 'Yazar', 'Org', 'not')],
  ['M11 resolveSectionComment', (f) => m11.resolveSectionComment(f.partId, 'sec1', 'c1')],
  ['M11 restoreSectionRevision', (f) => m11.restoreSectionRevision(f.partId, 'sec1', 'r1')],
  ['M11 updatePresenceHeartbeat', (f) => m11.updatePresenceHeartbeat(f.partId, f.userId, 'Yazar', 'Org', 'sec1')],
  ['M11 generateSectionDraftAi', (f) => m11.generateSectionDraftAi(f.partId, 'sec1', 'Baslik', 'Konu', 'ctx')],
  ['M11 addBudgetLine', (f) => m11.addBudgetLine(f.partId, 'Ortak', 3, 1, 0, 0)],
  ['M11 addWorkPackage', (f) => m11.addWorkPackage(f.partId, { code: 'WP1', title: 'Paket', pm: 2 } as never)],
];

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
  // `ultra` grants M2, M10 and M11 in full: a refusal here is the module status, not the plan.
  closed = await makeFixture('closed', 'OFF', 'ultra');
  open = await makeFixture('open', 'ON', 'ultra');
  ready = true;
});

afterAll(async () => {
  if (admin) {
    const where = { tenantId: { in: presentIds(tenants) } };
    await admin.auditEvent.deleteMany({ where });
    await admin.opportunity.deleteMany({ where });
    await admin.conceptTemplate.deleteMany({ where });
    await admin.workspace.deleteMany({ where });
    await admin.tenant.deleteMany({ where: { id: { in: presentIds(tenants) } } });
    await admin.user.deleteMany({ where: { id: { in: presentIds(users) } } });
    await admin.$disconnect();
  }
  await (state.rls as PrismaClient | undefined)?.$disconnect();
});

describe('module closed: the write is refused and no row is added or changed', () => {
  for (const [name, attempt] of WRITES) {
    test(`${name}: refused with MODULE_ACCESS_DENIED`, async (ctx) => {
      if (!ready) return ctx.skip(skipReason);
      signIn(closed);
      const before = await snapshot(closed.tenantId);
      const moduleId = name.slice(0, 2) === 'M2' ? 'M2' : name.slice(0, 3);
      await expect(attempt(closed)).rejects.toMatchObject({ code: 'MODULE_ACCESS_DENIED', moduleId, reason: 'MODULE_OFF' });
      expect(await snapshot(closed.tenantId)).toBe(before);
    });
  }

  test('a partner link with the module closed is not issued and the stored hash is kept', async (ctx) => {
    if (!ready) return ctx.skip(skipReason);
    signIn(closed);
    const before = await admin!.applicationPart.findUnique({ where: { id: closed.partId }, select: { magicTokenHash: true } });
    await expect(partnerLink.issuePartnerPortalLink(closed.partId)).rejects.toMatchObject({ moduleId: 'M11' });
    const after = await admin!.applicationPart.findUnique({ where: { id: closed.partId }, select: { magicTokenHash: true } });
    expect(after).toEqual(before);
  });

  test('the partner token write (addBudgetLineByToken) is refused without a session and adds no line', async (ctx) => {
    if (!ready) return ctx.skip(skipReason);
    const before = await snapshot(closed.tenantId);
    expect(await m11.addBudgetLineByToken(closed.partToken, 'Ortak', 3, 1, 0, 0)).toEqual({ success: false });
    expect(await snapshot(closed.tenantId)).toBe(before);
  });

  test('the role is checked before the module: a role without edit_proposal hears about the role', async (ctx) => {
    if (!ready) return ctx.skip(skipReason);
    signIn(closed, 'EXPERT');
    const outcomes: string[] = [];
    // generateSectionDraftAi asks `readOnly: true` (membership only), not edit_proposal: a reader
    // passes the role check there, so the module refusal is its first answer. Kept out of this
    // role assertion on purpose; the role requirement of that action is a separate finding.
    for (const [name, attempt] of WRITES.filter(([n]) => n !== 'M11 generateSectionDraftAi')) {
      const refusal = await attempt(closed).then(
        () => 'written',
        (e: { code?: string }) => e.code ?? String(e),
      );
      if (refusal === 'written' || refusal === 'MODULE_ACCESS_DENIED') outcomes.push(`${name} -> ${refusal}`);
    }
    expect(outcomes).toEqual([]);
  });
});

/**
 * The drafts and the concept note save of NG-675 step 2. They are not in `WRITES`: their module
 * gate runs before the role check (`assertModuleAccess` first, as their comments say), so the role
 * test would read a closed module as their first answer. Refused with the module closed, and a
 * read-only plan refuses the write too.
 */
const GATED_BY_STEP2: [string, string, (f: Fixture) => Promise<unknown>][] = [
  ['M2 saveConceptNote', 'M2', (f) => m2.saveConceptNote({ noteId: f.noteId, opportunityId: f.opportunityId, templateId: f.templateId, content: { summary: 'after' } })],
  ['M2 generateConceptNoteDraft', 'M2', (f) => m2.generateConceptNoteDraft(f.opportunityId, f.templateId, { topic: 'x' })],
  ['M2 generateSectionDraft', 'M2', (f) => concept.generateSectionDraft(f.noteId, 'summary', 'Summary', 50, 'Title')],
  ['M10 generateStandardDoc', 'M10', (f) => m10.generateStandardDoc(f.opportunityId, 'NDA')],
];

describe('module closed: the drafts and the concept note save are refused before any call', () => {
  for (const [name, moduleId, attempt] of GATED_BY_STEP2) {
    test(`${name}: refused with MODULE_ACCESS_DENIED and no row changes`, async (ctx) => {
      if (!ready) return ctx.skip(skipReason);
      signIn(closed);
      const before = await snapshot(closed.tenantId);
      await expect(attempt(closed)).rejects.toMatchObject({ code: 'MODULE_ACCESS_DENIED', moduleId, reason: 'MODULE_OFF' });
      expect(await snapshot(closed.tenantId)).toBe(before);
    });
  }
});

describe('plan read only: a write is refused, reads are not', () => {
  test('M2 writes are refused with READ_ONLY_PLAN and no row changes', async (ctx) => {
    if (!ready) return ctx.skip(skipReason);
    signIn(open);
    state.readOnly = ['M2'];
    try {
      const before = await snapshot(open.tenantId);
      await expect(m2.saveConceptNoteDraft(open.noteId, { summary: 'after' })).rejects.toMatchObject({
        moduleId: 'M2',
        reason: 'READ_ONLY_PLAN',
      });
      await expect(concept.saveSectionContent(open.noteId, 'summary', 'after')).rejects.toMatchObject({
        reason: 'READ_ONLY_PLAN',
      });
      expect(await snapshot(open.tenantId)).toBe(before);
    } finally {
      state.readOnly = [];
    }
  });

  for (const [name, moduleId, attempt] of GATED_BY_STEP2) {
    test(`${name}: refused with READ_ONLY_PLAN and no row changes`, async (ctx) => {
      if (!ready) return ctx.skip(skipReason);
      signIn(open);
      state.readOnly = [moduleId];
      try {
        const before = await snapshot(open.tenantId);
        await expect(attempt(open)).rejects.toMatchObject({ moduleId, reason: 'READ_ONLY_PLAN' });
        expect(await snapshot(open.tenantId)).toBe(before);
      } finally {
        state.readOnly = [];
      }
    });
  }
});

describe('module open: the write works as before', () => {
  test('a concept note draft is saved and a concept note is created, edited and moved to review', async (ctx) => {
    if (!ready) return ctx.skip(skipReason);
    signIn(open);
    expect(await m2.saveConceptNoteDraft(open.noteId, { summary: 'draft' })).toEqual({ success: true });
    const note = await concept.createConceptNote(open.opportunityId, open.templateId);
    expect(await concept.saveSectionContent(note.id, 'summary', 'after')).toEqual({ success: true });
    expect(await concept.updateNoteStatus(note.id, 'review')).toEqual({ success: true });
    expect(await admin!.conceptNote.findUnique({ where: { id: note.id } })).toMatchObject({
      tenantId: open.tenantId,
      content: { summary: 'after' },
      status: 'review',
      version: 2,
    });
  });

  test('a document is signed and gets a new version', async (ctx) => {
    if (!ready) return ctx.skip(skipReason);
    signIn(open);
    // The NDA kind needs the dual approval first: the business rule answers, not the module gate.
    expect(await m10.signDocument(open.docId)).toMatchObject({ success: false, refusal: 'DUAL_APPROVAL_REQUIRED' });
    expect(await m10.createNewVersion(open.docId)).toMatchObject({ success: true });
  });

  test('a dual approval submission and a department step are not refused by the module gate', async (ctx) => {
    if (!ready) return ctx.skip(skipReason);
    signIn(open);
    await expect(m10.submitDualApprovalAction(open.docId)).resolves.toBeDefined();
    await expect(m10.departmentApproveAction(open.docId, 'FINANCE')).resolves.toBeDefined();
  });

  test('a partner link is issued, a part and a budget line are created', async (ctx) => {
    if (!ready) return ctx.skip(skipReason);
    signIn(open);
    const link = await partnerLink.issuePartnerPortalLink(open.partId);
    expect(link?.token).toEqual(expect.any(String));
    expect(await m11.createApplicationPart(open.opportunityId, 'PART_B')).toBeDefined();
    expect(await m11.addBudgetLine(open.partId, 'Ortak', 3, 1, 0, 0)).toBeDefined();
  });

  test('a partner adds a budget line through the magic token while the module is open', async (ctx) => {
    if (!ready) return ctx.skip(skipReason);
    // A fresh link: the earlier test issued one, which replaced the fixture's token hash.
    const link = await partnerLink.issuePartnerPortalLink(open.partId);
    expect(await m11.addBudgetLineByToken(link!.token, 'Ortak', 3, 1, 0, 0)).toMatchObject({ success: true });
  });
});
