import { test, expect, type Page } from '@playwright/test';
import { prisma } from '../../src/lib/db';
import { ownerTx } from './helpers/owner-db';
import { requireId } from '../helpers/teardown-guard';
import { shotsDir } from './fixtures/shots';
import { expectHydrated } from './fixtures/hydration';
import { cleanupIdentity, seedIdentity, signInAs } from './fixtures/session';

/**
 * NG-702 — three billing defects on the running product, shown before and after.
 *
 *   1. The current plan reads its name, not the raw id (TTO Edition on a plan no longer for sale).
 *   2. A yearly-only plan does not claim "about 0% cheaper" anywhere.
 *   3. A 100% campaign at checkout is refused with a reason the cart can word (400
 *      AMOUNT_BELOW_MINIMUM), not a 500 "Pricing error".
 *
 * Phase is chosen by NG702_PHASE (`before` on the base commit, `after` on the fix); the frames
 * go to E2E_SHOTS_ROOT/<phase>/. Every screen is captured before its assertion, so a red run
 * still leaves the frame of what the user saw.
 */

const PHASE = process.env.NG702_PHASE === 'before' ? 'before' : 'after';
const SHOTS = shotsDir(`ng702-${PHASE}`);

const TENANTS = {
  tto: { id: 'ng702-e2e-tto', ws: 'ng702-tto', owner: 'ng702-e2e-tto-owner' },
  yearly: { id: 'ng702-e2e-yearly', ws: 'ng702-yearly', owner: 'ng702-e2e-yearly-owner' },
  lock: { id: 'ng702-e2e-lock', ws: 'ng702-lock', owner: 'ng702-e2e-lock-owner' },
  normal: { id: 'ng702-e2e-normal', ws: 'ng702-normal', owner: 'ng702-e2e-normal-owner' },
} as const;
const ADMIN = {
  userId: 'ng702-e2e-admin',
  email: 'ng702-e2e-admin@fabrika.test',
  name: 'NG-702 Admin',
  role: 'TENANT_OWNER' as const,
  tenantId: 'demo-tenant',
  workspaceIds: [] as string[],
  isPlatformAdmin: true,
};
const YEARLY_PLAN_ID = 'ng702-yearly';
const TTO_PLAN_ID = 'tto-edition';
const ALL_OWNERS = [...Object.values(TENANTS).map((t) => t.owner), ADMIN.userId];
const ALL_TENANT_IDS = Object.values(TENANTS).map((t) => t.id);

// The strings the visitor must not see on the yearly-only plan.
const BUG_NOTE = /~%0\s*daha ucuz|about 0% cheaper/i;
// A real comparison on a normal plan, in either language.
const SAVING_NOTE = /~%\d+\s*daha ucuz|about \d+% cheaper/i;

const LOCK_100 = {
  lockedTierCode: 'NG702-100',
  lockedPercentOff: 100,
  lockedAmountMinor: 0,
  lockedCurrency: 'USD',
  priceLockedAt: new Date('2026-12-01T00:00:00.000Z'),
};

async function teardown() {
  await cleanupIdentity(ALL_OWNERS);
  await ownerTx(async (tx) => {
    // One guarded id per call: the where-guard (tests/teardown-where-guard.test.ts) rejects a list-valued filter.
    for (const raw of ALL_TENANT_IDS) {
      const tenantId = requireId(raw, 'tenantId');
      await tx.auditEvent.deleteMany({ where: { tenantId } });
      await tx.subscription.deleteMany({ where: { tenantId } });
      await tx.workspace.deleteMany({ where: { tenantId } });
      await tx.tenant.deleteMany({ where: { id: tenantId } });
    }
    await tx.planVersion.deleteMany({ where: { planId: YEARLY_PLAN_ID } });
    await tx.plan.deleteMany({ where: { id: YEARLY_PLAN_ID } });
  });
}

async function signInOwner(page: Page, key: keyof typeof TENANTS) {
  const t = TENANTS[key];
  await signInAs(page, { id: t.owner, email: `${t.owner}@fabrika.test`, tenantId: t.id, role: 'TENANT_OWNER' });
}

async function signInAdmin(page: Page) {
  await signInAs(page, {
    id: ADMIN.userId,
    email: ADMIN.email,
    name: ADMIN.name,
    tenantId: ADMIN.tenantId,
    role: ADMIN.role,
    isPlatformAdmin: true,
  });
}

async function bodyText(page: Page): Promise<string> {
  return (await page.locator('body').innerText()).replace(/\s+/g, ' ');
}

async function dismissCookieBanner(page: Page) {
  await page.addInitScript(() => {
    window.localStorage.setItem(
      'fabrika_cookie_consent',
      JSON.stringify({ necessary: true, analytics: true, marketing: true, time: new Date(Date.now() - 60_000).toISOString(), version: 'draft-2026-11-18' })
    );
  });
}

test.describe(`NG-702 billing evidence (${PHASE})`, () => {
  test.beforeAll(async () => {
    await teardown();
    await ownerTx(async (tx) => {
      for (const t of Object.values(TENANTS)) {
        await tx.tenant.create({ data: { id: t.id, name: `NG-702 ${t.ws}`, slug: t.id, country: 'TR', orgType: 'SME' } });
      }
      // The yearly-only plan: no monthly list price, so the monthly cycle is not sold.
      const limits = { seats: 1, workspaces: 1, aiCreditsMonthly: 1, modules: [] as string[] };
      await tx.plan.create({
        data: {
          id: YEARLY_PLAN_ID,
          name: 'NG-702 Yıllık',
          monthlyCents: 0,
          yearlyCents: 99_000,
          visibility: 'public',
          ...limits,
          versions: {
            create: {
              version: 1,
              status: 'published',
              monthlyCents: 0,
              yearlyCents: 99_000,
              currency: 'USD',
              ...limits,
              publishedAt: new Date(),
            },
          },
        },
      });
      // The TTO tenant: a plan no longer on the shopfront.
      await tx.subscription.create({
        data: { tenantId: TENANTS.tto.id, planId: TTO_PLAN_ID, status: 'ACTIVE', billingInterval: 'year' },
      });
      await tx.subscription.create({
        data: { tenantId: TENANTS.yearly.id, planId: YEARLY_PLAN_ID, status: 'ACTIVE', billingInterval: 'year' },
      });
      // The 100% campaign: a lock on the tenant's own subscription.
      await tx.subscription.create({
        data: { tenantId: TENANTS.lock.id, planId: 'free', status: 'ACTIVE', billingInterval: 'month', ...LOCK_100 },
      });
    });
    for (const t of Object.values(TENANTS)) {
      await seedIdentity({ userId: t.owner, email: `${t.owner}@fabrika.test`, role: 'TENANT_OWNER', tenantId: t.id }, { id: t.ws, slug: t.ws, name: t.ws });
    }
    await seedIdentity(ADMIN);
  });

  test.afterAll(async () => {
    await teardown();
    await prisma.$disconnect();
  });

  // 1 — the current plan's name.
  for (const loc of ['tr', 'en'] as const) {
    test(`1 · current plan shows its name, not the raw id (${loc})`, async ({ page }) => {
      await dismissCookieBanner(page);
      await signInOwner(page, 'tto');
      await page.goto(`/${loc}/${TENANTS.tto.ws}/settings/billing`);
      await expect(page.getByRole('heading', { level: 1 }).first()).toBeVisible();
      await page.screenshot({ path: `${SHOTS}/1-current-plan-${loc}.png`, fullPage: true });
      const text = await bodyText(page);
      // Case-insensitive: the page uppercases the id too ("TTO-EDİTİON" in the failing run).
      expect.soft(text, 'raw plan id on the page').not.toMatch(/\btto-ed[İIi]t[İIi]on\b/i);
      // The page uppercases the plan name with CSS, so innerText reads "TTO EDİTİON": match case-insensitively.
      expect.soft(text, 'plan name on the page').toMatch(/TTO ED[İIi]T[İIi]ON/i);
    });
  }

  // 2 — yearly-only plan: no "about 0% cheaper" on the pricing, settings and admin screens.
  for (const loc of ['tr', 'en'] as const) {
    test(`2 · yearly-only plan states the total, no 0% claim (${loc})`, async ({ page }) => {
      await dismissCookieBanner(page);
      await signInOwner(page, 'yearly');

      await page.goto(`/${loc}/pricing`);
      const yearlyToggle = page.getByRole('button', { name: loc === 'tr' ? /yıllık/i : /yearly/i }).first();
      await expectHydrated(yearlyToggle);
      await yearlyToggle.click();
      const card = page.getByTestId(`plan-card-${YEARLY_PLAN_ID}`);
      await expect(card).toBeVisible();
      await card.scrollIntoViewIfNeeded();
      await page.screenshot({ path: `${SHOTS}/2a-pricing-yearly-only-${loc}.png`, fullPage: true });
      expect.soft(await card.innerText(), 'pricing card of the yearly-only plan').not.toMatch(BUG_NOTE);

      await page.goto(`/${loc}/${TENANTS.yearly.ws}/settings/billing`);
      await expect(page.getByRole('heading', { level: 1 }).first()).toBeVisible();
      await page.screenshot({ path: `${SHOTS}/2b-settings-yearly-only-${loc}.png`, fullPage: true });
      expect.soft(await bodyText(page), 'settings billing of the yearly-only plan').not.toMatch(BUG_NOTE);
    });
  }

  test('2 · admin billing screen has no 0% claim (tr)', async ({ page }) => {
    await dismissCookieBanner(page);
    await signInAdmin(page);
    await page.goto('/tr/admin/billing');
    await expect(page.getByRole('heading', { level: 1 }).first()).toBeVisible();
    await page.screenshot({ path: `${SHOTS}/2c-admin-billing-tr.png`, fullPage: true });
    expect.soft(await bodyText(page), 'admin billing screen').not.toMatch(BUG_NOTE);
  });

  // 3 — 100% campaign: the cart says why, the server refuses before any provider call.
  for (const loc of ['tr', 'en'] as const) {
    const copy = loc === 'tr'
      ? { monthly: 'Aylık', add: /sepete ekle/i, proceed: /Stripe ile ödemeye geç/, shot: '3-cart-100-campaign-tr.png' }
      : { monthly: 'Monthly', add: /add pro to cart/i, proceed: /Proceed to Stripe checkout/, shot: '3-cart-100-campaign-en.png' };
    test(`3 · 100% campaign checkout gets a worded refusal (${loc})`, async ({ page }) => {
      await dismissCookieBanner(page);
      await signInOwner(page, 'lock');
      await page.goto(`/${loc}/pricing`);
      const monthly = page.getByRole('button', { name: copy.monthly, exact: true });
      await expectHydrated(monthly);
      await monthly.click();
      await page.getByTestId('plan-card-pro').getByRole('button', { name: copy.add }).click();
      await expect(page.getByTestId('cart-total')).toBeVisible();

      const answer = page.waitForResponse((r) => r.url().endsWith('/api/billing/checkout') && r.request().method() === 'POST');
      await page.getByRole('button', { name: copy.proceed }).click();
      const response = await answer;
      const payload = await response.json().catch(() => ({}));
      // Record what came back before judging it.
      console.log(`[ng702-${PHASE} ${loc}] checkout status=${response.status()} body=${JSON.stringify(payload)}`);
      await expect(page.getByTestId('cart-checkout-error')).toBeVisible();
      await page.screenshot({ path: `${SHOTS}/${copy.shot}` });

      expect.soft(response.status(), 'checkout status for an amount below the provider minimum').toBe(400);
      expect.soft(payload).toMatchObject({ code: 'AMOUNT_BELOW_MINIMUM' });
      expect.soft(await page.getByTestId('cart-checkout-error').innerText()).not.toMatch(/Pricing error/i);
    });
  }

  // Normal plan: the saving note and the checkout behave as before (compare the two phases).
  test('normal plan keeps its saving note and checkout answer (tr)', async ({ page }) => {
    await dismissCookieBanner(page);
    await signInOwner(page, 'normal');
    await page.goto('/tr/pricing');
    const yearlyToggle = page.getByRole('button', { name: /yıllık/i }).first();
    await expectHydrated(yearlyToggle);
    await yearlyToggle.click();
    const pro = page.getByTestId('plan-card-pro');
    await expect(pro).toBeVisible();
    await page.screenshot({ path: `${SHOTS}/4a-pricing-normal-yearly-tr.png`, fullPage: true });
    expect(await pro.innerText()).toMatch(SAVING_NOTE);

    await page.getByRole('button', { name: /^Aylık$/ }).first().click();
    await page.getByTestId('plan-card-pro').getByRole('button', { name: /sepete ekle/i }).click();
    await expect(page.getByTestId('cart-total')).toBeVisible();
    const answer = page.waitForResponse((r) => r.url().endsWith('/api/billing/checkout') && r.request().method() === 'POST');
    await page.getByRole('button', { name: /Stripe ile ödemeye geç/ }).click();
    const response = await answer;
    console.log(`[ng702-${PHASE} normal] checkout status=${response.status()} body=${await response.text()}`);
    await page.screenshot({ path: `${SHOTS}/4b-checkout-normal-tr.png` });
    expect.soft(response.status()).not.toBe(400);
  });
});
