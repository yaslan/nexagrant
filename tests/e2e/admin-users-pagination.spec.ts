import { test, expect, type Page } from '@playwright/test';
import { encode } from 'next-auth/jwt';
import { e2eAuthSecret } from './fixtures/auth-secret';
import { shotsDir } from './fixtures/shots';
import { ownerDb } from './helpers/owner-db';

/**
 * NG-583: /admin/users showed only the newest 100 users (`take: 100`), so an old
 * account, the platform admin included, could not be reached from the console.
 * This spec seeds 120 OLDER users than the demo data and checks that the oldest one
 * is reachable through the pager and through the e-mail search.
 */

const COOKIE_NAME = 'authjs.session-token';
const SECRET = e2eAuthSecret();
const PREFIX = 'ng583-';
const SEED_COUNT = 120;
const PAGE_SIZE = 50;

const ADMIN = {
  sub: 'demo-user-superadmin',
  id: 'demo-user-superadmin',
  name: 'Platform Admin',
  email: 'admin@example.com',
  tenantId: 'demo-tenant',
  role: 'SUPER_ADMIN',
  isPlatformAdmin: true,
};

/** The oldest seeded account: the one the old take:100 page could never show. */
const OLDEST = `${PREFIX}000@fabrika.test`;

async function signIn(page: Page, baseURL: string) {
  const value = await encode({ token: ADMIN, secret: SECRET, salt: COOKIE_NAME, maxAge: 60 * 60 });
  await page.context().addCookies([{ name: COOKIE_NAME, value, url: baseURL }]);
  await page.addInitScript(() => {
    window.localStorage.setItem(
      'fabrika_cookie_consent',
      JSON.stringify({ necessary: true, analytics: true, marketing: true, time: new Date(Date.now() - 60_000).toISOString(), version: 'draft-2026-11-18' }),
    );
  });
}

test.describe('NG-583 admin user list pagination and search', () => {
  test.beforeAll(async () => {
    const db = ownerDb();
    await db.user.deleteMany({ where: { email: { startsWith: PREFIX } } });
    const base = Date.UTC(2019, 0, 1);
    await db.user.createMany({
      data: Array.from({ length: SEED_COUNT }, (_, i) => ({
        id: `${PREFIX}${String(i).padStart(3, '0')}`,
        email: `${PREFIX}${String(i).padStart(3, '0')}@fabrika.test`,
        name: `Seed ${i}`,
        createdAt: new Date(base + i * 86_400_000),
      })),
    });
  });

  test.afterAll(async () => {
    await ownerDb().user.deleteMany({ where: { email: { startsWith: PREFIX } } });
  });

  test('the oldest user is reachable through the last page', async ({ page, baseURL }) => {
    await signIn(page, baseURL as string);
    const total = await ownerDb().user.count();
    const lastPage = Math.ceil(total / PAGE_SIZE);
    expect(total).toBeGreaterThan(100);

    await page.goto('/tr/admin/users');
    await expect(page.getByRole('cell', { name: OLDEST, exact: true })).toHaveCount(0);
    await expect(page.getByRole('row')).toHaveCount(PAGE_SIZE + 1); // header row + 50

    await page.goto(`/tr/admin/users?page=${lastPage}`);
    await expect(page.getByRole('cell', { name: OLDEST, exact: true })).toBeVisible();
    await page.screenshot({ path: `${shotsDir('NG-583-screenshots')}/01-users-last-page.png`, fullPage: true });
  });

  test('the pager walks from the first page to the oldest user', async ({ page, baseURL }) => {
    await signIn(page, baseURL as string);
    const total = await ownerDb().user.count();
    const lastPage = Math.ceil(total / PAGE_SIZE);

    await page.goto('/tr/admin/users');
    const pager = page.getByRole('navigation', { name: 'Kullanıcı sayfaları' });
    for (let i = 1; i < lastPage; i++) {
      await pager.getByRole('link', { name: 'Sonraki' }).click();
      // Wait for the navigation to land before the next click; clicking mid-load lost a step.
      await expect(pager.getByText(`Sayfa ${i + 1} / ${lastPage}`)).toBeVisible();
    }
    await expect(pager.getByText(`Sayfa ${lastPage} / ${lastPage}`)).toBeVisible();
    await expect(page.getByRole('cell', { name: OLDEST, exact: true })).toBeVisible();
  });

  test('the e-mail search finds the oldest user from any page', async ({ page, baseURL }) => {
    await signIn(page, baseURL as string);
    await page.goto('/tr/admin/users');

    await page.getByLabel('E-posta veya ada göre ara').fill(`${PREFIX}000`);
    await page.getByRole('button', { name: 'Ara' }).click();

    await expect(page).toHaveURL(/q=ng583-000/);
    await expect(page.getByRole('cell', { name: OLDEST, exact: true })).toBeVisible();
    await expect(page.getByRole('cell', { name: `${PREFIX}001@fabrika.test` })).toHaveCount(0);
    await expect(page.getByRole('navigation', { name: 'Kullanıcı sayfaları' })).toHaveCount(0);
  });
});
