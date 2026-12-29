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
 *     session user, tenant = session tenant), the steps show as linked, the button is disabled;
 *  2. a second click (button is disabled) and a reload create nothing: still three rows;
 *  3. EN, 390 px, on the same card: the steps are linked already (the duplicate check reads both
 *     catalogs), so switching language does not add the steps a second time.
 *
 * Not covered here: a partial failure (one step refused by the server). The action has no test
 * hook, so that path is covered by the unit tests of the plan, not by a browser run.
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
  await expect(page.getByTestId('task-template-create')).toBeDisabled();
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

  // Second click on the same card: the button is disabled, and a reload with a forced click still adds nothing.
  await page.reload();
  await openTasks(page, TR_URL, 'Görevler');
  await expect(page.getByTestId('task-template-create')).toBeDisabled();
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
  await expect(page.getByTestId('task-template-create')).toBeDisabled();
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
    await expect(tabB.getByTestId('task-template-create')).toBeEnabled();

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

test('a refused step: the others are created, the summary is clean, and one more click adds only the missing step', async ({ page }) => {
  await prisma.opportunityTask.deleteMany({ where: { opportunityId: F.oppId } });
  await page.setViewportSize({ width: 390, height: 844 });
  await signInAs(page, { id: F.userId, email: F.email, name: F.name, role: 'TENANT_OWNER', tenantId: F.tenantId });
  await openTasks(page, TR_URL, 'Görevler');

  // Refuse exactly one step's request in the browser: the T-5 create action. The others go through.
  let refused = 0;
  const refuse = async (route: import('@playwright/test').Route) => {
    if (refused === 0 && (route.request().postData() ?? '').includes(TITLES_TR[1]!)) {
      refused += 1;
      await route.abort();
      return;
    }
    await route.continue();
  };
  await page.route('**/*', async (route) => {
    if (route.request().method() === 'POST') await refuse(route);
    else await route.continue();
  });

  await page.getByTestId('task-template-create').click();
  const summary = page.getByTestId('task-template-summary');
  await expect(summary).toContainText('1 görev oluşturulamadı: Görev kaydedilemedi. Lütfen tekrar deneyin.');
  await expect(summary).toContainText('2 görev oluşturuldu.');
  await expect(summary).not.toContainText('aborted');
  await expect(summary).not.toContainText('ECONNRESET');
  expect(refused).toBe(1);
  const afterFailure = await taskRows();
  expect(afterFailure.map((r) => r.title).sort()).toEqual([TITLES_TR[0]!, TITLES_TR[2]!].sort());
  // The app scrolls inside its own container, so a page screenshot misses the panel: frame the panel itself.
  await page.getByTestId('task-template').screenshot({ path: `${SHOTS}/06-tr-390-partial-failure.png` });

  // Second click: the refusal is gone, so only the missing step is created.
  await page.unroute('**/*');
  await page.getByTestId('task-template-create').click();
  await expect(summary).toContainText('1 görev oluşturuldu.');
  await expect(summary).toContainText('2 adım zaten görevlerde olduğu için eklenmedi.');
  await expect(page.getByTestId('task-template-state-t5')).toHaveText('Bağlı');
  expect(await taskRows()).toHaveLength(3);
  await page.getByTestId('task-template').screenshot({ path: `${SHOTS}/07-tr-390-retry-only-missing.png` });
});
