import { test, expect, type Page } from '@playwright/test';

import { prisma } from '../../src/lib/db';
import { shotsDir } from './fixtures/shots';
import { presentIds } from '../helpers/teardown-guard';
import { seedIdentity, cleanupIdentity, signInAs } from './fixtures/session';

/**
 * K4 outreach on the M1 partner card (TASK-MULQLF067H75P) — real browser, real DB.
 *
 * Covers what the unit tests cannot: the section renders inside the M1 page, every
 * external link opens a new tab on the right host with `noopener noreferrer`, the
 * copy buttons put the expected text on the clipboard, and the mailto link has no
 * recipient. Fixture rows use their own PIC / project ids and are removed afterwards.
 */

const SHOTS = shotsDir('TASK-MULQLF067H75P-screenshots');
const WORKSPACE = 'main';
/**
 * A PIPELINE_MANAGER seat of this spec's own on the demo tenant (the role the demo
 * seat it replaces held), seeded in `beforeAll` and removed in `afterAll`; signed in
 * with a minted cookie, not the demo form, so the spec runs against `next start` too
 * (TASK-MUSBCXP9RKS3D). `workspaceIds: []` is every workspace, `main` included.
 */
const MEMBER = {
  userId: 'e2e-m1-outreach-member',
  email: 'm1-outreach-member@e2e.fabrika.test',
  role: 'PIPELINE_MANAGER' as const,
  tenantId: 'demo-tenant',
};
const PIC = 'K4E2E-PIC-1';
const PROJECT = 'K4E2E-PROJ-1';
const TOPIC = 'HORIZON-CL5-2024-D3-01-05';
const ORG_NAME = 'K4 Test Hydrogen Institute';

const pageUrl = (locale: string) => `/${locale}/${WORKSPACE}/partners/${PIC}`;

async function rollback() {
  await prisma.cordisParticipation.deleteMany({ where: { organisationId: { in: presentIds([PIC]) } } });
  await prisma.cordisOrganization.deleteMany({ where: { organisationId: { in: presentIds([PIC]) } } });
  await prisma.cordisProject.deleteMany({ where: { id: { in: presentIds([PROJECT]) } } });
}

async function seed() {
  await rollback();
  await prisma.cordisOrganization.create({
    data: { organisationId: PIC, name: ORG_NAME, country: 'DE', activityType: 'REC' },
  });
  await prisma.cordisProject.create({
    data: {
      id: PROJECT,
      acronym: 'K4E2E',
      title: 'K4 outreach e2e fixture project',
      framework: 'HORIZON',
      topics: { create: [{ topicCode: TOPIC, topicTitle: 'Hydrogen valleys' }] },
    },
  });
  await prisma.cordisParticipation.create({
    data: { projectId: PROJECT, organisationId: PIC, role: 'participant' },
  });
}

async function signIn(page: Page, locale: string) {
  // signInAs also records the cookie consent the banner would otherwise ask for.
  await signInAs(page, { id: MEMBER.userId, email: MEMBER.email, tenantId: MEMBER.tenantId, role: MEMBER.role });
  const url = pageUrl(locale);
  await page.goto(url);
  await page.waitForURL(`**${url}`, { timeout: 30_000 });
}

const EXPECTED_HOSTS: Record<string, string> = {
  ft: 'ec.europa.eu',
  een: 'een.ec.europa.eu',
  idealist: 'www.ideal-ist.eu',
  greenet: 'greenet-partner-search-tool.b2match.io',
};

// NG-525: the mailto draft needs the five Q7 parts on the tenant (a missing part closes the link).
// The demo tenant's settings are remembered in beforeAll and put back in afterAll.
const Q7_SETTINGS = {
  senderOrganization: 'K4 Gönderen Kurum',
  senderPerson: 'K4 Koordinatör',
  dataSource: 'Kurumların kamuya açık iletişim bilgileri',
  purpose: 'Ortaklık ve proje konsorsiyumu daveti',
  privacyPolicyUrl: 'https://example.com/gizlilik',
} as const;
let tenantSettingsBefore: unknown = null;

test.describe('M1 partner card — K4 outreach', () => {
  test.beforeAll(async () => {
    await seedIdentity({ ...MEMBER, workspaceIds: [] });
    await seed();
    const tenant = await prisma.tenant.findUnique({ where: { id: MEMBER.tenantId }, select: { settings: true } });
    tenantSettingsBefore = tenant?.settings ?? null;
    await prisma.tenant.update({
      where: { id: MEMBER.tenantId },
      data: {
        settings: { ...((tenantSettingsBefore ?? {}) as Record<string, unknown>), firstContact: Q7_SETTINGS } as never,
      },
    });
  });
  test.afterAll(async () => {
    await prisma.tenant.update({ where: { id: MEMBER.tenantId }, data: { settings: (tenantSettingsBefore ?? {}) as never } });
    await rollback();
    await cleanupIdentity([MEMBER.userId]);
    await prisma.$disconnect();
  });

  for (const locale of ['tr', 'en'] as const) {
    test(`external search links and e-mail templates work (${locale})`, async ({ page, context }) => {
      await context.grantPermissions(['clipboard-read', 'clipboard-write']);

      // Mock external domains to prevent network timeout flakiness; fulfill with empty response
      // so navigation completes without hitting the real sites. This keeps the URL change for
      // waitForURL while avoiding the external dependency.
      const mockFulfill = { status: 200, body: '' };
      await context.route('https://ec.europa.eu/**', route => route.fulfill(mockFulfill));
      await context.route('https://een.ec.europa.eu/**', route => route.fulfill(mockFulfill));
      await context.route('https://www.ideal-ist.eu/**', route => route.fulfill(mockFulfill));
      await context.route('https://greenet-partner-search-tool.b2match.io/**', route => route.fulfill(mockFulfill));

      await signIn(page, locale);

      const search = page.getByTestId('partner-outreach-search');
      await expect(search).toBeVisible();
      await page.screenshot({ path: `${SHOTS}/01-outreach-${locale}.png`, fullPage: true });

      // Every link: right host, new tab, no opener/referrer, no personal data.
      for (const [id, host] of Object.entries(EXPECTED_HOSTS)) {
        const a = page.getByTestId(`outreach-link-${id}`).locator('a');
        await expect(a).toHaveAttribute('target', '_blank');
        await expect(a).toHaveAttribute('rel', 'noopener noreferrer');
        const href = (await a.getAttribute('href')) ?? '';
        expect(new URL(href).host).toBe(host);
        expect(decodeURIComponent(href)).not.toContain('@');
      }
      // Spec D2 l.14: no LinkedIn link on the card.
      await expect(page.getByTestId('outreach-link-linkedin')).toHaveCount(0);
      await expect(search.locator('a[href*="linkedin"]')).toHaveCount(0);
      await expect(page.getByTestId('outreach-link-ft').locator('a')).toHaveAttribute(
        'href',
        /partner-search\?keywords=K4%20Test%20Hydrogen%20Institute$/,
      );
      await expect(page.getByTestId('outreach-link-idealist').locator('a')).toHaveAttribute(
        'href',
        `https://www.ideal-ist.eu/partner-search?topic_id=${TOPIC}`,
      );

      // A real click opens a new tab (mocked to prevent network timeout flakiness).
      // Validates: (1) click succeeds, (2) opens in new page, (3) no opener (proves target="_blank" + rel="noopener").
      const [popup] = await Promise.all([
        context.waitForEvent('page'),
        page.getByTestId('outreach-link-ft').locator('a').click(),
      ]);
      await popup.waitForURL(/ec\.europa\.eu/, { timeout: 5_000, waitUntil: 'commit' });
      expect(new URL(popup.url()).host).toBe('ec.europa.eu');
      expect(await popup.evaluate(() => window.opener)).toBeNull();
      await popup.close();

      // EEN takes no query: its copy button puts topic + English country on the clipboard.
      await page.getByTestId('outreach-link-een').getByTestId('outreach-copy').click();
      expect(await page.evaluate(() => navigator.clipboard.readText())).toBe('Hydrogen valleys Germany');

      // E-mail template: fill, switch language, copy, check mailto.
      const email = page.getByTestId('partner-outreach-email');
      await email.scrollIntoViewIfNeeded();
      await email.locator('input').nth(1).fill('HORIZON-CL5-2025-D3-01');
      await email.locator('input').nth(2).fill('H2 Valley Twin');
      const body = page.getByTestId('outreach-body');
      await expect(body).toHaveValue(new RegExp(ORG_NAME));
      await expect(body).toHaveValue(/HORIZON-CL5-2025-D3-01/);
      await expect(body).toHaveValue(/H2 Valley Twin/);
      await expect(body).toHaveValue(locale === 'tr' ? /Sayın/ : /Dear/);

      await email.locator('select').nth(1).selectOption(locale === 'tr' ? 'en' : 'tr');
      await expect(body).toHaveValue(locale === 'tr' ? /Dear/ : /Sayın/);
      await email.locator('select').first().selectOption('followup');
      await expect(page.getByTestId('outreach-subject')).toHaveValue(/HORIZON-CL5-2025-D3-01/);

      await email.getByTestId('outreach-copy').click();
      const copied = await page.evaluate(() => navigator.clipboard.readText());
      expect(copied).toContain('H2 Valley Twin');
      expect(copied).toContain(ORG_NAME);

      const mailto = (await page.getByTestId('outreach-mailto').getAttribute('href')) ?? '';
      expect(mailto.startsWith('mailto:?subject=')).toBe(true);
      await page.screenshot({ path: `${SHOTS}/02-email-${locale}.png`, fullPage: true });
    });
  }

  test('fits a 390px phone without horizontal scroll (tr)', async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    await signIn(page, 'tr');
    await expect(page.getByTestId('partner-outreach-search')).toBeVisible();
    const overflow = await page.evaluate(
      () => document.documentElement.scrollWidth - document.documentElement.clientWidth,
    );
    expect(overflow).toBeLessThanOrEqual(0);
    await page.getByTestId('partner-outreach-search').screenshot({ path: `${SHOTS}/03-outreach-tr-390.png` });
    await page.getByTestId('partner-outreach-email').screenshot({ path: `${SHOTS}/04-email-tr-390.png` });
  });
});
