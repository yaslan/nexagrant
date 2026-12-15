import { test, expect, type Page } from '@playwright/test';

import { prisma } from '../../src/lib/db';
import { shotsDir } from './fixtures/shots';
import { expectHydrated } from './fixtures/hydration';
import { signInAs } from './fixtures/session';

/**
 * NG-464 — a task on a pipeline card, in a real browser against Postgres.
 *
 *  1. open the card, "Görevler" tab, add a task with a title, a colleague as assignee and a due
 *     date in the browser's zone → the row is in the database (assignee, UTC instant, zone,
 *     creator = session user) and still on the page after a reload;
 *  2. move it to "Tamamlandı" → doneAt is stamped; reload shows the status;
 *  3. reassign it to nobody → the row is unassigned.
 *
 * The browser runs in Europe/Istanbul so the due instant is deterministic: 15 Jan 2027 14:00
 * local = 11:00 UTC.
 */
const SHOTS = shotsDir('NG-464-evidence');

test.use({ timezoneId: 'Europe/Istanbul' });

const F = {
  tenantId: 'ng464-task-e2e-tenant',
  workspaceId: 'ng464-task-e2e-workspace',
  workspaceSlug: 'ng464-task-e2e',
  oppId: 'ng464-task-e2e-opportunity',
  oppTitle: 'NG-464 E2E — görev atama',
  userId: 'ng464-task-e2e-user',
  email: 'ng464-task-e2e@fabrika.test',
  name: 'Ada Görev',
  colleagueId: 'ng464-task-e2e-colleague',
  colleagueEmail: 'ng464-task-e2e-colleague@fabrika.test',
  colleagueName: 'Deniz Atanan',
} as const;

const DETAIL_URL = `/tr/${F.workspaceSlug}/pipeline/${F.oppId}`;
const TASK_TITLE = 'Ortak niyet mektuplarını topla';

test.beforeAll(async () => {
  await prisma.tenant.upsert({
    where: { id: F.tenantId },
    update: {},
    create: { id: F.tenantId, name: 'NG-464 Task E2E', slug: F.tenantId, country: 'TR', orgType: 'SME' },
  });
  await prisma.workspace.upsert({
    where: { id: F.workspaceId },
    update: {},
    create: { id: F.workspaceId, tenantId: F.tenantId, name: 'NG-464 Task E2E', slug: F.workspaceSlug },
  });
  await prisma.moduleState.upsert({
    where: { tenantId_moduleId: { tenantId: F.tenantId, moduleId: 'M5' } },
    update: { status: 'ON' },
    create: { tenantId: F.tenantId, moduleId: 'M5', status: 'ON', changedBy: 'NG-464 e2e' },
  });
  for (const [id, email, name, role] of [
    [F.userId, F.email, F.name, 'TENANT_OWNER'],
    [F.colleagueId, F.colleagueEmail, F.colleagueName, 'MEMBER'],
  ] as const) {
    await prisma.user.upsert({ where: { id }, update: { email, name, deletedAt: null }, create: { id, email, name, locale: 'tr' } });
    await prisma.membership.upsert({
      where: { tenantId_userId: { tenantId: F.tenantId, userId: id } },
      update: { role, workspaceIds: [F.workspaceId] },
      create: { userId: id, tenantId: F.tenantId, role, workspaceIds: [F.workspaceId] },
    });
  }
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
  await prisma.user.deleteMany({ where: { id: { in: [F.userId, F.colleagueId] } } });
  await prisma.moduleState.deleteMany({ where: { tenantId: F.tenantId } });
  await prisma.workspace.deleteMany({ where: { id: F.workspaceId } });
  await prisma.tenant.deleteMany({ where: { id: F.tenantId } });
  await prisma.$disconnect();
});

async function openTasks(page: Page) {
  await page.goto(DETAIL_URL);
  const tab = page.getByRole('button', { name: 'Görevler', exact: true });
  await expectHydrated(tab);
  await tab.click();
  await expect(page.getByTestId('task-create-form')).toBeVisible();
}

test('a task with an assignee, a due date and a status is kept across reloads', async ({ page }) => {
  await signInAs(page, { id: F.userId, email: F.email, name: F.name, role: 'TENANT_OWNER', tenantId: F.tenantId });
  await openTasks(page);
  await expect(page.getByTestId('task-empty')).toBeVisible();

  // 1. Create.
  await page.getByTestId('task-title').fill(TASK_TITLE);
  await page.getByTestId('task-assignee').selectOption({ label: F.colleagueName });
  await page.getByTestId('task-due').fill('2027-01-15T14:00');
  await page.screenshot({ path: `${SHOTS}/01-task-form-filled.png`, fullPage: true });
  await page.getByTestId('task-submit').click();

  await expect(page.getByTestId('task-table')).toBeVisible({ timeout: 20_000 });
  await expect(page.getByTestId('task-row-title')).toHaveText(TASK_TITLE);

  const rows = await prisma.opportunityTask.findMany({ where: { opportunityId: F.oppId } });
  expect(rows).toHaveLength(1);
  const saved = rows[0]!;
  expect(saved).toMatchObject({
    tenantId: F.tenantId,
    title: TASK_TITLE,
    assigneeUserId: F.colleagueId,
    createdByUserId: F.userId,
    dueTz: 'Europe/Istanbul',
    status: 'TODO',
    doneAt: null,
  });
  expect(saved.dueAt?.toISOString()).toBe('2027-01-15T11:00:00.000Z');

  await page.reload();
  await openTasks(page);
  await expect(page.getByTestId('task-row-title')).toHaveText(TASK_TITLE);
  await expect(page.getByTestId('task-row-assignee')).toHaveValue(F.colleagueId);
  await expect(page.getByTestId('task-row-due')).toContainText('2027');
  await expect(page.getByTestId('task-row-status')).toHaveValue('TODO');
  await page.screenshot({ path: `${SHOTS}/02-task-after-reload.png`, fullPage: true });

  // 2. Status → DONE.
  await page.getByTestId('task-row-status').selectOption('DONE');
  await expect
    .poll(async () => (await prisma.opportunityTask.findUniqueOrThrow({ where: { id: saved.id } })).status, { timeout: 20_000 })
    .toBe('DONE');
  expect((await prisma.opportunityTask.findUniqueOrThrow({ where: { id: saved.id } })).doneAt).not.toBeNull();
  await page.reload();
  await openTasks(page);
  await expect(page.getByTestId('task-row-status')).toHaveValue('DONE');
  await expect(page.getByTestId('task-row-status').locator('option:checked')).toHaveText('Tamamlandı');
  await page.screenshot({ path: `${SHOTS}/03-task-done-after-reload.png`, fullPage: true });

  // 3. Unassign.
  await page.getByTestId('task-row-assignee').selectOption('');
  await expect
    .poll(async () => (await prisma.opportunityTask.findUniqueOrThrow({ where: { id: saved.id } })).assigneeUserId, {
      timeout: 20_000,
    })
    .toBeNull();
  await expect(page.getByTestId('task-error')).toHaveCount(0);
});
