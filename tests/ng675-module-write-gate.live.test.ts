import { afterAll, beforeAll, describe, expect, test, vi } from 'vitest';
import type { PrismaClient } from '@prisma/client';
import { envValue } from './helpers/dotenv';
import { assertRlsSubjectRole, requireRlsTestUrl, skipOrFailInCi } from './helpers/live-db-role';
import { presentIds } from './helpers/teardown-guard';
import type { PartnerLinkViewer } from '@/lib/modules/state-machine';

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
const { ForbiddenRoleError } = await import('@/lib/tenant');
const tenantAccess = await import('@/lib/modules/tenant-access');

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
let pilot: Fixture;
let dev: Fixture;
let noPlan: Fixture;

async function makeFixture(key: string, status: 'ON' | 'OFF' | 'PILOT' | 'DEV', planId?: string): Promise<Fixture> {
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
    // NG-675 (review 4): a refused call must not reach the model, so it writes no usage line
    // and debits no credit.
    aiUsageLog: await admin!.aiUsageLog.findMany(by),
    creditLedger: await admin!.creditLedger.findMany(by),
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
  pilot = await makeFixture('pilot', 'PILOT', 'ultra');
  dev = await makeFixture('dev', 'DEV', 'ultra');
  // `basic` does not grant M11: the plan-outside row of the partner table.
  noPlan = await makeFixture('noplan', 'ON', 'basic');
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
 * The drafts and the concept note save of NG-675 step 2. Since review 4 (bulgu 3) their order is the
 * same as the rest: role first, then the module gate, then the input and the model. They are checked
 * below both ways: a closed module answers the module, a role without `edit_proposal` answers the role.
 * A read-only plan refuses the write too.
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

describe('role first: a role without edit_proposal hears about the role, module open or closed', () => {
  for (const [label, pick] of [
    ['closed', () => closed],
    ['open', () => open],
  ] as const) {
    for (const [name, , attempt] of GATED_BY_STEP2) {
      test(`${name} (${label} module): ForbiddenRoleError, no row, no usage line, no credit`, async (ctx) => {
        if (!ready) return ctx.skip(skipReason);
        const f = pick();
        signIn(f, 'EXPERT');
        const before = await snapshot(f.tenantId);
        await expect(attempt(f)).rejects.toBeInstanceOf(ForbiddenRoleError);
        expect(await snapshot(f.tenantId)).toBe(before);
      });
    }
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
      // NG-677: the concept-note write actions all ask `assertModuleWrite`, so a read-only plan refuses
      // creating a note and moving a note's status too (not only the saves above).
      await expect(concept.createConceptNote(open.opportunityId, open.templateId)).rejects.toMatchObject({
        moduleId: 'M2',
        reason: 'READ_ONLY_PLAN',
      });
      await expect(concept.updateNoteStatus(open.noteId, 'review')).rejects.toMatchObject({
        moduleId: 'M2',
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

/**
 * NG-675 (review 4, bulgu 1). A partner with a valid token link writes a budget line. The token was
 * issued by the tenant's managers, so PILOT opens for the partner link (a viewer of its own, with no
 * manager role). Every other status and plan answer stays as it was. Each row: the real token write
 * on a real database, and the gate's own answer for the same viewer.
 */
describe('partner link: the module status table, one row each (addBudgetLineByToken)', () => {
  const partnerViewer: PartnerLinkViewer = {
    kind: 'partner-link',
    role: 'PARTNER',
    isPlatformAdmin: false,
    isPartnerLink: true,
  };

  async function budgetLines(f: Fixture): Promise<number> {
    const row = await admin!.applicationPart.findUnique({ where: { id: f.partId }, select: { content: true } });
    const budget = (row?.content as { budget?: unknown[] } | null)?.budget;
    return Array.isArray(budget) ? budget.length : 0;
  }

  type Row = {
    label: string;
    fixture: () => Fixture;
    allowed: boolean;
    reason?: string;
    readOnly?: boolean;
  };
  const rows: Row[] = [
    { label: 'ON (open)', fixture: () => open, allowed: true },
    { label: 'PILOT', fixture: () => pilot, allowed: true },
    { label: 'OFF (closed)', fixture: () => closed, allowed: false, reason: 'MODULE_OFF' },
    { label: 'DEV', fixture: () => dev, allowed: false, reason: 'DEV_INTERNAL_ONLY' },
    { label: 'plan outside (basic, no M11)', fixture: () => noPlan, allowed: false, reason: 'PLAN_UPGRADE_REQUIRED' },
    { label: 'read-only plan (ON)', fixture: () => open, allowed: true, readOnly: true },
  ];

  for (const row of rows) {
    test(`${row.label}: the gate answers ${row.allowed ? 'allowed' : row.reason}, and the token write ${row.allowed && !row.readOnly ? 'adds one line' : 'is refused, no row changes'}`, async (ctx) => {
      if (!ready) return ctx.skip(skipReason);
      const f = row.fixture();
      // A fresh link first, while the plan is not yet read-only: an earlier test may have rotated the
      // fixture's token. Where the module refuses the issue, the fixture's own token is still valid.
      signIn(f);
      const issued = await partnerLink.issuePartnerPortalLink(f.partId).catch(() => null);
      const token = typeof issued?.token === 'string' ? issued.token : f.partToken;
      state.readOnly = row.readOnly ? ['M11'] : [];
      try {
        const access = await tenantAccess.checkModuleAccessForTenant(f.tenantId, 'M11', partnerViewer);
        expect(access.allowed).toBe(row.allowed);
        if (row.reason) expect(access.reason).toBe(row.reason);

        const linesBefore = await budgetLines(f);
        const before = await snapshot(f.tenantId);
        if (row.readOnly) {
          // The token write asks `assertModuleWriteForTenant`: a read-only plan refuses it there.
          await expect(tenantAccess.assertModuleWriteForTenant(f.tenantId, 'M11', partnerViewer)).rejects.toMatchObject({
            moduleId: 'M11',
            reason: 'READ_ONLY_PLAN',
          });
          expect(access.limits?.readOnly).toBe(true);
        }
        const result = await m11.addBudgetLineByToken(token, 'Ortak', 3, 1, 0, 0);
        if (row.allowed && !row.readOnly) {
          expect(result).toMatchObject({ success: true });
          expect(await budgetLines(f)).toBe(linesBefore + 1);
        } else {
          expect(result).toEqual({ success: false });
          expect(await snapshot(f.tenantId)).toBe(before);
        }
      } finally {
        state.readOnly = [];
      }
    });
  }

  test('yakında (COMING_SOON) module: the partner viewer is refused with COMING_SOON, PILOT does not open it', async (ctx) => {
    if (!ready) return ctx.skip(skipReason);
    // M14 is a "Yakında" module: the coming-soon check runs before the status, so no ModuleState row matters.
    const access = await tenantAccess.checkModuleAccessForTenant(open.tenantId, 'M14', partnerViewer);
    expect(access).toMatchObject({ allowed: false, reason: 'COMING_SOON' });
  });

  test('a session that is not a manager is still refused at PILOT (PILOT_MANAGERS_ONLY): the session answer is unchanged', async (ctx) => {
    if (!ready) return ctx.skip(skipReason);
    const access = await tenantAccess.checkModuleAccessForTenant(pilot.tenantId, 'M11', {
      role: 'EXPERT',
      isPlatformAdmin: false,
    });
    expect(access).toMatchObject({ allowed: false, reason: 'PILOT_MANAGERS_ONLY' });
  });
});
