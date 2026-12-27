import { test, expect, type Page } from '@playwright/test';
import { encode } from 'next-auth/jwt';
import { shotsDir } from './fixtures/shots';
import { e2eAuthSecret } from './fixtures/auth-secret';

/**
 * NG-10 (FE-1.6) admin console: the platform user list, the success-metrics panel
 * that waits for BE-18, the labelled tenant picker on the module console, and a
 * real module-state flip. Sessions are minted for seeded users, the same way the
 * other admin specs do it, so the jwt callback re-reads role and tenant.
 */

const SHOTS = shotsDir('NG-10-screenshots');
const COOKIE_NAME = 'authjs.session-token';
const SECRET = e2eAuthSecret();

const ADMIN = {
  sub: 'demo-user-superadmin',
  id: 'demo-user-superadmin',
  name: 'Platform Admin',
  email: 'admin@example.com',
  tenantId: 'demo-tenant',
  role: 'SUPER_ADMIN',
  isPlatformAdmin: true,
};

const MEMBER = {
  sub: 'demo-user-alice',
  id: 'demo-user-alice',
  name: 'Alice',
  email: 'alice@fabrika.test',
  tenantId: 'demo-tenant',
  role: 'PIPELINE_MANAGER',
};

async function token(claims: Record<string, unknown>): Promise<string> {
  return encode({ token: claims, secret: SECRET, salt: COOKIE_NAME, maxAge: 60 * 60 });
}

async function signIn(page: Page, baseURL: string, claims: Record<string, unknown>) {
  await page.context().addCookies([{ name: COOKIE_NAME, value: await token(claims), url: baseURL }]);
  await page.addInitScript(() => {
    window.localStorage.setItem(
      'fabrika_cookie_consent',
      JSON.stringify({ necessary: true, analytics: true, marketing: true, time: new Date(Date.now() - 60_000).toISOString(), version: 'draft-2026-11-18' }),
    );
  });
}

test.describe('NG-10 admin console (FE-1.6)', () => {
  test('a platform admin reads the user list (tr) and the sidebar links to it', async ({ page, baseURL }) => {
    await signIn(page, baseURL as string, ADMIN);

    // Search by the admin's e-mail, not the first page: the list is newest-first, 50 rows a page,
    // so on a reused database any 50 newer accounts push the seeded admin off page 1 (NG-610).
    await page.goto(`/tr/admin/users?q=${encodeURIComponent(ADMIN.email)}`);
    await expect(page.getByRole('heading', { level: 1, name: 'Kullanıcılar' })).toBeVisible();
    // Real row from the database: the seeded superadmin is found by its e-mail.
    await expect(page.getByRole('cell', { name: ADMIN.email, exact: true })).toBeVisible();
    await page.screenshot({ path: `${SHOTS}/01-users-tr.png`, fullPage: true });

    await page.goto('/tr/admin/modules');
    await page.getByRole('link', { name: /Kullanıcılar/ }).first().click();
    await expect(page).toHaveURL(/\/tr\/admin\/users$/);
  });

  test('the success-metrics panel waits for BE-18 and shows no figure', async ({ page, baseURL }) => {
    await signIn(page, baseURL as string, ADMIN);

    await page.goto('/en/admin/metrics');
    await expect(page.getByRole('heading', { level: 1, name: 'Success Metrics' })).toBeVisible();
    await expect(page.getByRole('status')).toContainText('Waiting for BE-18');

    // Every metric cell is the empty marker, never a number.
    const values = page.getByRole('table').locator('tbody td:nth-child(2)');
    await expect(values).toHaveCount(3);
    for (let i = 0; i < 3; i++) {
      await expect(values.nth(i)).toHaveText('—');
    }
    await page.screenshot({ path: `${SHOTS}/02-metrics-en.png`, fullPage: true });
  });

  test('the module console labels its tenant picker and flips a real module state', async ({ page, baseURL }) => {
    await signIn(page, baseURL as string, ADMIN);
    await page.goto('/tr/admin/modules');

    // The picker is reachable by its visible label (it was an orphan label before).
    const picker = page.getByLabel('Kiracı Seç:');
    await expect(picker).toBeVisible();

    // M1 is a GA module. M0 is "soon", and the state machine refuses to open it
    // (FO-40), so it cannot be the flip target. Click DEV on the M1 card, then
    // reload and check the server kept the change (aria-pressed on that card).
    // Match the card by its id badge (span), not by text: "M1" also appears in other
    // cards' "requires" chips, which made the earlier text filter match five cards.
    const moduleId = 'M1';
    const cardOf = (page: import('@playwright/test').Page) =>
      page
        .locator('span.font-mono.font-bold', { hasText: new RegExp(`^${moduleId}$`) })
        .locator('xpath=ancestor::div[contains(@class,"lg:flex-row")][1]');
    const moduleCard = cardOf(page);
    const devButton = moduleCard.getByRole('button', { name: 'DEV', exact: true });
    await expect(devButton).toBeVisible();
    // Capture the state before the flip, so the cleanup restores the seeded value.
    const originalLabel =
      (await moduleCard.locator('button[aria-pressed="true"]').textContent())?.trim() || 'OFF';
    test.skip(originalLabel === 'DEV', 'M1 already in DEV on this database');

    await devButton.click();
    // The card is locked (pointer-events-none) while the server action runs, and
    // unlocked when it settles. Reload only after that, or the reload aborts it.
    await expect(devButton).toHaveAttribute('aria-pressed', 'true');
    await expect(cardOf(page)).not.toHaveClass(/pointer-events-none/);
    await page.reload();

    const devAfter = cardOf(page).getByRole('button', { name: 'DEV', exact: true });
    await expect(devAfter).toHaveAttribute('aria-pressed', 'true');
    await page.screenshot({ path: `${SHOTS}/03-modules-after-dev.png`, fullPage: true });

    // Put the module back where it was, so the seeded tenant is left as it started.
    await cardOf(page).getByRole('button', { name: originalLabel, exact: true }).click();
    await expect(cardOf(page)).not.toHaveClass(/pointer-events-none/);
    await page.reload();
    await expect(
      cardOf(page).getByRole('button', { name: originalLabel, exact: true }),
    ).toHaveAttribute('aria-pressed', 'true');
  });

  test('a tenant member gets a 404 on every new admin screen', async ({ request }) => {
    const cookie = `${COOKIE_NAME}=${await token(MEMBER)}`;
    for (const path of ['/tr/admin/users', '/tr/admin/metrics']) {
      const res = await request.get(path, { headers: { cookie }, maxRedirects: 0 });
      expect(res.status(), path).toBe(404);
      expect(res.headers()['location'], path).toBeUndefined();
    }
  });
});
