import { test, expect, type Page } from '@playwright/test';

import { prisma } from '../../src/lib/db';
import { shotsDir } from './fixtures/shots';
import { expectHydrated } from './fixtures/hydration';
import { signInAs } from './fixtures/session';

/**
 * NG-590 — the full-window opportunity detail modal on the pipeline board, keyboard and focus contract.
 *
 * The modal is a positioned dialog <div> (role=dialog, aria-modal, named by its title). Focus moves into it on
 * open, Tab and Shift+Tab wrap inside it, Escape closes it, and focus returns to the element that opened it.
 * Every step is a real key press or click; nothing is asserted from markup alone.
 */

const SHOTS = shotsDir('NG-590-evidence');
const PHASE = process.env.NG590_SHOT_PHASE === 'before' ? 'before' : 'after';

const F = {
  tenantId: 'ng590-e2e-tenant',
  workspaceId: 'ng590-e2e-workspace',
  slug: 'ng590-e2e',
  userId: 'ng590-e2e-user',
  email: 'ng590-e2e@fabrika.test',
  name: 'NG-590 Owner',
} as const;

const LOCALES = ['tr', 'en'] as const;
const VIEWPORTS = [
  { width: 390, height: 844 },
  { width: 768, height: 1024 },
  { width: 1440, height: 900 },
] as const;

const OPP_TITLE = 'NG-590 detail modal fixture';

async function seed() {
  await prisma.opportunity.deleteMany({ where: { tenantId: F.tenantId } });
  await prisma.membership.deleteMany({ where: { tenantId: F.tenantId } });
  await prisma.moduleState.deleteMany({ where: { tenantId: F.tenantId } });
  await prisma.workspace.deleteMany({ where: { id: F.workspaceId } });
  await prisma.tenant.deleteMany({ where: { id: F.tenantId } });

  await prisma.tenant.create({
    data: { id: F.tenantId, name: 'NG-590 e2e', slug: F.slug, country: 'TR', kind: 'ORGANIZATION' },
  });
  await prisma.workspace.create({ data: { id: F.workspaceId, tenantId: F.tenantId, name: 'NG-590', slug: F.slug } });
  await prisma.user.upsert({
    where: { id: F.userId },
    update: { email: F.email, name: F.name },
    create: { id: F.userId, email: F.email, name: F.name, locale: 'tr' },
  });
  await prisma.membership.create({
    data: { userId: F.userId, tenantId: F.tenantId, role: 'TENANT_OWNER', workspaceIds: [F.workspaceId] },
  });
  await prisma.moduleState.create({
    data: { tenantId: F.tenantId, moduleId: 'M5', status: 'ON', changedBy: 'ng590-e2e' },
  });
  await prisma.opportunity.create({
    data: { tenantId: F.tenantId, workspaceId: F.workspaceId, title: OPP_TITLE, stage: 'G0' },
  });
}

test.beforeAll(seed);

test.afterAll(async () => {
  await prisma.opportunity.deleteMany({ where: { tenantId: F.tenantId } });
  await prisma.membership.deleteMany({ where: { tenantId: F.tenantId } });
  await prisma.moduleState.deleteMany({ where: { tenantId: F.tenantId } });
  await prisma.user.deleteMany({ where: { id: F.userId } });
  await prisma.workspace.deleteMany({ where: { id: F.workspaceId } });
  await prisma.tenant.deleteMany({ where: { id: F.tenantId } });
  await prisma.$disconnect();
});

async function openBoard(page: Page, locale: (typeof LOCALES)[number], width = 1280) {
  await page.setViewportSize({ width, height: 900 });
  await signInAs(page, { id: F.userId, email: F.email, name: F.name, role: 'TENANT_OWNER', tenantId: F.tenantId });
  await page.goto(`/${locale}/${F.slug}/pipeline`);
  await expect(page.getByTestId('pipeline-board')).toBeVisible({ timeout: 30_000 });
  const card = await prisma.opportunity.findFirstOrThrow({ where: { tenantId: F.tenantId, title: OPP_TITLE } });
  const expand = page.getByTestId(`pipeline-card-expand-modal-${card.id}`);
  await expectHydrated(expand);
  return { id: card.id, expand, modal: page.getByTestId(`pipeline-modal-${card.id}`) };
}

/** True when the focused element sits inside the open detail modal. */
async function focusInsideModal(page: Page, modalTestId: string): Promise<boolean> {
  return page.evaluate((testId) => {
    const el = document.activeElement;
    return !!el && el.closest(`[data-testid="${testId}"]`) !== null;
  }, modalTestId);
}

for (const locale of LOCALES) {
  test.describe(`${locale}`, () => {
    test('keyboard opens the modal, focus trap holds, Escape closes and focus returns to the opener', async ({
      page,
    }) => {
      const { id, expand, modal } = await openBoard(page, locale);
      const testId = `pipeline-modal-${id}`;

      // Open with the keyboard: focus the expand button on the card and press Enter.
      await expand.focus();
      await page.keyboard.press('Enter');

      const dialog = page.getByRole('dialog', { name: OPP_TITLE });
      await expect(dialog).toBeVisible({ timeout: 30_000 });
      await expect(dialog).toHaveAttribute('aria-modal', 'true');
      // Focus moves into the dialog on open: the first control, the close button.
      await expect(page.getByTestId(`pipeline-modal-close-${id}`)).toBeFocused();

      // Focus trap: many Tab presses must never leave the modal.
      for (let i = 0; i < 25; i++) {
        await page.keyboard.press('Tab');
        expect(await focusInsideModal(page, testId), `Tab #${i + 1} stays inside the modal`).toBe(true);
      }
      // Shift+Tab from the first control wraps to the last one, still inside.
      await page.getByTestId(`pipeline-modal-close-${id}`).focus();
      await page.keyboard.press('Shift+Tab');
      expect(await focusInsideModal(page, testId), 'Shift+Tab from the first control stays inside').toBe(true);

      await page.screenshot({ path: `${SHOTS}/${PHASE}-${locale}-modal-open-1440.png` });

      // Escape closes the modal and focus goes back to the expand button that opened it.
      await page.keyboard.press('Escape');
      await expect(modal).toBeHidden({ timeout: 10_000 });
      await expect(expand).toBeFocused();
    });

    test('a mouse-opened modal returns focus to the card expand button on Escape', async ({ page }) => {
      const { id, expand, modal } = await openBoard(page, locale);
      const testId = `pipeline-modal-${id}`;

      // Clicking the title is not a focusable opener, so focus would otherwise be lost on <body>.
      await page.getByText(OPP_TITLE, { exact: true }).first().click();
      await expect(modal).toBeVisible({ timeout: 30_000 });
      await expect(page.getByTestId(`pipeline-modal-close-${id}`)).toBeFocused();
      expect(await focusInsideModal(page, testId)).toBe(true);

      await page.keyboard.press('Escape');
      await expect(modal).toBeHidden({ timeout: 10_000 });
      await expect(expand).toBeFocused();
    });

    test('the close button closes the modal and focus returns to the expand button', async ({ page }) => {
      const { id, expand, modal } = await openBoard(page, locale);

      await expand.click();
      await expect(modal).toBeVisible({ timeout: 30_000 });
      await page.getByTestId(`pipeline-modal-close-${id}`).click();

      await expect(modal).toBeHidden({ timeout: 10_000 });
      await expect(expand).toBeFocused();
    });
  });
}

for (const width of VIEWPORTS.map((v) => v.width)) {
  test(`screenshot at ${width}px (${PHASE})`, async ({ page }) => {
    const { expand, modal } = await openBoard(page, 'tr', width);
    await expand.click();
    await expect(modal).toBeVisible({ timeout: 30_000 });
    await page.screenshot({ path: `${SHOTS}/${PHASE}-tr-modal-open-${width}.png` });
  });
}
