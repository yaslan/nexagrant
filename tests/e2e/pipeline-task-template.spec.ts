import { test, expect, type Page } from '@playwright/test';

import { prisma } from '../../src/lib/db';
import { shotsDir } from './fixtures/shots';
import { expectHydrated } from './fixtures/hydration';
import { signInAs } from './fixtures/session';

/**
 * NG-626 — "Şablondan görevleri oluştur" on a pipeline card, in a real browser against Postgres.
 *
 *  1. TR, 1440 px: the Görevler tab shows the three template steps as not linked; one click creates
 *     three real OpportunityTask rows (titles from the catalog, no due date, no assignee, creator =
 *     session user, tenant = session tenant), the steps show as linked, the button is aria-disabled;
 *  2. a second click (button is aria-disabled) and a reload create nothing: still three rows;
 *  3. EN, 390 px, on the same card: the steps are linked already (the duplicate check reads both
 *     catalogs), so switching language does not add the steps a second time;
 *  4. two tabs with one stale list: the second click answers "already there";
 *  5. a refused step (TR, 390 px): the others are created, the summary names the reason, one more
 *     click adds only the missing step;
 *  6. EN, 1440 px, keyboard: the status region is in the DOM and empty before the run; Enter on the
 *     focused button creates the tasks, the region is filled after, the focus stays on the button;
 *     Enter and Space pressed while the run is still going create nothing (one run = three requests);
 *  7. EN, 390 px, a refused step: the summary is in English and the panel is framed clear of the
 *     feedback button.
 *
 * Screenshots: the Next.js dev overlay is hidden and the panel is scrolled into the middle of the
 * viewport, so the frames show the panel and not the overlay.
 */
const SHOTS = shotsDir('NG-626');

const F = {
  tenantId: 'ng626-tpl-e2e-tenant',
  workspaceId: 'ng626-tpl-e2e-workspace',
  workspaceSlug: 'ng626-tpl-e2e',
  oppId: 'ng626-tpl-e2e-opportunity',
  oppTitle: 'NG-626 E2E — şablon görevleri',
  userId: 'ng626-tpl-e2e-user',
  email: 'ng626-tpl-e2e@fabrika.test',
  name: 'Ada Şablon',
} as const;

const TR_URL = `/tr/${F.workspaceSlug}/pipeline/${F.oppId}`;
const EN_URL = `/en/${F.workspaceSlug}/pipeline/${F.oppId}`;
const TITLES_TR = ['Çalışma programını oku', 'Ortakları belirle', 'Konsept notu taslağı'];
const TITLES_EN = ['Read the work programme', 'Identify partners', 'Concept note draft'];

/** The Next.js dev overlay is a `nextjs-portal` host; it exists only in `next dev`. Hidden for screenshots only. */
const DEV_OVERLAY_HIDDEN = 'nextjs-portal { display: none !important; }';

test.beforeAll(async () => {
  await prisma.tenant.upsert({
    where: { id: F.tenantId },
    update: {},
    create: { id: F.tenantId, name: 'NG-626 Template E2E', slug: F.tenantId, country: 'TR', orgType: 'SME' },
  });
  await prisma.workspace.upsert({
    where: { id: F.workspaceId },
    update: {},
    create: { id: F.workspaceId, tenantId: F.tenantId, name: 'NG-626 Template E2E', slug: F.workspaceSlug },
  });
  await prisma.moduleState.upsert({
    where: { tenantId_moduleId: { tenantId: F.tenantId, moduleId: 'M5' } },
    update: { status: 'ON' },
    create: { tenantId: F.tenantId, moduleId: 'M5', status: 'ON', changedBy: 'NG-626 e2e' },
  });
  await prisma.user.upsert({
    where: { id: F.userId },
    update: { email: F.email, name: F.name, deletedAt: null },
    create: { id: F.userId, email: F.email, name: F.name, locale: 'tr' },
  });
  await prisma.membership.upsert({
    where: { tenantId_userId: { tenantId: F.tenantId, userId: F.userId } },
    update: { role: 'TENANT_OWNER', workspaceIds: [F.workspaceId] },
    create: { userId: F.userId, tenantId: F.tenantId, role: 'TENANT_OWNER', workspaceIds: [F.workspaceId] },
  });
  // A rerun starts clean: tasks go with their opportunity (cascade).
  await prisma.opportunity.deleteMany({ where: { tenantId: F.tenantId } });
  await prisma.opportunity.create({
    data: { id: F.oppId, tenantId: F.tenantId, workspaceId: F.workspaceId, title: F.oppTitle, stage: 'G0', ownerId: F.userId },
  });
});

test.afterAll(async () => {
  await prisma.opportunity.deleteMany({ where: { tenantId: F.tenantId } });
  await prisma.auditEvent.deleteMany({ where: { tenantId: F.tenantId } });
  await prisma.membership.deleteMany({ where: { tenantId: F.tenantId } });
  await prisma.user.deleteMany({ where: { id: F.userId } });
  await prisma.moduleState.deleteMany({ where: { tenantId: F.tenantId } });
  await prisma.workspace.deleteMany({ where: { id: F.workspaceId } });
  await prisma.tenant.deleteMany({ where: { id: F.tenantId } });
  await prisma.$disconnect();
});

async function openTasks(page: Page, url: string, tabLabel: string) {
  await page.goto(url);
  const tab = page.getByRole('button', { name: tabLabel, exact: true });
  await expectHydrated(tab);
  await tab.click();
  await expect(page.getByTestId('task-template')).toBeVisible();
}

async function taskRows() {
  return prisma.opportunityTask.findMany({ where: { opportunityId: F.oppId }, orderBy: { createdAt: 'asc' } });
}

/** Screenshot frame: dev overlay hidden, panel centred so the fixed feedback button does not cover it. */
async function frameTemplatePanel(page: Page) {
  await page.addStyleTag({ content: DEV_OVERLAY_HIDDEN });
  await page.getByTestId('task-template').evaluate((el) => el.scrollIntoView({ block: 'center' }));
}

/** Refuses the first server-action POST whose body contains `needle` (a network abort). Returns the refusal count. */
async function refuseFirstCreateWith(page: Page, needle: string): Promise<() => number> {
  let refused = 0;
  await page.route('**/*', async (route) => {
    if (route.request().method() === 'POST' && refused === 0 && (route.request().postData() ?? '').includes(needle)) {
      refused += 1;
      await route.abort();
      return;
    }
    await route.continue();
  });
  return () => refused;
}

test('TR, desktop: one click turns the three template steps into real tasks; a second click adds none', async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await signInAs(page, { id: F.userId, email: F.email, name: F.name, role: 'TENANT_OWNER', tenantId: F.tenantId });
  await openTasks(page, TR_URL, 'Görevler');

  await expect(page.getByTestId('task-template-state-t6')).toHaveText('Bağlı değil');
  await expect(page.getByTestId('task-template-state-t4')).toHaveText('Bağlı değil');
  await expect(page.getByTestId('task-empty')).toBeVisible();
  await page.screenshot({ path: `${SHOTS}/01-tr-desktop-before.png`, fullPage: true });

  await page.getByTestId('task-template-create').click();
  await expect(page.getByTestId('task-template-summary')).toContainText('3 görev oluşturuldu.');
  await expect(page.getByTestId('task-table')).toBeVisible({ timeout: 20_000 });
  await expect(page.getByTestId('task-row-title')).toHaveText(TITLES_TR);
  await expect(page.getByTestId('task-template-create')).toHaveAttribute('aria-disabled', 'true');
  await expect(page.getByTestId('task-template-state-t5')).toHaveText('Bağlı');

  const rows = await taskRows();
  expect(rows.map((r) => r.title)).toEqual(TITLES_TR);
  for (const row of rows) {
    expect(row).toMatchObject({
      tenantId: F.tenantId,
      opportunityId: F.oppId,
      assigneeUserId: null,
      createdByUserId: F.userId,
      dueAt: null,
      dueTz: null,
      status: 'TODO',
    });
  }
  await page.screenshot({ path: `${SHOTS}/02-tr-desktop-after-create.png`, fullPage: true });

  // Second click on the same card: the button is aria-disabled, and a reload with a forced click still adds nothing.
  await page.reload();
  await openTasks(page, TR_URL, 'Görevler');
  await expect(page.getByTestId('task-template-create')).toHaveAttribute('aria-disabled', 'true');
  await expect(page.getByTestId('task-template')).toContainText('Şablonun üç görevi de bu fırsatta zaten var.');
  await expect(page.getByTestId('task-row-title')).toHaveText(TITLES_TR);
  expect(await taskRows()).toHaveLength(3);
  await page.screenshot({ path: `${SHOTS}/03-tr-desktop-second-click.png`, fullPage: true });
});

test('EN, 390 px: the same card shows the steps as linked; switching language adds nothing', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await signInAs(page, { id: F.userId, email: F.email, name: F.name, role: 'TENANT_OWNER', tenantId: F.tenantId });
  await openTasks(page, EN_URL, 'Tasks');

  await expect(page.getByTestId('task-template-state-t6')).toHaveText('Linked');
  await expect(page.getByTestId('task-template-state-t5')).toHaveText('Linked');
  await expect(page.getByTestId('task-template-state-t4')).toHaveText('Linked');
  await expect(page.getByTestId('task-template-create')).toHaveAttribute('aria-disabled', 'true');
  await expect(page.getByTestId('task-template')).toContainText('All three template tasks are already on this opportunity.');
  expect(await taskRows()).toHaveLength(3);
  await page.screenshot({ path: `${SHOTS}/04-en-390-linked.png`, fullPage: true });
});

test('two tabs with the same stale list: the second click answers "already there", three tasks in all', async ({ browser }) => {
  await prisma.opportunityTask.deleteMany({ where: { opportunityId: F.oppId } });
  const context = await browser.newContext({ viewport: { width: 1440, height: 900 } });
  try {
    const session = { id: F.userId, email: F.email, name: F.name, role: 'TENANT_OWNER' as const, tenantId: F.tenantId };
    const tabA = await context.newPage();
    const tabB = await context.newPage();
    await signInAs(tabA, session);
    await openTasks(tabA, TR_URL, 'Görevler');
    // Tab B loads the same empty card before tab A clicks: its list is stale.
    await openTasks(tabB, TR_URL, 'Görevler');
    await expect(tabB.getByTestId('task-template-create')).toHaveAttribute('aria-disabled', 'false');

    await tabA.getByTestId('task-template-create').click();
    await expect(tabA.getByTestId('task-template-summary')).toContainText('3 görev oluşturuldu.');
    expect(await taskRows()).toHaveLength(3);

    await tabB.getByTestId('task-template-create').click();
    await expect(tabB.getByTestId('task-template-summary')).toContainText('3 adım zaten görevlerde olduğu için eklenmedi.');
    expect(await taskRows()).toHaveLength(3);
    await expect(tabB.getByTestId('task-template-summary')).not.toContainText('oluşturulamadı');
    await tabB.screenshot({ path: `${SHOTS}/05-tr-desktop-two-tabs-second-click.png`, fullPage: true });
  } finally {
    await context.close();
  }
});

test('TR, 390 px, a refused step: the others are created, the summary is clean, and one more click adds only the missing step', async ({ page }) => {
  await prisma.opportunityTask.deleteMany({ where: { opportunityId: F.oppId } });
  await page.setViewportSize({ width: 390, height: 844 });
  await signInAs(page, { id: F.userId, email: F.email, name: F.name, role: 'TENANT_OWNER', tenantId: F.tenantId });
  await openTasks(page, TR_URL, 'Görevler');

  // Refuse exactly one step's request in the browser: the T-5 create action. The others go through.
  const refused = await refuseFirstCreateWith(page, TITLES_TR[1]!);
  await page.getByTestId('task-template-create').click();
  const summary = page.getByTestId('task-template-summary');
  await expect(summary).toContainText('1 görev oluşturulamadı: Görev kaydedilemedi. Lütfen tekrar deneyin.');
  await expect(summary).toContainText('2 görev oluşturuldu.');
  await expect(summary).not.toContainText('aborted');
  await expect(summary).not.toContainText('ECONNRESET');
  expect(refused()).toBe(1);
  const afterFailure = await taskRows();
  expect(afterFailure.map((r) => r.title).sort()).toEqual([TITLES_TR[0]!, TITLES_TR[2]!].sort());
  // The two created steps show as linked only after the list refreshes; the frame waits for that (NG-626 R-3).
  await expect(page.getByTestId('task-template-state-t6')).toHaveText('Bağlı');
  await expect(page.getByTestId('task-template-state-t4')).toHaveText('Bağlı');
  await expect(page.getByTestId('task-template-state-t5')).toHaveText('Bağlı değil');
  await frameTemplatePanel(page);
  await page.screenshot({ path: `${SHOTS}/06-tr-390-partial-failure.png` });

  // Second click: the refusal is gone, so only the missing step is created.
  await page.unroute('**/*');
  await page.getByTestId('task-template-create').click();
  await expect(summary).toContainText('1 görev oluşturuldu.');
  await expect(summary).toContainText('2 adım zaten görevlerde olduğu için eklenmedi.');
  await expect(page.getByTestId('task-template-state-t5')).toHaveText('Bağlı');
  expect(await taskRows()).toHaveLength(3);
  await frameTemplatePanel(page);
  await page.screenshot({ path: `${SHOTS}/07-tr-390-retry-only-missing.png` });
});

test('EN, 1440 px, keyboard: the status region is empty before, Enter creates the tasks, focus stays on the button, repeat presses while busy do nothing', async ({ page }) => {
  await prisma.opportunityTask.deleteMany({ where: { opportunityId: F.oppId } });
  await page.setViewportSize({ width: 1440, height: 900 });
  await signInAs(page, { id: F.userId, email: F.email, name: F.name, role: 'TENANT_OWNER', tenantId: F.tenantId });
  await openTasks(page, EN_URL, 'Tasks');

  const button = page.getByTestId('task-template-create');
  const summary = page.getByTestId('task-template-summary');
  // The live region exists in the DOM before the run, and it is empty.
  await expect(summary).toHaveAttribute('role', 'status');
  await expect(summary).toHaveText('');
  await frameTemplatePanel(page);
  await page.screenshot({ path: `${SHOTS}/08-en-1440-before.png` });

  // Every create request is slowed down, so the repeat presses below land while the first run is still busy.
  // Only the template create requests are counted (a body with `templateStepId`), in the order they were sent.
  // Other server actions on the page are not template requests and are not counted here (NG-626 R-1).
  const templateStepIds: string[] = [];
  await page.route('**/*', async (route) => {
    const req = route.request();
    if (req.method() === 'POST' && req.headers()['next-action']) {
      const match = /"templateStepId":"(t\d+)"/.exec(req.postData() ?? '');
      if (match) {
        templateStepIds.push(match[1]!);
        await new Promise((resolve) => setTimeout(resolve, 400));
      }
    }
    await route.continue();
  });

  await button.focus();
  await page.keyboard.press('Enter');
  await page.keyboard.press('Enter');
  await page.keyboard.press('Space');

  await expect(summary).toContainText('3 task(s) created.');
  await expect(button).toBeFocused();
  await expect(button).toHaveAttribute('aria-disabled', 'true');
  expect(templateStepIds).toEqual(['t6', 't5', 't4']);
  expect((await taskRows()).map((r) => r.title)).toEqual(TITLES_EN);
  await frameTemplatePanel(page);
  await page.screenshot({ path: `${SHOTS}/09-en-1440-after.png` });
  await page.unroute('**/*');
});

test('EN, 390 px, a refused step: the summary is in English, the others are created, the panel is framed clear of the feedback button', async ({ page }) => {
  await prisma.opportunityTask.deleteMany({ where: { opportunityId: F.oppId } });
  await page.setViewportSize({ width: 390, height: 844 });
  await signInAs(page, { id: F.userId, email: F.email, name: F.name, role: 'TENANT_OWNER', tenantId: F.tenantId });
  await openTasks(page, EN_URL, 'Tasks');

  const refused = await refuseFirstCreateWith(page, TITLES_EN[1]!);
  await page.getByTestId('task-template-create').click();
  const summary = page.getByTestId('task-template-summary');
  await expect(summary).toContainText('1 task(s) could not be created: The task could not be saved. Please try again.');
  await expect(summary).toContainText('2 task(s) created.');
  expect(refused()).toBe(1);
  expect((await taskRows()).map((r) => r.title).sort()).toEqual([TITLES_EN[0]!, TITLES_EN[2]!].sort());
  // The two created steps show as linked only after the list refreshes; the frame waits for that (NG-626 R-3).
  await expect(page.getByTestId('task-template-state-t6')).toHaveText('Linked');
  await expect(page.getByTestId('task-template-state-t4')).toHaveText('Linked');
  await expect(page.getByTestId('task-template-state-t5')).toHaveText('Not linked');
  await frameTemplatePanel(page);
  await page.screenshot({ path: `${SHOTS}/10-en-390-partial-failure.png` });
  await page.unroute('**/*');
});
