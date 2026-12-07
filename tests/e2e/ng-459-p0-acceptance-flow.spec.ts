import { test, expect, type Page, type Route } from '@playwright/test';

import { prisma, withTenant } from '../../src/lib/db';
import { shotsDir } from './fixtures/shots';
import { expectHydrated } from './fixtures/hydration';
import { cleanupIdentity, seedIdentity, signInAs } from './fixtures/session';
import { presentIds } from '../helpers/teardown-guard';
import tr from '../../messages/tr.json';

/**
 * NG-459 — the P0 acceptance flow of the 6 December 2026 live test, as ONE chained run in a real
 * browser against Postgres (the per-fix specs check each piece alone; this checks they connect):
 *
 *   1. call search by code → the exact code is the first row (NG-462)
 *   2. call detail → "Proje Fırsatına Dönüştür" → prefilled form + first note → card in G0 (NG-454, NG-455)
 *   3. a note on the card survives a reload, under the session user (NG-455, NG-451)
 *   3b. the composer's "Not yazarı" names the session user on a card someone else owns (NG-469)
 *   4. three tasks, one per team member, survive a reload (NG-464)
 *   5. concept note: "YZ ile Taslak Üret" fills three sections, Save, back link, list (NG-456)
 *   6a. consortium "Aday Bul" with no CORDIS data says so (NG-457)
 *   6b. consortium "Aday Bul" with CORDIS data lists ranked candidates
 *
 * Hermetic: `/api/cagrilar` is answered by `page.route` (no SEDIA call), the topic and the CORDIS
 * rows are this spec's own fixture rows, removed in afterAll. The M2/M5/M8 ModuleState rows of the
 * demo tenant are put back as they were. Steps share one opportunity, so the describe is serial:
 * a red step stops the ones after it, which is the point of an acceptance run.
 */
const SHOTS = shotsDir('NG-459-evidence');

const TENANT = 'demo-tenant';
const WS = { id: 'ng459-e2e-ws', slug: 'ng459-e2e', name: 'NG-459 kabul' };
const OWNER = {
  userId: 'ng459-e2e-owner',
  email: 'ng459.owner@e2e.fabrika.test',
  name: 'Kabul Sahibi',
  role: 'TENANT_OWNER' as const,
  tenantId: TENANT,
};
/** The three team members the tasks go to. */
const TEAM = [
  { userId: 'ng459-e2e-team-1', email: 'ng459.team1@e2e.fabrika.test', name: 'Ayla Birinci' },
  { userId: 'ng459-e2e-team-2', email: 'ng459.team2@e2e.fabrika.test', name: 'Bora İkinci' },
  { userId: 'ng459-e2e-team-3', email: 'ng459.team3@e2e.fabrika.test', name: 'Cem Üçüncü' },
] as const;

const CALL = {
  programmeId: 'E2E-NG459',
  callIdentifier: 'E2E-NG459-2027-01',
  code: 'E2E-NG459-2027-01-HERITAGE-03',
  title: 'NG-459 kabul: döngüsel zanaat ve yeniden kullanım pilotu',
  deadlineAt: '2099-02-10T16:00:00.000Z',
  budgetCents: 350_000_000,
} as const;
/** Same text as the live test: an unrelated CREA call SEDIA sent first for a code query. */
const UNRELATED = { code: 'CREA-CULT-2027-INNOV', title: 'Alakasız CREA çağrısı' } as const;

const FIRST_NOTE = 'NG-459 strateji: belediye ortaklı pilot, zanaat atölyeleri';
const CARD_NOTE = 'NG-459 kart notu — yenilemeden sonra da burada';
const TASKS = ['Ortak niyet mektuplarını topla', 'Bütçe taslağını hazırla', 'Etki bölümünü yaz'] as const;

/** CORDIS rows of the filled variant, under the call prefix `topicPrefix()` reads (E2E-NG459-2027). */
const PIC = { a: 'NG459E2E-PIC-A', b: 'NG459E2E-PIC-B' } as const;
const PROJECTS = ['NG459E2E-PROJ-1', 'NG459E2E-PROJ-2'] as const;
const ORG_NAME = { a: 'NG459E2E Zanaat Enstitüsü', b: 'NG459E2E Döngüsel KOBİ' } as const;

/** Shared by the steps: the opportunity step 2 creates. */
let oppId = '';

const MODULES = ['M2', 'M5', 'M8'] as const;
type ModuleRow = { status: 'OFF' | 'DEV' | 'PILOT' | 'ON'; changedBy: string | null; changedAt: Date };
/** The demo tenant's rows before beforeAll turned the modules on; `null` = there was no row. */
const priorModuleState = new Map<string, ModuleRow | null>();

// The fake provider still goes through the real price reservation (llm.ts reserveCallCredits), so
// step 5 needs credits: without them the draft is refused with "krediniz yetersiz" (the first
// rebase run of 7 Dec). The grant and this run's M2 draft debits are removed afterwards, the same
// way concept-note-ai-draft.spec.ts does it.
const GRANT_REF = 'ng459-e2e-grant';
// Read when the worker loads this file, just before its tests: no debit of this run is older.
const startedAt = new Date();

async function removeCreditRows() {
  await withTenant(TENANT, async (tx) => {
    await tx.creditLedger.deleteMany({ where: { tenantId: TENANT, refId: GRANT_REF } });
    // The reservations this run's drafts wrote (llm.ts refId `M2:<purpose>:<uuid>`).
    await tx.creditLedger.deleteMany({
      where: { tenantId: TENANT, refId: { startsWith: 'M2:Drafting section:' }, createdAt: { gte: startedAt } },
    });
  });
}

const API_TOPICS = {
  success: true,
  totalResults: 2,
  pageNumber: 1,
  pageSize: 20,
  // The unrelated row first, on purpose: the page must put the exact code on top itself.
  topics: [
    {
      identifier: UNRELATED.code,
      title: UNRELATED.title,
      status: 'OPEN',
      callIdentifier: 'CREA-CULT-2027',
      deadlines: [],
    },
    {
      identifier: CALL.code,
      title: CALL.title,
      status: 'OPEN',
      typeOfAction: 'RIA',
      callIdentifier: CALL.callIdentifier,
      callTitle: 'NG-459 fixture',
      isLumpSum: false,
      isTwoStage: false,
      budgetPerProjectCents: CALL.budgetCents,
      deadlines: [{ stage: 1, at: CALL.deadlineAt, tz: 'Europe/Brussels' }],
      nextDeadlineAt: CALL.deadlineAt,
      keywords: [],
      sourceUrl: 'https://example.invalid/ng459',
    },
  ],
};

async function removeCordis() {
  const pics = Object.values(PIC);
  await prisma.cordisParticipation.deleteMany({ where: { organisationId: { in: presentIds(pics) } } });
  await prisma.cordisCoParticipation.deleteMany({
    where: { OR: [{ orgA: { in: presentIds(pics) } }, { orgB: { in: presentIds(pics) } }] },
  });
  await prisma.cordisPartnerProfile.deleteMany({ where: { organisationId: { in: presentIds(pics) } } });
  await prisma.cordisOrganization.deleteMany({ where: { organisationId: { in: presentIds(pics) } } });
  await prisma.cordisProject.deleteMany({ where: { id: { in: presentIds([...PROJECTS]) } } });
}

async function rollback() {
  const ws = await prisma.workspace.findFirst({ where: { tenantId: TENANT, slug: WS.slug }, select: { id: true } });
  if (ws) {
    const opps = await prisma.opportunity.findMany({ where: { tenantId: TENANT, workspaceId: ws.id }, select: { id: true } });
    const oppIds = opps.map((o) => o.id);
    const seats = await prisma.consortiumSeat.findMany({ where: { opportunityId: { in: presentIds(oppIds) } }, select: { id: true } });
    await prisma.seatCandidate.deleteMany({ where: { seatId: { in: presentIds(seats.map((s) => s.id)) } } });
    await prisma.consortiumSeat.deleteMany({ where: { opportunityId: { in: presentIds(oppIds) } } });
    await prisma.conceptNote.deleteMany({ where: { tenantId: TENANT, opportunityId: { in: presentIds(oppIds) } } });
    // Notes and tasks cascade with their opportunity.
    await prisma.opportunity.deleteMany({ where: { id: { in: presentIds(oppIds) } } });
  }
  await removeCordis();
  await prisma.topic.deleteMany({ where: { identifier: CALL.code } });
  await prisma.call.deleteMany({ where: { callIdentifier: CALL.callIdentifier } });
  await prisma.programme.deleteMany({ where: { id: CALL.programmeId } });
}

test.describe.serial('NG-459 P0 acceptance: call code → opportunity → note → tasks → concept note → consortium', () => {
  test.beforeAll(async () => {
    await rollback();
    await removeCreditRows();
    await seedIdentity(OWNER, WS);
    const ws = await prisma.workspace.findFirstOrThrow({ where: { tenantId: TENANT, slug: WS.slug }, select: { id: true } });
    for (const m of TEAM) {
      await seedIdentity({ ...m, role: 'MEMBER', tenantId: TENANT, workspaceIds: [ws.id] });
    }
    for (const moduleId of MODULES) {
      const prior = await prisma.moduleState.findUnique({
        where: { tenantId_moduleId: { tenantId: TENANT, moduleId } },
        select: { status: true, changedBy: true, changedAt: true },
      });
      priorModuleState.set(moduleId, prior);
      await prisma.moduleState.upsert({
        where: { tenantId_moduleId: { tenantId: TENANT, moduleId } },
        create: { tenantId: TENANT, moduleId, status: 'ON', changedBy: 'NG-459 e2e' },
        update: { status: 'ON' },
      });
    }
    await prisma.programme.create({ data: { id: CALL.programmeId, name: 'NG-459 E2E programme', sourceKey: 'sedia' } });
    const call = await prisma.call.create({
      data: { programmeId: CALL.programmeId, callIdentifier: CALL.callIdentifier, title: 'NG-459 fixture', currency: 'EUR' },
    });
    await prisma.topic.create({
      data: {
        identifier: CALL.code,
        callId: call.id,
        title: CALL.title,
        status: 'OPEN',
        deadlines: [{ stage: 1, at: CALL.deadlineAt, tz: 'Europe/Brussels' }],
        nextDeadlineAt: new Date(CALL.deadlineAt),
        budgetPerProjectCents: BigInt(CALL.budgetCents),
      },
    });
  });

  test.afterAll(async () => {
    await rollback();
    await removeCreditRows();
    await prisma.auditEvent.deleteMany({ where: { tenantId: TENANT, actorId: OWNER.userId } });
    await cleanupIdentity([OWNER.userId, ...TEAM.map((m) => m.userId)]);
    await prisma.workspace.deleteMany({ where: { tenantId: TENANT, slug: WS.slug } });
    // Put the demo tenant's modules back: a row that was there gets its old values, a row this
    // spec created is removed. Only the modules beforeAll actually read are touched.
    for (const [moduleId, prior] of priorModuleState) {
      const where = { tenantId_moduleId: { tenantId: TENANT, moduleId } };
      if (prior) await prisma.moduleState.update({ where, data: prior });
      else await prisma.moduleState.deleteMany({ where: { tenantId: TENANT, moduleId } });
    }
    priorModuleState.clear();
    await prisma.$disconnect();
  });

  async function signIn(page: Page) {
    await signInAs(page, { id: OWNER.userId, email: OWNER.email, name: OWNER.name, role: OWNER.role, tenantId: TENANT });
  }

  async function expandCard(page: Page) {
    const card = page.getByTestId(`pipeline-card-${oppId}`);
    await expect(card).toBeVisible({ timeout: 30_000 });
    const heading = card.getByRole('heading', { name: CALL.title });
    await expectHydrated(heading);
    await heading.click();
    await expect(page.getByTestId(`pipeline-note-text-${oppId}`)).toBeVisible();
    return card;
  }

  test('1-2. call code search puts the exact code first; "Proje Fırsatına Dönüştür" saves a G0 card with its first note', async ({ page }) => {
    const seen: string[] = [];
    await page.route('**/api/cagrilar?**', async (route: Route) => {
      seen.push(new URL(route.request().url()).searchParams.get('q') ?? '');
      await route.fulfill({ json: API_TOPICS });
    });
    await signIn(page);
    await page.goto(`/tr/${WS.slug}/cagrilar?q=${encodeURIComponent(CALL.code)}`);

    // 1. The code went to the search as typed, and the exact code row is the first row.
    await expect.poll(() => seen.includes(CALL.code), { timeout: 30_000 }).toBe(true);
    const rows = page.locator('tbody tr');
    await expect(rows.first()).toContainText(CALL.title, { timeout: 30_000 });
    await expect(rows.nth(1)).toContainText(UNRELATED.title);
    await page.screenshot({ path: `${SHOTS}/01-search-by-code-exact-first.png`, fullPage: true });

    // 2. Detail window → convert → the board's create form, prefilled from the Topic row.
    const titleButton = page.getByRole('button', { name: CALL.title, exact: true });
    await expectHydrated(titleButton);
    await titleButton.click();
    const convert = page.getByTestId('call-convert-to-opportunity');
    await expect(convert).toHaveText(tr.callsPage.convertToOpportunity);
    await page.screenshot({ path: `${SHOTS}/02-call-detail.png`, fullPage: true });
    await convert.click();

    await page.waitForURL(`**/tr/${WS.slug}/firsatlar?fromCall=${CALL.code}`, { timeout: 30_000 });
    const form = page.getByTestId('pipeline-create-form');
    await expect(form).toBeVisible({ timeout: 30_000 });
    await expect(page.getByTestId('pipeline-create-title')).toHaveValue(CALL.title);
    await expect(page.getByTestId('pipeline-create-topic')).toHaveValue(CALL.code);
    await expect(page.getByTestId('pipeline-create-call-deadline')).toContainText('2099');
    await expect(page.getByTestId('pipeline-create-call-budget')).not.toBeEmpty();
    await page.getByLabel('İlk Not / Stratejiniz').fill(FIRST_NOTE);
    await page.screenshot({ path: `${SHOTS}/03-prefilled-form.png`, fullPage: true });

    const submit = form.getByRole('button', { name: tr.pipeline.board.create });
    await expectHydrated(submit);
    await submit.click();
    await expect(form).toBeHidden({ timeout: 30_000 });
    await expect(page.getByTestId('pipeline-column-G0').getByText(CALL.title)).toBeVisible({ timeout: 20_000 });

    const opp = await prisma.opportunity.findFirstOrThrow({
      where: { tenantId: TENANT, title: CALL.title, deletedAt: null },
      select: { id: true, stage: true, topicId: true },
    });
    expect(opp).toMatchObject({ stage: 'G0', topicId: CALL.code });
    oppId = opp.id;
    const first = await prisma.opportunityNote.findMany({ where: { opportunityId: oppId }, select: { text: true, authorUserId: true } });
    expect(first).toEqual([{ text: FIRST_NOTE, authorUserId: OWNER.userId }]);
    await page.screenshot({ path: `${SHOTS}/04-card-in-g0.png`, fullPage: true });
  });

  test('3. a card note survives a reload, written under the session user (NG-455, NG-451)', async ({ page }) => {
    expect(oppId, 'step 2 created the opportunity').not.toBe('');
    await signIn(page);
    await page.goto(`/tr/${WS.slug}/firsatlar`);

    // The session user loads after mount (board.tsx, getOpportunityFormMembers); "Ekle" before that
    // is refused with "Kullanıcı listesi henüz yüklenmedi" (the gate run of 7 Dec hit it under load).
    // `members` and `currentMember` are set in the same callback, so the owner filter listing the
    // signed-in user means the composer can post. The author label cannot tell: NG-469.
    // Checked before the card opens: the open card dialog hides the toolbar from getByRole.
    await expect(
      page.getByRole('combobox', { name: tr.pipeline.board.ownerFilterLabel }).locator('option', { hasText: OWNER.name })
    ).toHaveCount(1, { timeout: 20_000 });
    const card = await expandCard(page);
    await page.getByTestId(`pipeline-note-text-${oppId}`).fill(CARD_NOTE);
    await page.getByTestId(`pipeline-note-add-${oppId}`).click();
    await expect(page.getByTestId('pipeline-toast')).toHaveAttribute('data-toast-type', 'success', { timeout: 20_000 });
    await expect(card.getByTestId(`pipeline-note-item-${oppId}`).filter({ hasText: CARD_NOTE })).toBeVisible();

    await page.reload();
    await expect(page.getByTestId(`pipeline-note-count-${oppId}`)).toHaveText(/2/, { timeout: 30_000 });
    const reloaded = await expandCard(page);
    const items = reloaded.getByTestId(`pipeline-note-item-${oppId}`);
    await expect(items).toHaveCount(2);
    await expect(items.filter({ hasText: CARD_NOTE })).toContainText(OWNER.name);
    await expect(items.filter({ hasText: FIRST_NOTE })).toBeVisible();
    await page.screenshot({ path: `${SHOTS}/05-notes-after-reload.png`, fullPage: true });

    const notes = await prisma.opportunityNote.findMany({
      where: { opportunityId: oppId },
      select: { text: true, authorUserId: true, tenantId: true },
      orderBy: { createdAt: 'asc' },
    });
    expect(notes).toEqual([
      { text: FIRST_NOTE, authorUserId: OWNER.userId, tenantId: TENANT },
      { text: CARD_NOTE, authorUserId: OWNER.userId, tenantId: TENANT },
    ]);
  });

  // Found by this run (NG-459, 7 Dec 2026), fixed by NG-469 (PR #547): on a card the user does not
  // own, the composer's "Not yazarı" named the opportunity OWNER (a loop-local `currentMember`
  // shadowed the session one). Created from a call, the card's owner defaults to `members[0]`,
  // so this flow always reaches a card someone else owns.
  test('3b. the note composer names the signed-in user as author on a card owned by someone else (NG-469)', async ({ page }) => {
    expect(oppId, 'step 2 created the opportunity').not.toBe('');
    await signIn(page);
    await page.goto(`/tr/${WS.slug}/firsatlar`);
    await expandCard(page);
    const owner = await prisma.opportunity.findUniqueOrThrow({ where: { id: oppId }, select: { ownerId: true } });
    expect(owner.ownerId, 'precondition: the card belongs to someone else').not.toBe(OWNER.userId);
    for (const label of await page.getByTestId(`pipeline-note-author-${oppId}`).all()) {
      await expect(label).toContainText(OWNER.name, { timeout: 20_000 });
    }
  });

  test('4. three tasks, one per team member, survive a reload (NG-464)', async ({ page }) => {
    expect(oppId, 'step 2 created the opportunity').not.toBe('');
    await signIn(page);
    const openTasks = async () => {
      await page.goto(`/tr/${WS.slug}/pipeline/${oppId}`);
      const tab = page.getByRole('button', { name: 'Görevler', exact: true });
      await expectHydrated(tab);
      await tab.click();
      await expect(page.getByTestId('task-create-form')).toBeVisible();
    };
    await openTasks();

    for (const [i, member] of TEAM.entries()) {
      await page.getByTestId('task-title').fill(TASKS[i]!);
      await page.getByTestId('task-assignee').selectOption({ label: member.name });
      await page.getByTestId('task-submit').click();
      await expect(page.getByTestId('task-row-title').filter({ hasText: TASKS[i]! })).toBeVisible({ timeout: 20_000 });
    }

    await page.reload();
    await openTasks();
    await expect(page.getByTestId('task-row-title')).toHaveCount(3);
    await page.screenshot({ path: `${SHOTS}/06-three-tasks-after-reload.png`, fullPage: true });

    const tasks = await prisma.opportunityTask.findMany({
      where: { opportunityId: oppId },
      select: { title: true, assigneeUserId: true, createdByUserId: true },
      orderBy: { title: 'asc' },
    });
    expect(tasks).toEqual(
      TEAM.map((m, i) => ({ title: TASKS[i]!, assigneeUserId: m.userId, createdByUserId: OWNER.userId })).sort((a, b) =>
        a.title.localeCompare(b.title),
      ),
    );
  });

  // NG-456 (PR #531): the live test of 6 December got "Minified React error #441" here and the
  // editor had no Save button or way back to the opportunity.
  test('5. concept note: "YZ ile Taslak Üret" fills three sections, Save, back link, listed (NG-456)', async ({ page }) => {
    test.skip(process.env.E2E_FAKE_AI !== 'true', 'needs the fake provider of the dev e2e server');
    expect(oppId, 'step 2 created the opportunity').not.toBe('');
    await withTenant(TENANT, (tx) =>
      tx.creditLedger.create({ data: { tenantId: TENANT, delta: 100, reason: 'purchase', refId: GRANT_REF } }),
    );
    await signIn(page);
    await page.goto(`/tr/${WS.slug}/opportunities/${oppId}/m2`);
    await expect(page.getByTestId('concept-note-back')).toHaveAttribute('href', `/tr/${WS.slug}/pipeline/${oppId}`);
    const generate = page.getByRole('button', { name: tr.ConceptNote.editor.generate });
    await expectHydrated(generate);
    await generate.click();
    // Wait for the draft's answer before judging it: the three textareas are on screen before any
    // draft, and "no error yet" right after the click is true of a failed draft too. The fixture has
    // no background documents, so a draft that worked says it is ungrounded (B1).
    await expect(page.getByTestId('concept-note-result')).toContainText('arka plan belgesi yoktu', { timeout: 60_000 });
    await expect(page.getByTestId('concept-note-error')).toHaveCount(0);
    await expect(page.locator('body')).not.toContainText('React error');
    const editors = page.locator('textarea');
    await expect(editors).toHaveCount(3);
    await expect(editors.nth(0)).toHaveValue(/yönetici özeti/);
    await expect(editors.nth(1)).toHaveValue(/hedefler/);
    await expect(editors.nth(2)).toHaveValue(/beklenen etki/);
    await page.screenshot({ path: `${SHOTS}/07-concept-note-three-sections.png`, fullPage: true });
    await page.getByTestId('concept-note-save').click();
    await expect(page.getByTestId('concept-note-result')).toHaveText('Taslak kaydedildi.');
    const note = await prisma.conceptNote.findFirstOrThrow({ where: { tenantId: TENANT, opportunityId: oppId } });
    await page.goto(`/tr/${WS.slug}/konsept-notlar`);
    await expect(page.locator(`a[href="/tr/${WS.slug}/concept-notes/${note.id}"]`)).toBeVisible();
    await page.screenshot({ path: `${SHOTS}/07b-concept-note-listed.png`, fullPage: true });
  });

  /** From the board card's consortium link to an open research seat. */
  async function openResearchSeat(page: Page) {
    await signIn(page);
    await page.goto(`/tr/${WS.slug}/firsatlar`);
    const card = await expandCard(page);
    const link = card.getByRole('link', { name: new RegExp(tr.pipeline.board.consortium) });
    await expectHydrated(link);
    await link.click();
    await page.waitForURL(`**/pipeline/${oppId}/consortium`, { timeout: 30_000 });
    const seat = page.getByTestId('m8-builder-seat-research');
    if ((await seat.count()) === 0) {
      const add = page.getByRole('button', { name: `+ ${tr.Consortium.role.research}` });
      await expectHydrated(add);
      await add.click();
    }
    await expect(seat).toBeVisible({ timeout: 20_000 });
    return seat;
  }

  // NG-457 (PR #541): in the live test of 6 December "Aday Bul" with an empty CORDIS graph
  // answered 200 and changed nothing on screen.
  test('6a. consortium "Aday Bul" with no CORDIS data says so (NG-457)', async ({ page }) => {
    expect(oppId, 'step 2 created the opportunity').not.toBe('');
    // The no-data answer is judged per call prefix (matching.ts emptySeatMatchReason), so the
    // precondition is that no CORDIS project sits under this call's prefix, not an empty CORDIS.
    const prefix = CALL.code.split('-').slice(0, 3).join('-'); // E2E-NG459-2027, as topicPrefix() reads it
    const prefixed = await prisma.cordisProjectTopic.count({ where: { topicCode: { startsWith: prefix } } });
    expect(prefixed, 'no CORDIS project under the fixture call prefix').toBe(0);
    const seat = await openResearchSeat(page);
    await seat.getByRole('button', { name: /Aday Bul/ }).click();
    const box = page.getByTestId('seat-candidates-empty');
    await expect(box).toBeVisible({ timeout: 30_000 });
    await expect(box).toHaveAttribute('data-reason', 'NO_CORDIS_DATA');
    await expect(box).toContainText('Ortak veritabanı (CORDIS) henüz içe aktarılmadı');
    await page.screenshot({ path: `${SHOTS}/08-aday-bul-no-cordis.png`, fullPage: true });
  });

  test('6b. consortium "Aday Bul" with CORDIS data lists ranked candidates for the seat', async ({ page }) => {
    expect(oppId, 'step 2 created the opportunity').not.toBe('');
    await prisma.cordisProject.createMany({
      data: PROJECTS.map((id, i) => ({ id, acronym: `NG459E2E${i + 1}`, title: `NG459E2E project ${i + 1}`, framework: 'HORIZON' })),
    });
    await prisma.cordisProjectTopic.createMany({
      data: PROJECTS.map((projectId) => ({ projectId, topicCode: CALL.code })),
    });
    await prisma.cordisOrganization.createMany({
      data: [
        { organisationId: PIC.a, name: ORG_NAME.a, country: 'IT', activityType: 'REC', sme: false },
        { organisationId: PIC.b, name: ORG_NAME.b, country: 'TR', activityType: 'PRC', sme: true },
      ],
    });
    await prisma.cordisParticipation.createMany({
      data: [
        { projectId: PROJECTS[0], organisationId: PIC.a, role: 'coordinator' },
        { projectId: PROJECTS[1], organisationId: PIC.a, role: 'participant' },
        { projectId: PROJECTS[0], organisationId: PIC.b, role: 'participant' },
      ],
    });
    await prisma.cordisPartnerProfile.createMany({
      data: [
        { organisationId: PIC.a, name: ORG_NAME.a, country: 'IT', sme: false, totalProjects: 12, coordinatorProjects: 3 },
        { organisationId: PIC.b, name: ORG_NAME.b, country: 'TR', sme: true, totalProjects: 4, coordinatorProjects: 0 },
      ],
    });

    const seat = await openResearchSeat(page);
    await seat.getByRole('button', { name: /Aday Bul/ }).click();
    await expect(seat.getByText(tr.Consortium.topCandidates)).toBeVisible({ timeout: 60_000 });
    await expect(seat.getByText(ORG_NAME.a)).toBeVisible();
    await expect(seat.getByText(ORG_NAME.b)).toBeVisible();
    await page.screenshot({ path: `${SHOTS}/09-aday-bul-candidates.png`, fullPage: true });

    const seatRow = await prisma.consortiumSeat.findFirstOrThrow({ where: { opportunityId: oppId, roleKey: 'research' } });
    const candidates = await prisma.seatCandidate.findMany({
      where: { seatId: seatRow.id },
      select: { organizationId: true, rank: true },
      orderBy: { rank: 'asc' },
    });
    expect(candidates.map((c) => c.organizationId)).toEqual(expect.arrayContaining([PIC.a, PIC.b]));
    // The coordinator on both projects outranks the single participation.
    expect(candidates[0]?.organizationId).toBe(PIC.a);
  });
});
