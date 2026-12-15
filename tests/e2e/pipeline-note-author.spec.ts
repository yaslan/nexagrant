import { test, expect } from '@playwright/test';

import { prisma } from '../../src/lib/db';
import { shotsDir } from './fixtures/shots';
import { expectHydrated } from './fixtures/hydration';
import { signInAs } from './fixtures/session';

/**
 * Posting a note from a pipeline card, in a real browser (TASK-MTVPOR2CMV1RT, then
 * TASK-NG-450).
 *
 * TASK-NG-450: the author is the signed-in user. The author picker is gone; the card shows
 * the signed-in user's name read-only, and the server writes the note under that same user.
 * This run proves, against Chromium and Postgres, that the name shown is the session user's,
 * that the posted note carries it, and that the draft box is cleared.
 *
 * Two members are seeded with the first one signed in, so "the author is the session user"
 * is distinguishable from "the author is the second member" or "the first member by default".
 *
 * The fixture is created and removed here rather than in `scripts/`: that
 * directory belongs to another agent's slice in this tree.
 */
const SHOTS = shotsDir('NG-450-screenshots');

const F = {
  tenantId: 'nuia-note-e2e-tenant',
  workspaceId: 'nuia-note-e2e-workspace',
  workspaceSlug: 'nuia-note-e2e',
  oppId: 'nuia-note-e2e-opportunity',
  oppTitle: 'NUIA Note E2E — kart notu',
  // `getWorkspaceMembers` orders by membership createdAt asc.
  firstUserId: 'nuia-note-e2e-user-1',
  firstEmail: 'nuia-note-e2e-1@fabrika.test',
  firstName: 'Ada Birinci',
  secondUserId: 'nuia-note-e2e-user-2',
  secondEmail: 'nuia-note-e2e-2@fabrika.test',
  secondName: 'Bora Ikinci',
} as const;

const BOARD_URL = `/tr/${F.workspaceSlug}/pipeline`;
const NOTE_TEXT = 'NUIA regresyon notu — yazar oturumdaki kullanıcı';

test.beforeAll(async () => {
  await prisma.tenant.upsert({
    where: { id: F.tenantId },
    update: {},
    create: { id: F.tenantId, name: 'NUIA Note E2E', slug: F.tenantId, country: 'TR', orgType: 'SME' },
  });
  await prisma.workspace.upsert({
    where: { id: F.workspaceId },
    update: {},
    create: { id: F.workspaceId, tenantId: F.tenantId, name: 'NUIA Note E2E', slug: F.workspaceSlug },
  });
  // M5 owns the pipeline board; the gate reads the tenant's own ModuleState row.
  await prisma.moduleState.upsert({
    where: { tenantId_moduleId: { tenantId: F.tenantId, moduleId: 'M5' } },
    update: { status: 'ON' },
    create: { tenantId: F.tenantId, moduleId: 'M5', status: 'ON', changedBy: 'NG-450 e2e' },
  });

  for (const [i, u] of [
    { id: F.firstUserId, email: F.firstEmail, name: F.firstName },
    { id: F.secondUserId, email: F.secondEmail, name: F.secondName },
  ].entries()) {
    await prisma.user.upsert({
      where: { id: u.id },
      update: { email: u.email, name: u.name },
      create: { id: u.id, email: u.email, name: u.name, locale: 'tr' },
    });
    await prisma.membership.upsert({
      where: { tenantId_userId: { tenantId: F.tenantId, userId: u.id } },
      update: { role: 'TENANT_OWNER', workspaceIds: [F.workspaceId] },
      // Fixed, ordered createdAt: the member list is ordered by it.
      create: {
        userId: u.id,
        tenantId: F.tenantId,
        role: 'TENANT_OWNER',
        workspaceIds: [F.workspaceId],
        createdAt: new Date(Date.UTC(2026, 0, 1, 0, i)),
      },
    });
  }

  await prisma.opportunity.upsert({
    where: { id: F.oppId },
    update: { deletedAt: null },
    create: {
      id: F.oppId,
      tenantId: F.tenantId,
      workspaceId: F.workspaceId,
      title: F.oppTitle,
      stage: 'G0',
      ownerId: F.firstUserId,
    },
  });
});

test.afterAll(async () => {
  await prisma.opportunity.deleteMany({ where: { id: F.oppId } });
  await prisma.membership.deleteMany({ where: { tenantId: F.tenantId } });
  await prisma.user.deleteMany({ where: { id: { in: [F.firstUserId, F.secondUserId] } } });
  await prisma.moduleState.deleteMany({ where: { tenantId: F.tenantId } });
  await prisma.workspace.deleteMany({ where: { id: F.workspaceId } });
  await prisma.tenant.deleteMany({ where: { id: F.tenantId } });
  await prisma.$disconnect();
});

test('a note is written under the signed-in user and the draft is cleared', async ({ page }) => {
  // Sign in with JWT fixture pattern
  await signInAs(page, {
    id: F.firstUserId,
    email: F.firstEmail,
    name: F.firstName,
    role: 'TENANT_OWNER',
    tenantId: F.tenantId,
  });
  await page.goto(BOARD_URL);

  const card = page.getByTestId(`pipeline-card-${F.oppId}`);
  await expect(card).toBeVisible();

  // Expand the card to reach the note box — once React has attached the handler.
  const cardHeading = card.getByRole('heading', { name: F.oppTitle });
  await expectHydrated(cardHeading);
  await cardHeading.click();

  // Addressed by test id, not by position: an expanded card also carries the
  // "Atanan" owner select, and that one comes first in the DOM.
  const authorLabel = page.getByTestId(`pipeline-note-author-${F.oppId}`);
  const noteBox = page.getByTestId(`pipeline-note-text-${F.oppId}`);
  const addButton = page.getByTestId(`pipeline-note-add-${F.oppId}`);

  // The author is the signed-in user, shown read-only, once the member list has arrived.
  await expect(authorLabel).toContainText(F.firstName, { timeout: 20_000 });
  await expect(authorLabel.locator('select')).toHaveCount(0);

  await noteBox.fill(NOTE_TEXT);
  await page.screenshot({ path: `${SHOTS}/01-note-drafted.png`, fullPage: true });

  await addButton.click();

  // The note is on the card...
  await expect(card.getByText(NOTE_TEXT)).toBeVisible({ timeout: 20_000 });
  // ...the draft box was cleared...
  await expect(noteBox).toHaveValue('');
  // ...and the author label still names the signed-in user.
  await expect(authorLabel).toContainText(F.firstName);
  await page.screenshot({ path: `${SHOTS}/02-note-posted-author-session.png`, fullPage: true });

  // The posted note carries the session user's name, and not the other member's.
  // (The stored row and its persistence across a reload are checked in
  // pipeline-note-persist.spec.ts, NG-455.)
  const postedNote = page.getByTestId(`pipeline-note-item-${F.oppId}`);
  await expect(postedNote).toHaveCount(1);
  await expect(postedNote).toContainText(NOTE_TEXT);
  await expect(postedNote).toContainText(F.firstName);
  await expect(postedNote).not.toContainText(F.secondName);
});

// TASK-NG-469: the card's "Not yazarı" label must name the signed-in user even when the
// opportunity belongs to someone else. The card loop used to shadow the session `currentMember`
// with the owner, so this label showed the owner's name instead.
test('the author label names the signed-in user when another member owns the opportunity', async ({ page }) => {
  await prisma.opportunity.update({ where: { id: F.oppId }, data: { ownerId: F.secondUserId } });
  try {
    await signInAs(page, {
      id: F.firstUserId,
      email: F.firstEmail,
      name: F.firstName,
      role: 'TENANT_OWNER',
      tenantId: F.tenantId,
    });
    await page.goto(BOARD_URL);

    const card = page.getByTestId(`pipeline-card-${F.oppId}`);
    await expect(card).toBeVisible();
    const cardHeading = card.getByRole('heading', { name: F.oppTitle });
    await expectHydrated(cardHeading);
    await cardHeading.click();

    const authorLabel = page.getByTestId(`pipeline-note-author-${F.oppId}`);
    await expect(authorLabel).toContainText(F.firstName, { timeout: 20_000 });
    await expect(authorLabel).not.toContainText(F.secondName);
  } finally {
    await prisma.opportunity.update({ where: { id: F.oppId }, data: { ownerId: F.firstUserId } });
  }
});
