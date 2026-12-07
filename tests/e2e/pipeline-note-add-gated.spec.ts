import { test, expect, type Route } from '@playwright/test';

import { prisma } from '../../src/lib/db';
import { shotsDir } from './fixtures/shots';
import { expectHydrated } from './fixtures/hydration';
import { signInAs } from './fixtures/session';

/**
 * NG-475 — the note's "Ekle" button is passive until the member list has loaded.
 *
 * The author shown on a pipeline card (and in the detail modal) is the signed-in user, and that
 * user comes from `getOpportunityFormMembers()`, which runs after mount. Before it returns,
 * pressing "Ekle" used to show the `membersNotLoaded` error toast. The button is now disabled
 * until `currentMember` is known.
 *
 * The member request is held in the browser (its Server Action POST is parked until the test
 * releases it), so the "not loaded yet" window is observable. Then it is released and the button
 * must become enabled and post the note.
 */
const SHOTS = shotsDir('NG-475-screenshots');

const F = {
  tenantId: 'ng475-note-gate-tenant',
  workspaceId: 'ng475-note-gate-workspace',
  workspaceSlug: 'ng475-note-gate',
  oppId: 'ng475-note-gate-opportunity',
  oppTitle: 'NG-475 E2E — üye yüklenmeden düğme',
  userId: 'ng475-note-gate-user',
  email: 'ng475-note-gate@fabrika.test',
  name: 'Ada Bekleyen',
} as const;

const BOARD_URL = `/tr/${F.workspaceSlug}/pipeline`;
const NOTE_TEXT = 'NG-475 notu — üye listesi geldikten sonra';
const ERROR_NOTE_TEXT = 'NG-475 notu — üye listesi yüklenemedi durumu';

test.beforeAll(async () => {
  await prisma.tenant.upsert({
    where: { id: F.tenantId },
    update: {},
    create: { id: F.tenantId, name: 'NG-475 Note Gate E2E', slug: F.tenantId, country: 'TR', orgType: 'SME' },
  });
  await prisma.workspace.upsert({
    where: { id: F.workspaceId },
    update: {},
    create: { id: F.workspaceId, tenantId: F.tenantId, name: 'NG-475 Note Gate E2E', slug: F.workspaceSlug },
  });
  // M5 owns the pipeline board; the gate reads the tenant's own ModuleState row.
  await prisma.moduleState.upsert({
    where: { tenantId_moduleId: { tenantId: F.tenantId, moduleId: 'M5' } },
    update: { status: 'ON' },
    create: { tenantId: F.tenantId, moduleId: 'M5', status: 'ON', changedBy: 'NG-475 e2e' },
  });
  await prisma.user.upsert({
    where: { id: F.userId },
    update: { email: F.email, name: F.name },
    create: { id: F.userId, email: F.email, name: F.name, locale: 'tr' },
  });
  await prisma.membership.upsert({
    where: { tenantId_userId: { tenantId: F.tenantId, userId: F.userId } },
    update: { role: 'TENANT_OWNER', workspaceIds: [F.workspaceId] },
    create: {
      userId: F.userId,
      tenantId: F.tenantId,
      role: 'TENANT_OWNER',
      workspaceIds: [F.workspaceId],
      createdAt: new Date(Date.UTC(2026, 0, 1)),
    },
  });
  await prisma.opportunity.upsert({
    where: { id: F.oppId },
    update: { deletedAt: null },
    create: {
      id: F.oppId,
      tenantId: F.tenantId,
      workspaceId: F.workspaceId,
      title: F.oppTitle,
      stage: 'G0',
      ownerId: F.userId,
    },
  });
});

test.afterAll(async () => {
  await prisma.opportunity.deleteMany({ where: { id: F.oppId } });
  await prisma.membership.deleteMany({ where: { tenantId: F.tenantId } });
  await prisma.user.deleteMany({ where: { id: F.userId } });
  await prisma.moduleState.deleteMany({ where: { tenantId: F.tenantId } });
  await prisma.workspace.deleteMany({ where: { id: F.workspaceId } });
  await prisma.tenant.deleteMany({ where: { id: F.tenantId } });
  await prisma.$disconnect();
});

/**
 * Parks every Server Action POST (the mount-time member and topic loads and any later action)
 * until `release()` is called. Returns the release function.
 */
async function holdServerActions(page: import('@playwright/test').Page) {
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  await page.route('**/*', async (route: Route) => {
    const req = route.request();
    if (req.method() !== 'POST' || !req.headers()['next-action']) return route.continue();
    await gate;
    return route.continue();
  });
  return () => release();
}

test('the note button is passive until the member list loads, on the card and in the modal', async ({ page }) => {
  await signInAs(page, {
    id: F.userId,
    email: F.email,
    name: F.name,
    role: 'TENANT_OWNER',
    tenantId: F.tenantId,
  });

  const release = await holdServerActions(page);
  try {
    await page.goto(BOARD_URL);

    const card = page.getByTestId(`pipeline-card-${F.oppId}`);
    await expect(card).toBeVisible();
    const cardHeading = card.getByRole('heading', { name: F.oppTitle });
    await expectHydrated(cardHeading);
    await cardHeading.click();

    const cardAuthor = card.getByTestId(`pipeline-note-author-${F.oppId}`);
    const cardNoteBox = card.getByTestId(`pipeline-note-text-${F.oppId}`);
    const cardAdd = card.getByTestId(`pipeline-note-add-${F.oppId}`);

    // Members not loaded yet: the author reads "Yükleniyor…" and "Ekle" cannot be pressed,
    // even with a non-empty draft.
    await expect(cardAuthor).toContainText('Yükleniyor');
    await cardNoteBox.fill(NOTE_TEXT);
    await expect(cardAdd).toBeDisabled();
    await page.screenshot({ path: `${SHOTS}/01-card-add-disabled-before-members.png`, fullPage: true });

    // Members arrive: the author names the signed-in user and "Ekle" becomes pressable.
    release();
    await expect(cardAuthor).toContainText(F.name, { timeout: 20_000 });
    await expect(cardAdd).toBeEnabled();
    await cardAdd.click();
    await expect(card.getByText(NOTE_TEXT)).toBeVisible({ timeout: 20_000 });

    // Detail modal: the same gate applies to the modal's own composer. Pressing "Ekle" on the card
    // bubbles to the card's click handler, which also opens the full modal, so it may already be open.
    const modal = page.getByTestId(`pipeline-modal-${F.oppId}`);
    if (!(await modal.isVisible())) {
      await page.getByTestId(`pipeline-card-expand-modal-${F.oppId}`).first().click();
    }
    await expect(modal).toBeVisible();
    const modalAdd = modal.getByTestId(`pipeline-note-add-${F.oppId}`);
    const modalAuthor = modal.getByTestId(`pipeline-note-author-${F.oppId}`);
    await expect(modalAuthor).toContainText(F.name);
    await modal.getByTestId(`pipeline-note-text-${F.oppId}`).fill(`${NOTE_TEXT} (modal)`);
    await expect(modalAdd).toBeEnabled();
    await page.screenshot({ path: `${SHOTS}/02-modal-add-enabled-after-members.png`, fullPage: true });
    await modalAdd.click();
    await expect(modal.getByText(`${NOTE_TEXT} (modal)`)).toBeVisible({ timeout: 20_000 });
  } finally {
    release();
  }
});

test('a member-list load error shows a message and a retry on the card and in the modal', async ({ page }) => {
  await signInAs(page, {
    id: F.userId,
    email: F.email,
    name: F.name,
    role: 'TENANT_OWNER',
    tenantId: F.tenantId,
  });

  // Every Server Action POST fails while `failing` is true: the mount-time member load rejects.
  let failing = true;
  await page.route('**/*', async (route: Route) => {
    const req = route.request();
    if (req.method() !== 'POST' || !req.headers()['next-action']) return route.continue();
    if (failing) {
      return route.fulfill({ status: 500, contentType: 'text/plain', body: 'NG-475 e2e: members load failed' });
    }
    return route.continue();
  });

  await page.goto(BOARD_URL);

  const card = page.getByTestId(`pipeline-card-${F.oppId}`);
  await expect(card).toBeVisible();
  const cardHeading = card.getByRole('heading', { name: F.oppTitle });
  await expectHydrated(cardHeading);
  await cardHeading.click();

  const cardAuthor = card.getByTestId(`pipeline-note-author-${F.oppId}`);
  const cardAdd = card.getByTestId(`pipeline-note-add-${F.oppId}`);
  const cardNoteBox = card.getByTestId(`pipeline-note-text-${F.oppId}`);
  const cardError = card.getByTestId(`pipeline-note-author-error-${F.oppId}`);

  // The load failed: the author row must stop saying "Yükleniyor…" and name the failure instead.
  await expect(cardError).toBeVisible({ timeout: 20_000 });
  await expect(cardError).toContainText('Üye listesi yüklenemedi');
  await expect(cardAuthor).not.toContainText('Yükleniyor');

  // "Ekle" stays passive with a non-empty draft, and its reason is linked from the button.
  // A text of its own: the first test in this file already posted NOTE_TEXT to this opportunity.
  await cardNoteBox.fill(ERROR_NOTE_TEXT);
  await expect(cardAdd).toBeDisabled();
  const cardErrorId = await cardError.getAttribute('id');
  expect(cardErrorId).toBeTruthy();
  await expect(cardAdd).toHaveAttribute('aria-describedby', cardErrorId!);

  // Enter does not post the note while the member list is missing: the draft stays, nothing is added.
  await cardNoteBox.press('Enter');
  await expect(cardNoteBox).toHaveValue(ERROR_NOTE_TEXT);
  await expect(card.getByText(ERROR_NOTE_TEXT, { exact: true })).toHaveCount(0);

  // The modal shows the same error, with its own retry.
  const modal = page.getByTestId(`pipeline-modal-${F.oppId}`);
  if (!(await modal.isVisible())) {
    await page.getByTestId(`pipeline-card-expand-modal-${F.oppId}`).first().click();
  }
  await expect(modal).toBeVisible();
  await expect(modal.getByTestId(`pipeline-note-author-error-${F.oppId}`)).toContainText('Üye listesi yüklenemedi');
  await expect(modal.getByTestId(`pipeline-note-add-${F.oppId}`)).toBeDisabled();
  await page.screenshot({ path: `${SHOTS}/03-members-load-error-with-retry.png`, fullPage: true });

  // Retry from the modal: the load now succeeds and the button becomes pressable.
  failing = false;
  await modal.getByTestId(`pipeline-note-author-retry-${F.oppId}`).click();
  await expect(modal.getByTestId(`pipeline-note-author-error-${F.oppId}`)).toHaveCount(0, { timeout: 20_000 });
  await expect(modal.getByTestId(`pipeline-note-author-${F.oppId}`)).toContainText(F.name);
  await modal.getByTestId(`pipeline-note-text-${F.oppId}`).fill(`${NOTE_TEXT} (retry)`);
  await expect(modal.getByTestId(`pipeline-note-add-${F.oppId}`)).toBeEnabled();
});
