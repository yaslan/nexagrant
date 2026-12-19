import { test, expect, type Page } from '@playwright/test';

import { prisma } from '../../src/lib/db';
import { shotsDir } from './fixtures/shots';
import { expectHydrated } from './fixtures/hydration';
import { signInAs } from './fixtures/session';
import trMessages from '../../messages/tr.json';
import enMessages from '../../messages/en.json';

/**
 * NG-586 — the "new funding opportunity" modal on the pipeline board, keyboard and screen-reader contract.
 *
 * The modal is a native <dialog> opened with showModal(): role=dialog + aria-modal, the heading names
 * it, focus goes to the title field on open, Tab stays inside it, Escape closes it, and focus returns
 * to the button that opened it. Every step is a real key press; nothing is asserted from markup alone.
 */

const SHOTS = shotsDir('NG-586-evidence');

const F = {
  tenantId: 'ng586-e2e-tenant',
  workspaceId: 'ng586-e2e-workspace',
  slug: 'ng586-e2e',
  userId: 'ng586-e2e-user',
  email: 'ng586-e2e@fabrika.test',
  name: 'NG-586 Owner',
} as const;

const LOCALES = ['tr', 'en'] as const;

async function seed() {
  await prisma.opportunity.deleteMany({ where: { tenantId: F.tenantId } });
  await prisma.membership.deleteMany({ where: { tenantId: F.tenantId } });
  await prisma.moduleState.deleteMany({ where: { tenantId: F.tenantId } });
  await prisma.workspace.deleteMany({ where: { id: F.workspaceId } });
  await prisma.tenant.deleteMany({ where: { id: F.tenantId } });

  await prisma.tenant.create({
    data: { id: F.tenantId, name: 'NG-586 e2e', slug: F.slug, country: 'TR', kind: 'ORGANIZATION' },
  });
  await prisma.workspace.create({ data: { id: F.workspaceId, tenantId: F.tenantId, name: 'NG-586', slug: F.slug } });
  await prisma.user.upsert({
    where: { id: F.userId },
    update: { email: F.email, name: F.name },
    create: { id: F.userId, email: F.email, name: F.name, locale: 'tr' },
  });
  await prisma.membership.create({
    data: { userId: F.userId, tenantId: F.tenantId, role: 'TENANT_OWNER', workspaceIds: [F.workspaceId] },
  });
  await prisma.moduleState.create({
    data: { tenantId: F.tenantId, moduleId: 'M5', status: 'ON', changedBy: 'ng586-e2e' },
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

async function openBoard(page: Page, locale: (typeof LOCALES)[number]) {
  await page.setViewportSize({ width: 1280, height: 800 });
  await signInAs(page, { id: F.userId, email: F.email, name: F.name, role: 'TENANT_OWNER', tenantId: F.tenantId });
  await page.goto(`/${locale}/${F.slug}/pipeline`);
  await expect(page.getByTestId('pipeline-board')).toBeVisible({ timeout: 30_000 });
  const add = page.getByTestId('pipeline-add-G0');
  await expectHydrated(add);
  return add;
}

/** True when the focused element sits inside the open create dialog. */
async function focusInsideDialog(page: Page): Promise<boolean> {
  return page.evaluate(() => {
    const el = document.activeElement;
    return !!el && el.closest('dialog[aria-modal="true"]') !== null;
  });
}

for (const locale of LOCALES) {
  const T = (locale === 'tr' ? trMessages : enMessages).pipeline.board;

  test.describe(`${locale}`, () => {
    test('keyboard opens the dialog, focus trap holds, submit saves, focus returns to the opener', async ({ page }) => {
      const add = await openBoard(page, locale);
      const title = `NG-586 ${locale} keyboard opportunity`;

      // Open with the keyboard: focus the trigger and press Enter.
      await add.focus();
      await page.keyboard.press('Enter');

      const dialog = page.getByRole('dialog', { name: T.modalTitle });
      await expect(dialog).toBeVisible({ timeout: 30_000 });
      await expect(dialog).toHaveAttribute('aria-modal', 'true');
      await expect(page.getByTestId('pipeline-create-title')).toBeFocused();
      // The visible label is bound to the field, so a screen reader announces the name, not only the placeholder.
      await expect(page.getByLabel(T.titleLabel)).toHaveAttribute('data-testid', 'pipeline-create-title');

      // Screenshot of the open dialog (after state) for the report.
      await page.screenshot({ path: `${SHOTS}/${locale}-dialog-open.png` });

      // Focus trap: many Tab presses must never leave the dialog.
      for (let i = 0; i < 25; i++) {
        await page.keyboard.press('Tab');
        expect(await focusInsideDialog(page), `Tab #${i + 1} stays inside the dialog`).toBe(true);
      }
      // And Shift+Tab backwards from the first field wraps inside too.
      await page.getByTestId('pipeline-create-title').focus();
      await page.keyboard.press('Shift+Tab');
      expect(await focusInsideDialog(page), 'Shift+Tab from the first field stays inside').toBe(true);

      // Fill the title by keyboard and submit with Enter from the field.
      await page.getByTestId('pipeline-create-title').focus();
      await page.keyboard.type(title);
      await page.keyboard.press('Enter');

      await expect(dialog).toBeHidden({ timeout: 30_000 });
      await expect(add).toBeFocused();

      const saved = await prisma.opportunity.findFirst({ where: { tenantId: F.tenantId, title } });
      expect(saved, 'opportunity row written from the keyboard flow').not.toBeNull();
    });

    test('Escape closes without saving and returns focus to the opener', async ({ page }) => {
      const add = await openBoard(page, locale);
      const title = `NG-586 ${locale} escape must not save`;

      await add.focus();
      await page.keyboard.press('Enter');

      const dialog = page.getByRole('dialog', { name: T.modalTitle });
      await expect(dialog).toBeVisible({ timeout: 30_000 });

      await page.getByTestId('pipeline-create-title').focus();
      await page.keyboard.type(title);
      await page.keyboard.press('Escape');

      await expect(dialog).toBeHidden({ timeout: 10_000 });
      await expect(add).toBeFocused();
      // The form is unmounted while closed.
      await expect(page.getByTestId('pipeline-create-form')).toHaveCount(0);

      const saved = await prisma.opportunity.findFirst({ where: { tenantId: F.tenantId, title } });
      expect(saved, 'Escape must not write a row').toBeNull();

      // Reopen after Escape: the dialog works again from the same trigger.
      await add.focus();
      await page.keyboard.press('Enter');
      await expect(dialog).toBeVisible({ timeout: 30_000 });
      await expect(page.getByTestId('pipeline-create-title')).toBeFocused();
    });

    test('the close button is named and closes the dialog, focus returns to the opener', async ({ page }) => {
      const add = await openBoard(page, locale);

      await add.click();
      const dialog = page.getByRole('dialog', { name: T.modalTitle });
      await expect(dialog).toBeVisible({ timeout: 30_000 });

      const close = dialog.getByRole('button', { name: T.closeCreate, exact: true });
      await expect(close).toBeVisible();
      await close.click();

      await expect(dialog).toBeHidden({ timeout: 10_000 });
      await expect(add).toBeFocused();
    });
  });
}
