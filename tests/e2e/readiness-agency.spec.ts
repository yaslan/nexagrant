import { expect, test, type Page } from '@playwright/test';
import { prisma } from '../../src/lib/db';
import { READINESS_QUESTIONS } from '../../src/lib/readiness/questions';
import { encodeReadinessCode } from '../../src/lib/readiness/share';
import { withSystemScope } from '../../src/lib/system-scope';
import { cleanupIdentity, seedIdentity, signInAs } from './fixtures/session';
import { shotsDir } from './fixtures/shots';

/**
 * NG-636 — the scorecard suggests the development agency of the chosen province, read from the
 * published registry (seed: 26 agencies). Real clicks through the five steps, signed out.
 */
const SHOTS = shotsDir('NG-636-evidence');
const RUN = Math.random().toString(36).slice(2, 8);
const TENANT = `e2e-ng636-${RUN}`;
const OWNER = { userId: `e2e-ng636-owner-${RUN}`, email: `ng636-${RUN}@e2e.fabrika.test` };
const WS = { id: `e2e-ng636-ws-${RUN}`, slug: `ng636-${RUN}`, name: 'NG-636' };

type Value = 0 | 1 | 2;
const PATH = { tr: '/tr/fon-hazirlik', en: '/en/funding-readiness' } as const;
type Locale = keyof typeof PATH;

async function acceptCookies(page: Page) {
  await page.addInitScript(() => {
    window.localStorage.setItem(
      'fabrika_cookie_consent',
      JSON.stringify({ necessary: true, analytics: false, marketing: false, time: new Date(Date.now() - 60_000).toISOString(), version: 'draft-2026-11-18' }),
    );
  });
}

/** Fills the whole scorecard by clicking, and waits for the result. */
async function fillScorecard(page: Page, locale: Locale, org: string, province: string | null, value: Value) {
  await acceptCookies(page);
  await page.goto(PATH[locale]);
  const orgRadio = page.locator(`#org-${org}`);
  // A click before hydration does not reach React; repeat until the choice sticks.
  await expect(async () => {
    await orgRadio.click();
    await expect(orgRadio).toBeChecked({ timeout: 500 });
  }).toPass({ timeout: 60_000 });
  if (province) await page.locator('#province').selectOption(province);
  await page.locator('form button[type="submit"]').click();
  for (let i = 0; i < READINESS_QUESTIONS.length; i += 3) {
    for (const q of READINESS_QUESTIONS.slice(i, i + 3)) await page.locator(`#q-${q.id}-${value}`).click();
    await page.locator('form button[type="submit"]').click();
  }
  await expect(page.getByTestId('readiness-suggestions')).toBeVisible();
}

const suggestions = (page: Page) => page.getByTestId('readiness-suggestions').locator('> li');
const agencyCard = (page: Page) => page.getByTestId('readiness-agency');

const CASES = [
  { province: 'Trabzon', slug: 'trabzon', key: 'doka', value: 0, provinces: 'Artvin, Giresun, Gümüşhane, Ordu, Rize ve Trabzon illerinde' },
  { province: 'Rize', slug: 'rize', key: 'doka', value: 1, provinces: 'Artvin, Giresun, Gümüşhane, Ordu, Rize ve Trabzon illerinde' },
  { province: 'Erzurum', slug: 'erzurum', key: 'kudaka', value: 2, provinces: 'Bayburt, Erzincan ve Erzurum illerinde' },
  { province: 'Van', slug: 'van', key: 'daka', value: 0, provinces: 'Bitlis, Hakkari, Muş ve Van illerinde' },
  { province: 'Gaziantep', slug: 'gaziantep', key: 'ipekyolu', value: 1, provinces: 'Adıyaman, Gaziantep ve Kilis illerinde' },
  { province: 'İzmir', slug: 'izmir', key: 'izka', value: 2, provinces: 'İzmir ilinde' },
  { province: 'İstanbul', slug: 'istanbul', key: 'istka', value: 1, provinces: 'İstanbul ilinde' },
] as const;

test.describe('NG-636 scorecard: agency of the chosen province', () => {
  test.setTimeout(120_000);

  for (const c of CASES) {
    test(`tr · ${c.province} (answers ${c.value}) → ${c.key}`, async ({ page }) => {
      await fillScorecard(page, 'tr', 'municipality', c.province, c.value);
      await expect(page.locator('#rec-heading')).toHaveText('Size önerilen 3 program');
      await expect(suggestions(page)).toHaveCount(3);
      await expect(agencyCard(page)).toHaveCount(1);
      await expect(agencyCard(page)).toHaveAttribute('data-agency', c.key);
      await expect(agencyCard(page)).toContainText(c.provinces);
      await expect(agencyCard(page).getByRole('link')).toHaveAttribute('href', /^https:\/\//);
      await page.screenshot({ path: `${SHOTS}/tr-${c.slug}.png`, fullPage: true });
    });
  }

  test('en · İzmir: singular sentence, English name', async ({ page }) => {
    await fillScorecard(page, 'en', 'municipality', 'İzmir', 1);
    await expect(page.locator('#rec-heading')).toHaveText('3 programmes for you');
    await expect(agencyCard(page)).toHaveAttribute('data-agency', 'izka');
    await expect(agencyCard(page)).toContainText('the province of İzmir.');
    await page.screenshot({ path: `${SHOTS}/en-izmir.png`, fullPage: true });
  });

  test('tr · no province → no agency', async ({ page }) => {
    await fillScorecard(page, 'tr', 'municipality', null, 0);
    await expect(suggestions(page)).toHaveCount(3);
    await expect(agencyCard(page)).toHaveCount(0);
    await expect(page.getByTestId('readiness-suggestions')).not.toContainText('Kalkınma Ajansı');
    await page.screenshot({ path: `${SHOTS}/tr-no-province.png`, fullPage: true });
  });

  test('tr · development agency in Samsun → 3 programmes, no agency', async ({ page }) => {
    await fillScorecard(page, 'tr', 'development_agency', 'Samsun', 1);
    await expect(page.locator('#rec-heading')).toHaveText('Size önerilen 3 program');
    await expect(suggestions(page)).toHaveCount(3);
    await expect(agencyCard(page)).toHaveCount(0);
    await page.screenshot({ path: `${SHOTS}/tr-development-agency-samsun.png`, fullPage: true });
  });

  test('en · union without a province → the heading says 2', async ({ page }) => {
    await fillScorecard(page, 'en', 'union_of_municipalities', null, 1);
    await expect(suggestions(page)).toHaveCount(2);
    await expect(page.locator('#rec-heading')).toHaveText('2 programmes for you');
  });

  for (const locale of ['tr', 'en'] as const) {
    test(`${locale} · 390 px: agency card fits, no sideways scroll`, async ({ page }) => {
      await page.setViewportSize({ width: 390, height: 844 });
      await fillScorecard(page, locale, 'municipality', 'Trabzon', 0);
      await expect(agencyCard(page)).toHaveAttribute('data-agency', 'doka');
      expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(390);
      await page.screenshot({ path: `${SHOTS}/${locale}-trabzon-390.png`, fullPage: true });
    });
  }

  test('municipal calls page lists agencies for a municipality, not for an agency', async ({ page }) => {
    await acceptCookies(page);
    await page.goto('/tr/belediye-cagrilari?orgType=municipality');
    await expect(page.locator('[data-testid="radar-agency"][data-agency="oka"]')).toContainText('Amasya, Çorum, Samsun ve Tokat illerinde');
    await page.goto('/tr/belediye-cagrilari?orgType=development_agency');
    await expect(page.getByTestId('radar-programme').first()).toBeVisible();
    await expect(page.getByTestId('radar-agency')).toHaveCount(0);
  });
});

const CALLS = {
  tr: {
    path: '/tr/belediye-cagrilari',
    summary: 'Size uygun mu? 3 soru: ',
    link: 'Resmî site: ',
    izka: 'İzmir Kalkınma Ajansı (İZKA)',
    one: 'Bu sonuç yalnız İzmir ilindeki kurumlar için geçerlidir.',
    many: 'Bu sonuç yalnız Amasya, Çorum, Samsun ve Tokat illerindeki kurumlar için geçerlidir.',
  },
  en: {
    path: '/en/municipal-calls',
    summary: 'Is it a fit? 3 questions: ',
    link: 'Official site: ',
    izka: 'Izmir Development Agency (İZKA)',
    one: 'This result applies only to organisations in İzmir.',
    many: 'This result applies only to organisations in Amasya, Çorum, Samsun and Tokat.',
  },
} as const;

test.describe('NG-636 municipal calls page: agency cards', () => {
  test.setTimeout(120_000);

  for (const locale of ['tr', 'en'] as const) {
    const c = CALLS[locale];

    test(`${locale} · N-2: the verdict names the agency's provinces, one and many`, async ({ page }) => {
      await acceptCookies(page);
      await page.goto(`${c.path}?orgType=municipality`);
      for (const [key, sentence] of [['izka', c.one], ['oka', c.many]] as const) {
        const card = page.locator(`[data-testid="radar-agency"][data-agency="${key}"]`);
        const status = card.getByRole('status');
        await card.locator('summary').click();
        await expect(card.getByTestId('fit-scope')).toHaveCount(0);
        // A click before hydration does not reach React; repeat until the verdict appears.
        await expect(async () => {
          for (const yes of await card.locator('label:has(input[data-answer$="-yes"])').all()) await yes.click();
          await expect(card.getByTestId('fit-scope')).toBeVisible({ timeout: 500 });
        }).toPass({ timeout: 60_000 });
        // Inside the status region, so it is announced together with the verdict.
        await expect(status).toContainText(sentence);
        await card.screenshot({ path: `${SHOTS}/${locale}-calls-${key}-verdict.png` });
      }
    });

    test(`${locale} · N-3: repeated links and summaries have their own accessible names`, async ({ page }) => {
      await acceptCookies(page);
      await page.goto(`${c.path}?orgType=municipality`);
      const izka = page.locator('[data-testid="radar-agency"][data-agency="izka"]');
      await expect(izka.locator('summary')).toHaveAccessibleName(`${c.summary}${c.izka}`);
      await expect(izka.getByRole('link')).toHaveAccessibleName(`${c.link}${c.izka}`);
      const cards = page.locator('[data-testid="radar-agency"], [data-testid="radar-programme"]');
      for (const part of ['summary', 'a[target="_blank"]']) {
        const names = await cards.locator(part).evaluateAll((els) => els.map((e) => e.getAttribute('aria-label') ?? e.textContent));
        expect(names.length).toBeGreaterThanOrEqual(26);
        expect(new Set(names).size).toBe(names.length);
      }
      await izka.screenshot({ path: `${SHOTS}/${locale}-calls-izka-card.png` });
    });
  }
});

test.describe('NG-636 dashboard card', () => {
  test.beforeAll(async () => {
    const answers = Object.fromEntries(READINESS_QUESTIONS.map((q) => [q.id, 1 as const]));
    const code = encodeReadinessCode('municipality', answers);
    await withSystemScope('platform-admin', 'e2e.ng636.setup', (tx) =>
      tx.tenant.create({
        data: { id: TENANT, name: 'NG-636', slug: TENANT, country: 'TR', province: 'Trabzon', orgType: 'MUNICIPALITY', kind: 'ORGANIZATION', settings: { readiness: { code, importedAt: new Date().toISOString() } } },
      }),
    );
    await seedIdentity({ ...OWNER, role: 'TENANT_OWNER', tenantId: TENANT }, WS);
  });

  test.afterAll(async () => {
    await cleanupIdentity([OWNER.userId]);
    await withSystemScope('platform-admin', 'e2e.ng636.cleanup', (tx) => tx.tenant.deleteMany({ where: { id: TENANT } }));
    await prisma.$disconnect();
  });

  test('shows the agency of the organisation’s province', async ({ page }) => {
    await signInAs(page, { id: OWNER.userId, email: OWNER.email, tenantId: TENANT, role: 'TENANT_OWNER' });
    await page.goto(`/tr/${WS.slug}/panel`);
    const link = page.getByTestId('readiness-card-agency');
    await expect(link).toHaveText('Doğu Karadeniz Kalkınma Ajansı (DOKA) destek programları', { timeout: 30_000 });
    // Above the stretched card link: a trial click fails if anything covers it.
    await link.click({ trial: true });
    await page.getByTestId('readiness-card').screenshot({ path: `${SHOTS}/tr-dashboard-card.png` });
  });
});
