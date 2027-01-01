import { test, expect, type Page } from '@playwright/test';

import enMessages from '../../messages/en.json';
import trMessages from '../../messages/tr.json';
import { prisma } from '../../src/lib/db';
import { shotsDir } from './fixtures/shots';
import { signInAs } from './fixtures/session';

/**
 * NG-624 — M18 add-on card on the modules settings page, READ ONLY. Real clicks and typing:
 * the page is opened, the M18 card is found through the real search box, and each of the
 * three states (not for sale, active, cancelled) is checked in tr and en.
 *
 * Sale is closed: no state here may show a price, a purchase button or a cancel button.
 * A second tenant holds an ACTIVE M18 add-on; this tenant must still read "not for sale"
 * (tenant isolation of the read).
 *
 * "On sale" (purchasable) is not reached here: it needs `addonPurchasable: true` in the
 * manifest, which this task does not change. It is covered by the unit tests instead.
 */
const TENANT = 'ng624-e2e-tenant';
const OTHER_TENANT = 'ng624-e2e-other';
const WORKSPACE_ID = 'ng624-e2e-workspace';
const WS = 'ng624-e2e';
const USER_ID = 'ng624-e2e-owner';
const EMAIL = 'ng624-e2e-owner@e2e.fabrika.test';
const SKU = 'addon_m18';
/** Fixed end instant: 10:00 UTC is 11:00 in Brussels, still 15 December. */
const CANCELLED_AT = new Date('2026-12-15T10:00:00Z');
const SHOTS = shotsDir('NG-624');
/** NG-681: a live row with a scheduled end 40 days away, and one whose end date is 2 days gone. */
const ENDING_AT = new Date(Date.now() + 40 * 24 * 60 * 60 * 1000);
const ENDING_PAST_AT = new Date(Date.now() - 2 * 24 * 60 * 60 * 1000);

const fmt = (tpl: string, vars: Record<string, string>) =>
  Object.entries(vars).reduce((out, [k, v]) => out.replace(`{${k}}`, v), tpl);

/** The same date text the card shows: Brussels time, day, long month, year (addonEndsLabel). */
const brusselsDate = (date: Date, locale: 'tr' | 'en') =>
  new Intl.DateTimeFormat(locale === 'en' ? 'en-GB' : 'tr-TR', {
    timeZone: 'Europe/Brussels',
    day: 'numeric',
    month: 'long',
    year: 'numeric',
  }).format(date);

type State = 'notForSale' | 'active' | 'cancelled' | 'ending' | 'endingPast' | 'suspended';

async function seedTenant(id: string, name: string) {
  await prisma.tenant.upsert({
    where: { id },
    create: { id, name, slug: id, country: 'TR', orgType: 'SME' },
    update: {},
  });
  await prisma.subscription.upsert({
    where: { tenantId: id },
    create: { tenantId: id, planId: 'free', status: 'ACTIVE' },
    update: {},
  });
}

/** Replaces this tenant's M18 add-on rows with the rows of one state. */
async function setAddonState(state: State) {
  await prisma.addOn.deleteMany({ where: { tenantId: TENANT, sku: SKU } });
  // NG-697: a paused subscription keeps its open row; the card must show it as suspended.
  await prisma.subscription.update({
    where: { tenantId: TENANT },
    data: { status: state === 'suspended' ? 'PAUSED' : 'ACTIVE' },
  });
  if (state === 'suspended') {
    await prisma.addOn.create({ data: { tenantId: TENANT, sku: SKU, startedAt: new Date('2026-11-01T10:00:00Z') } });
  }
  if (state === 'active') {
    await prisma.addOn.create({ data: { tenantId: TENANT, sku: SKU } });
  }
  if (state === 'cancelled') {
    await prisma.addOn.create({
      data: { tenantId: TENANT, sku: SKU, startedAt: new Date('2026-11-01T10:00:00Z'), endedAt: CANCELLED_AT },
    });
  }
  if (state === 'ending' || state === 'endingPast') {
    // Live (endedAt null) with a scheduled end: the stripe sync wrote cancelAt, access stays open.
    await prisma.addOn.create({
      data: {
        tenantId: TENANT,
        sku: SKU,
        startedAt: new Date('2026-11-01T10:00:00Z'),
        cancelAt: state === 'ending' ? ENDING_AT : ENDING_PAST_AT,
      },
    });
  }
}

/** Opens the modules page in `locale` and searches for the M18 card with the real search box. */
async function openM18Card(page: Page, locale: 'tr' | 'en') {
  const t = locale === 'tr' ? trMessages.settings.modules : enMessages.settings.modules;
  await page.goto(`/${locale}/${WS}/settings/modules`);
  const search = page.getByRole('searchbox', { name: t.searchLabel });
  await search.click();
  await search.fill('Client');
  const card = page.getByTestId('module-card-M18');
  await expect(card).toBeVisible();
  return { card, t };
}

/** No price and no purchase or cancel control anywhere on the M18 card. */
async function expectNoSalesControls(card: ReturnType<Page['getByTestId']>) {
  await expect(card.getByText(/€|₺|\$|EUR|TRY|USD/)).toHaveCount(0);
  await expect(card.getByRole('button', { name: /satın|iptal et|buy|purchase|cancel|checkout|öde|pay/i })).toHaveCount(0);
}

test.describe.configure({ mode: 'serial' });

test.describe('NG-624 — M18 satış eklentisi kartı (salt okuma)', () => {
  test.beforeAll(async () => {
    await seedTenant(TENANT, 'NG-624 e2e (internal)');
    await seedTenant(OTHER_TENANT, 'NG-624 e2e other (internal)');
    await prisma.addOn.deleteMany({ where: { tenantId: { in: [TENANT, OTHER_TENANT] }, sku: SKU } });
    // The other tenant owns a live M18 add-on; it must not leak into this tenant's card.
    await prisma.addOn.create({ data: { tenantId: OTHER_TENANT, sku: SKU } });
    await prisma.workspace.upsert({
      where: { id: WORKSPACE_ID },
      create: { id: WORKSPACE_ID, tenantId: TENANT, name: 'NG-624 e2e', slug: WS },
      update: { slug: WS },
    });
    await prisma.user.upsert({
      where: { id: USER_ID },
      create: { id: USER_ID, email: EMAIL, name: 'NG-624 E2E Owner', locale: 'tr' },
      update: { email: EMAIL },
    });
    await prisma.membership.upsert({
      where: { tenantId_userId: { tenantId: TENANT, userId: USER_ID } },
      create: { tenantId: TENANT, userId: USER_ID, role: 'TENANT_OWNER', workspaceIds: [WORKSPACE_ID] },
      update: { role: 'TENANT_OWNER', workspaceIds: [WORKSPACE_ID] },
    });
  });

  test.afterAll(async () => {
    await prisma.addOn.deleteMany({ where: { tenantId: { in: [TENANT, OTHER_TENANT] }, sku: SKU } });
    await prisma.$disconnect();
  });

  test.beforeEach(async ({ page }) => {
    await signInAs(page, { id: USER_ID, email: EMAIL, tenantId: TENANT, role: 'TENANT_OWNER' });
    // NG-681: the cookie band is closed, so the frames show the card and nothing over it.
    await page.addInitScript(() => {
      window.localStorage.setItem(
        'fabrika_cookie_consent',
        JSON.stringify({ necessary: true, analytics: true, marketing: true, time: new Date(Date.now() - 60_000).toISOString(), version: 'draft-2026-11-18' }),
      );
    });
  });

  for (const locale of ['tr', 'en'] as const) {
    test(`${locale}: satışta değil — fiyat ve satın alma yok; başka kiracının aktif eklentisi görünmez`, async ({ page }) => {
      await setAddonState('notForSale');
      const { card, t } = await openM18Card(page, locale);
      const status = card.getByTestId('addon-status');
      await expect(status).toHaveAttribute('data-addon-status', 'notForSale');
      await expect(status).toHaveText(t.addonStatus.notForSale);
      await expect(card.getByTestId('addon-ends-at')).toHaveCount(0);
      await expectNoSalesControls(card);
    });

    test(`${locale}: aktif — durum gösterilir, satış kontrolü yok`, async ({ page }) => {
      await setAddonState('active');
      const { card, t } = await openM18Card(page, locale);
      const status = card.getByTestId('addon-status');
      await expect(status).toHaveAttribute('data-addon-status', 'active');
      await expect(status).toHaveText(t.addonStatus.active);
      await expect(card.getByTestId('addon-ends-at')).toHaveCount(0);
      await expectNoSalesControls(card);
    });

    test(`${locale}: askıda — abonelik duraklatılmış, satın alma yönlendirmesi yok`, async ({ page }) => {
      await setAddonState('suspended');
      const { card, t } = await openM18Card(page, locale);
      const status = card.getByTestId('addon-status');
      await expect(status).toHaveAttribute('data-addon-status', 'suspended');
      await expect(status).toHaveText(t.addonStatus.suspended);
      await expect(card.getByTestId('addon-ends-at')).toHaveCount(0);
      await expectNoSalesControls(card);
      await card.screenshot({ path: `${SHOTS}/ng697-suspended-${locale}.png`, caret: 'initial' });
    });

    test(`${locale}: iptal edilmiş — bitiş tarihi gösterilir, satış kontrolü yok`, async ({ page }) => {
      await setAddonState('cancelled');
      const { card, t } = await openM18Card(page, locale);
      const status = card.getByTestId('addon-status');
      await expect(status).toHaveAttribute('data-addon-status', 'cancelled');
      await expect(status).toHaveText(t.addonStatus.cancelled);
      const dateLabel = locale === 'tr' ? '15 Aralık 2026' : '15 December 2026';
      await expect(card.getByTestId('addon-ends-at')).toHaveText(fmt(t.addonEndsAt, { date: dateLabel }));
      await expectNoSalesControls(card);
    });

    test(`${locale}: sona erecek — aktif, bitiş tarihi gösterilir, satış kontrolü yok`, async ({ page }) => {
      await setAddonState('ending');
      const { card, t } = await openM18Card(page, locale);
      const status = card.getByTestId('addon-status');
      await expect(status).toHaveAttribute('data-addon-status', 'ending');
      await expect(status).toHaveText(t.addonStatus.ending);
      await expect(card.getByTestId('addon-ends-at')).toHaveText(
        fmt(t.addonEndsOn, { date: brusselsDate(ENDING_AT, locale) }),
      );
      await expectNoSalesControls(card);
    });

    test(`${locale}: bitiş tarihi geçmiş, erişim hâlâ açık — gelecek zaman ya da "kapandı" yazmaz`, async ({ page }) => {
      await setAddonState('endingPast');
      const { card, t } = await openM18Card(page, locale);
      const status = card.getByTestId('addon-status');
      await expect(status).toHaveAttribute('data-addon-status', 'ending');
      await expect(status).toHaveText(t.addonStatus.endingPast);
      await expect(card.getByTestId('addon-ends-at')).toHaveText(
        fmt(t.addonEndsPast, { date: brusselsDate(ENDING_PAST_AT, locale) }),
      );
      const shown = await card.innerText();
      expect(shown).not.toMatch(/sona erecek|kapandı|will end|ended on|ends on/i);
      await expectNoSalesControls(card);
    });

    test(`${locale}: iptal geri alınınca tarih silinir, durum yeniden aktif`, async ({ page }) => {
      await setAddonState('ending');
      const before = await openM18Card(page, locale);
      await expect(before.card.getByTestId('addon-status')).toHaveAttribute('data-addon-status', 'ending');
      await prisma.addOn.updateMany({ where: { tenantId: TENANT, sku: SKU }, data: { cancelAt: null } });
      const { card, t } = await openM18Card(page, locale);
      const status = card.getByTestId('addon-status');
      await expect(status).toHaveAttribute('data-addon-status', 'active');
      await expect(status).toHaveText(t.addonStatus.active);
      await expect(card.getByTestId('addon-ends-at')).toHaveCount(0);
    });
  }

  test('ekran görüntüleri NG-681: sona erecek, tr ve en, 390 / 768 / 1440', async ({ page }) => {
    await setAddonState('ending');
    const shots = shotsDir('NG-681');
    for (const locale of ['tr', 'en'] as const) {
      for (const [width, label] of [
        [390, 'mobile-390'],
        [768, 'tablet-768'],
        [1440, 'desktop-1440'],
      ] as const) {
        await page.setViewportSize({ width, height: 900 });
        const { card } = await openM18Card(page, locale);
        await expect(card.getByTestId('addon-status')).toBeVisible();
        await card.scrollIntoViewIfNeeded();
        await page.screenshot({ path: `${shots}/${locale}-${label}.png`, caret: 'initial' });
      }
    }
  });

  test('ekran görüntüleri: 390 / 768 / 1440 (tr, iptal edilmiş)', async ({ page }) => {
    await setAddonState('cancelled');
    for (const [width, label] of [
      [390, 'mobile-390'],
      [768, 'tablet-768'],
      [1440, 'desktop-1440'],
    ] as const) {
      await page.setViewportSize({ width, height: 900 });
      const { card } = await openM18Card(page, 'tr');
      await expect(card.getByTestId('addon-status')).toBeVisible();
      await card.scrollIntoViewIfNeeded();
      await page.screenshot({ path: `${SHOTS}/${label}.png`, caret: 'initial' });
    }
  });
});
