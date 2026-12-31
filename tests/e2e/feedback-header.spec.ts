import { test, expect, type Page } from '@playwright/test';

import { shotsDir } from './fixtures/shots';
import { expectHydrated } from './fixtures/hydration';
import { seedIdentity, signInAs, cleanupIdentity } from './fixtures/session';
import { ownerTx } from './helpers/owner-db';
import { requireId } from '../helpers/teardown-guard';

/**
 * NG-693 — the feedback entry point lives in the top bar, not in a fixed corner.
 *
 * The old `fixed bottom-5 right-5` button sat over the content: measured on the
 * M0 call-fit screen, it covered text at 360 px and at 1440 px.
 * These tests check the trigger in the real header at each width, that nothing
 * in <main> is covered by it, the keyboard round trip (open, Escape, focus back),
 * and that a submitted report reaches the admin list.
 */

const SHOTS = shotsDir('NG-693-screenshots');

const WS = { id: 'e2e-ng693-ws', slug: 'e2e-ng693-ws', name: 'NG-693 e2e workspace' };
const OWNER = {
  userId: 'e2e-ng693-owner',
  email: 'ng693.owner@e2e.fabrika.test',
  name: 'NG-693 Owner',
  role: 'TENANT_OWNER' as const,
  tenantId: 'demo-tenant',
  workspaceIds: [WS.id],
};
const ADMIN = {
  userId: 'e2e-ng693-admin',
  email: 'ng693.admin@e2e.fabrika.test',
  name: 'NG-693 Admin',
  role: 'TENANT_OWNER' as const,
  tenantId: 'demo-tenant',
  isPlatformAdmin: true,
};

/** A 1x1 PNG, so the screenshot field is exercised with a real image. */
const PNG_1X1 = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==',
  'base64',
);

const WIDTHS = [360, 390, 768, 1440] as const;
const LOCALES = [
  { locale: 'tr', path: (ws: string) => `/tr/${ws}/bildirimler`, aria: 'Geri bildirim formunu aç' },
  { locale: 'en', path: (ws: string) => `/en/${ws}/notifications`, aria: 'Open the feedback form' },
] as const;

const TRIGGER = '[data-testid="feedback-open"]';

test.describe.configure({ mode: 'serial' });

/** The title of the one report this file submits; afterAll removes exactly that row. */
let submittedTitle: string | null = null;

test.beforeAll(async () => {
  await seedIdentity(OWNER, WS);
  await seedIdentity(ADMIN);
});

test.afterAll(async () => {
  // The demo tenant is shared: remove only the report this file submitted, by its exact title.
  if (submittedTitle !== null) {
    const title = requireId(submittedTitle, 'feedback title');
    await ownerTx((tx) => tx.feedback.deleteMany({ where: { tenantId: OWNER.tenantId, title } }));
  }
  await cleanupIdentity([OWNER.userId, ADMIN.userId]);
});

async function visibleTrigger(page: Page) {
  return page.locator(TRIGGER).filter({ visible: true });
}

/** Boxes of every visible interactive element inside <main>, for the overlap check. */
async function mainControlBoxes(page: Page) {
  return page.evaluate(() => {
    const main = document.querySelector('main');
    if (!main) return [] as { x: number; y: number; w: number; h: number; label: string }[];
    return Array.from(main.querySelectorAll('a, button, input, select, textarea, [role="button"]'))
      .filter((el) => {
        const r = el.getBoundingClientRect();
        const style = getComputedStyle(el);
        return r.width > 0 && r.height > 0 && style.visibility !== 'hidden' && style.display !== 'none';
      })
      .map((el) => {
        const r = el.getBoundingClientRect();
        return { x: r.x, y: r.y, w: r.width, h: r.height, label: (el.textContent || el.getAttribute('aria-label') || '').trim().slice(0, 40) };
      });
  });
}

for (const width of WIDTHS) {
  for (const { locale, path, aria } of LOCALES) {
    test(`trigger in the top bar, ${locale} at ${width}px`, async ({ page }) => {
      await page.setViewportSize({ width, height: width < 768 ? 800 : 900 });
      await signInAs(page, { id: OWNER.userId, email: OWNER.email, name: OWNER.name, tenantId: OWNER.tenantId, role: OWNER.role });
      await page.goto(path(WS.slug));
      const trigger = await visibleTrigger(page);
      await expectHydrated(trigger);

      // Exactly one control is visible, and it carries the localized accessible name.
      await expect(trigger).toHaveCount(1);
      await expect(trigger).toHaveAttribute('aria-label', aria);
      await expect(page.getByRole('button', { name: aria })).toBeVisible();

      // Hit target is at least 44x44 CSS px.
      const box = await trigger.boundingBox();
      expect(box, 'trigger has a box').not.toBeNull();
      expect(box!.width).toBeGreaterThanOrEqual(44);
      expect(box!.height).toBeGreaterThanOrEqual(44);

      // It sits in the header row, above <main>, so nothing scrolls under it.
      const mainBox = await page.locator('main').boundingBox();
      expect(mainBox).not.toBeNull();
      expect(box!.y + box!.height).toBeLessThanOrEqual(mainBox!.y);

      // The header does not overflow the viewport at this width.
      const overflow = await page.evaluate(() => {
        const h = Array.from(document.querySelectorAll('header')).find((el) => el.getBoundingClientRect().width > 0);
        return h ? h.scrollWidth - h.clientWidth : 0;
      });
      expect(overflow).toBeLessThanOrEqual(0);

      // Content overlap: no visible control in <main> intersects the trigger.
      const b = box!;
      const hits = (await mainControlBoxes(page)).filter(
        (c) => c.x < b.x + b.width && c.x + c.w > b.x && c.y < b.y + b.height && c.y + c.h > b.y,
      );
      expect(hits, `controls under the trigger: ${JSON.stringify(hits)}`).toHaveLength(0);

      await page.screenshot({ path: `${SHOTS}/${locale}-${width}-shell.png` });
    });
  }
}

test('keyboard: open with Enter, Escape closes, focus returns to the trigger', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 800 });
  await signInAs(page, { id: OWNER.userId, email: OWNER.email, name: OWNER.name, tenantId: OWNER.tenantId, role: OWNER.role });
  await page.goto(LOCALES[0].path(WS.slug));
  const trigger = await visibleTrigger(page);
  await expectHydrated(trigger);

  await trigger.focus();
  await page.keyboard.press('Enter');
  const dialog = page.getByTestId('feedback-dialog');
  await expect(dialog).toBeVisible();
  await expect(page.locator('#feedback-category')).toBeFocused();
  await page.screenshot({ path: `${SHOTS}/tr-390-dialog-open.png` });

  await page.keyboard.press('Escape');
  await expect(dialog).toHaveCount(0);
  await expect(trigger).toBeFocused();
});

test('keyboard: focus lands on the visible trigger when the header changes while the dialog is open', async ({ page }) => {
  // Turning a phone sideways can cross the md breakpoint: the mobile trigger that opened the dialog is then hidden.
  await page.setViewportSize({ width: 390, height: 800 });
  await signInAs(page, { id: OWNER.userId, email: OWNER.email, name: OWNER.name, tenantId: OWNER.tenantId, role: OWNER.role });
  await page.goto(LOCALES[0].path(WS.slug));
  const trigger = await visibleTrigger(page);
  await expectHydrated(trigger);

  await trigger.focus();
  await page.keyboard.press('Enter');
  const dialog = page.getByTestId('feedback-dialog');
  await expect(dialog).toBeVisible();

  await page.setViewportSize({ width: 1024, height: 800 });
  await expect(page.locator(TRIGGER).last()).toBeVisible();
  await expect(dialog).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(dialog).toHaveCount(0);
  await expect(trigger).toHaveCount(1);
  await expect(trigger).toBeFocused();
});

test('submit with a screenshot, then the report is in the admin list', async ({ page, browser }) => {
  const title = `NG-693 e2e ${Date.now()}`;
  submittedTitle = title;
  await page.setViewportSize({ width: 360, height: 800 });
  await signInAs(page, { id: OWNER.userId, email: OWNER.email, name: OWNER.name, tenantId: OWNER.tenantId, role: OWNER.role });
  await page.goto(LOCALES[0].path(WS.slug));
  const trigger = await visibleTrigger(page);
  await expectHydrated(trigger);

  await trigger.click();
  await page.locator('#feedback-title').fill(title);
  await page.locator('#feedback-body').fill('Geri bildirim düğmesi üst çubukta; uçtan uca gönderim testi.');
  await page.locator('#feedback-screenshot').setInputFiles({ name: 'ng693.png', mimeType: 'image/png', buffer: PNG_1X1 });
  await page.getByTestId('feedback-submit').click();
  await expect(page.getByTestId('feedback-success')).toBeVisible({ timeout: 15_000 });
  await page.screenshot({ path: `${SHOTS}/tr-360-submitted.png` });

  const adminContext = await browser.newContext();
  const adminPage = await adminContext.newPage();
  try {
    await signInAs(adminPage, { id: ADMIN.userId, email: ADMIN.email, name: ADMIN.name, tenantId: ADMIN.tenantId, role: ADMIN.role, isPlatformAdmin: true });
    await adminPage.goto('/tr/admin/feedback');
    await expect(adminPage.getByText(title)).toBeVisible({ timeout: 30_000 });
    await adminPage.screenshot({ path: `${SHOTS}/admin-feedback-list.png`, fullPage: true });
  } finally {
    await adminContext.close();
  }
});
