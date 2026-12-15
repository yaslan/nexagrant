import { test, expect, type Page } from '@playwright/test';

import { prisma } from '../../src/lib/db';
import { shotsDir } from './fixtures/shots';
import { expectHydrated } from './fixtures/hydration';
import { signInAs } from './fixtures/session';

/**
 * NG-455 — a pipeline note survives a page reload, in a real browser against Postgres.
 *
 * Reproduction from the 6 December 2026 live test: expand a card, post a note, see "note added"
 * and "1 note"; reload; "no notes yet", count 0. The note had gone to a process-local buffer
 * that never held a database-loaded card, and the action said `success` anyway. The text typed
 * into the create form's "first note / strategy" field was lost the same way.
 *
 *  1. post a note → reload → the note, its author and the count are still on the card;
 *  2. the create form's first note → reload → it is the card's first note;
 *  3. a note the server cannot save (the opportunity was erased after the board loaded) shows an
 *     error toast, never the "note added" one, and no note appears on the card.
 */
const SHOTS = shotsDir('NG-455-evidence');

const F = {
  tenantId: 'ng455-note-e2e-tenant',
  workspaceId: 'ng455-note-e2e-workspace',
  workspaceSlug: 'ng455-note-e2e',
  oppId: 'ng455-note-e2e-opportunity',
  oppTitle: 'NG-455 E2E — kalıcı not',
  goneId: 'ng455-note-e2e-gone',
  goneTitle: 'NG-455 E2E — silinecek fırsat',
  createdTitle: 'NG-455 E2E — formdan ilk not',
  userId: 'ng455-note-e2e-user',
  email: 'ng455-note-e2e@fabrika.test',
  name: 'Ada Kalıcı',
} as const;

const BOARD_URL = `/tr/${F.workspaceSlug}/pipeline`;
const NOTE_TEXT = 'NG-455 notu — yenilemeden sonra da burada';
const FIRST_NOTE_TEXT = 'NG-455 ilk not — formdaki strateji';
const LOST_NOTE_TEXT = 'NG-455 kaydedilemeyen not';

test.beforeAll(async () => {
  await prisma.tenant.upsert({
    where: { id: F.tenantId },
    update: {},
    create: { id: F.tenantId, name: 'NG-455 Note E2E', slug: F.tenantId, country: 'TR', orgType: 'SME' },
  });
  await prisma.workspace.upsert({
    where: { id: F.workspaceId },
    update: {},
    create: { id: F.workspaceId, tenantId: F.tenantId, name: 'NG-455 Note E2E', slug: F.workspaceSlug },
  });
  await prisma.moduleState.upsert({
    where: { tenantId_moduleId: { tenantId: F.tenantId, moduleId: 'M5' } },
    update: { status: 'ON' },
    create: { tenantId: F.tenantId, moduleId: 'M5', status: 'ON', changedBy: 'NG-455 e2e' },
  });
  await prisma.user.upsert({
    where: { id: F.userId },
    update: { email: F.email, name: F.name },
    create: { id: F.userId, email: F.email, name: F.name, locale: 'tr' },
  });
  await prisma.membership.upsert({
    where: { tenantId_userId: { tenantId: F.tenantId, userId: F.userId } },
    update: { role: 'TENANT_OWNER', workspaceIds: [F.workspaceId] },
    create: { userId: F.userId, tenantId: F.tenantId, role: 'TENANT_OWNER', workspaceIds: [F.workspaceId] },
  });
  // A rerun starts clean: notes go with their opportunity (cascade).
  await prisma.opportunity.deleteMany({ where: { tenantId: F.tenantId } });
  for (const [id, title] of [
    [F.oppId, F.oppTitle],
    [F.goneId, F.goneTitle],
  ] as const) {
    await prisma.opportunity.create({
      data: { id, tenantId: F.tenantId, workspaceId: F.workspaceId, title, stage: 'G0', ownerId: F.userId },
    });
  }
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

async function openBoard(page: Page) {
  await signInAs(page, { id: F.userId, email: F.email, name: F.name, role: 'TENANT_OWNER', tenantId: F.tenantId });
  await page.goto(BOARD_URL);
  await expect(page.getByTestId('pipeline-board')).toBeVisible();
}

/** Expands a card (once React has attached the handler) and returns it. */
async function expandCard(page: Page, oppId: string, title: string) {
  const card = page.getByTestId(`pipeline-card-${oppId}`);
  await expect(card).toBeVisible();
  const heading = card.getByRole('heading', { name: title });
  await expectHydrated(heading);
  await heading.click();
  await expect(page.getByTestId(`pipeline-note-text-${oppId}`)).toBeVisible();
  return card;
}

test('a posted note, its author and the count are still there after a reload', async ({ page }) => {
  await openBoard(page);
  const card = await expandCard(page, F.oppId, F.oppTitle);

  await expect(page.getByTestId(`pipeline-note-author-${F.oppId}`)).toContainText(F.name, { timeout: 20_000 });
  await page.getByTestId(`pipeline-note-text-${F.oppId}`).fill(NOTE_TEXT);
  await page.getByTestId(`pipeline-note-add-${F.oppId}`).click();

  const toast = page.getByTestId('pipeline-toast');
  await expect(toast).toHaveAttribute('data-toast-type', 'success', { timeout: 20_000 });
  await expect(card.getByTestId(`pipeline-note-item-${F.oppId}`)).toContainText(NOTE_TEXT);
  await page.screenshot({ path: `${SHOTS}/01-note-posted.png`, fullPage: true });

  // The row is in the database, under the session user.
  const rows = await prisma.opportunityNote.findMany({ where: { opportunityId: F.oppId } });
  expect(rows.map((r) => ({ text: r.text, authorUserId: r.authorUserId, tenantId: r.tenantId }))).toEqual([
    { text: NOTE_TEXT, authorUserId: F.userId, tenantId: F.tenantId },
  ]);

  await page.reload();
  // Collapsed, the card already carries the count the database holds.
  await expect(page.getByTestId(`pipeline-note-count-${F.oppId}`)).toHaveText(/1/);
  const reloaded = await expandCard(page, F.oppId, F.oppTitle);
  const item = reloaded.getByTestId(`pipeline-note-item-${F.oppId}`);
  await expect(item).toHaveCount(1);
  await expect(item).toContainText(NOTE_TEXT);
  await expect(item).toContainText(F.name);
  await expect(reloaded).toContainText('1 Not');
  await page.screenshot({ path: `${SHOTS}/02-after-reload-note-kept.png`, fullPage: true });
});

test('the first note typed into the create form is the card note after a reload', async ({ page }) => {
  await openBoard(page);
  const add = page.getByTestId('pipeline-add-G0');
  await expectHydrated(add);
  await add.click();

  await page.getByTestId('pipeline-create-title').fill(F.createdTitle);
  await page.getByLabel('İlk Not / Stratejiniz').fill(FIRST_NOTE_TEXT);
  await page.getByTestId('pipeline-create-form').locator('button[type="submit"]').click();
  await expect(page.getByTestId('pipeline-toast')).toHaveAttribute('data-toast-type', 'success', { timeout: 30_000 });

  const created = await prisma.opportunity.findFirstOrThrow({
    where: { tenantId: F.tenantId, title: F.createdTitle },
    select: { id: true },
  });
  const rows = await prisma.opportunityNote.findMany({ where: { opportunityId: created.id } });
  expect(rows.map((r) => ({ text: r.text, authorUserId: r.authorUserId }))).toEqual([
    { text: FIRST_NOTE_TEXT, authorUserId: F.userId },
  ]);

  await page.reload();
  await expect(page.getByTestId(`pipeline-note-count-${created.id}`)).toHaveText(/1/);
  const card = await expandCard(page, created.id, F.createdTitle);
  await expect(card.getByTestId(`pipeline-note-item-${created.id}`)).toContainText(FIRST_NOTE_TEXT);
  await page.screenshot({ path: `${SHOTS}/03-first-note-after-reload.png`, fullPage: true });
});

test('a note the server cannot save shows an error, never the success toast', async ({ page }) => {
  await openBoard(page);
  const card = await expandCard(page, F.goneId, F.goneTitle);
  await expect(page.getByTestId(`pipeline-note-author-${F.goneId}`)).toContainText(F.name, { timeout: 20_000 });

  // Erased after the board was drawn: the card is on screen, the opportunity is not on file.
  await prisma.opportunity.update({ where: { id: F.goneId }, data: { deletedAt: new Date() } });

  await page.getByTestId(`pipeline-note-text-${F.goneId}`).fill(LOST_NOTE_TEXT);
  await page.getByTestId(`pipeline-note-add-${F.goneId}`).click();

  const toast = page.getByTestId('pipeline-toast');
  await expect(toast).toHaveAttribute('data-toast-type', 'error', { timeout: 20_000 });
  await expect(toast).toHaveAttribute('role', 'alert');
  await expect(toast).toContainText('Not kaydedilemedi');
  await expect(toast).not.toContainText('notu eklendi');
  await expect(card.getByTestId(`pipeline-note-item-${F.goneId}`)).toHaveCount(0);
  // The draft is kept, so the user does not lose what they typed.
  await expect(page.getByTestId(`pipeline-note-text-${F.goneId}`)).toHaveValue(LOST_NOTE_TEXT);
  expect(await prisma.opportunityNote.count({ where: { opportunityId: F.goneId } })).toBe(0);
  await page.screenshot({ path: `${SHOTS}/04-save-failed-error-toast.png`, fullPage: true });
});
