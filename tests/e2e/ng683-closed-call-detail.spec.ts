import { readFileSync } from 'node:fs';
import path from 'node:path';
import { test, expect, type Locator, type Page } from '@playwright/test';

import { prisma } from '../../src/lib/db';
import { shotsDir } from './fixtures/shots';
import { presentIds, requireId } from '../helpers/teardown-guard';
import { signInAs } from './fixtures/session';
import { expectHydrated } from './fixtures/hydration';

/**
 * NG-683 (TASK-MYA6Q4FXEI3A5) — a call whose deadline has passed reads as CLOSED on the call
 * detail page too, the same as on the list (`effectiveTopicStatus`), and offers no
 * "turn into project opportunity" button: a short TR/EN note stands in its place.
 *
 * Five fixture calls. Three are stored OPEN, so only the deadline decides: passed, ahead, none.
 * Two are stored CLOSED with no deadline or one still ahead: the note must be true for them too,
 * so it may not speak of a passed deadline. Each one is checked in TR and EN, at 390 and 1440
 * wide, in the light and the dark theme, on the detail page and on the list row; the badge is
 * green for an open call and grey for a closed one in both places.
 */

const SHOTS = shotsDir('NG-683-screenshots');
const MESSAGES = {
  tr: JSON.parse(readFileSync(path.join(__dirname, '../../messages/tr.json'), 'utf8')),
  en: JSON.parse(readFileSync(path.join(__dirname, '../../messages/en.json'), 'utf8')),
} as const;

const DAY = 24 * 60 * 60 * 1000;
/** 14:00 UTC, `days` days from this run (14:00 UTC is an instant that holds on every date). */
const atDays = (days: number) => {
  const d = new Date(Date.now() + days * DAY);
  d.setUTCHours(14, 0, 0, 0);
  return d;
};
const PAST = atDays(-30);
const FUTURE = atDays(30);

const PROGRAMME = 'NG683E2E';
const CALL = 'ng683-e2e-call';

const SCENARIOS = [
  {
    key: 'past',
    topic: 'NG683-E2E-PAST',
    title: 'NG-683 e2e topic: deadline passed',
    storedStatus: 'OPEN' as const,
    deadlines: [{ stage: 1, at: PAST.toISOString(), tz: 'Europe/Brussels' }],
    nextDeadlineAt: PAST,
    listStatus: 'CLOSED' as const,
    expectedStatus: 'CLOSED' as const,
  },
  {
    key: 'future',
    topic: 'NG683-E2E-FUTURE',
    title: 'NG-683 e2e topic: deadline ahead',
    storedStatus: 'OPEN' as const,
    deadlines: [{ stage: 1, at: FUTURE.toISOString(), tz: 'Europe/Brussels' }],
    nextDeadlineAt: FUTURE,
    listStatus: 'OPEN' as const,
    expectedStatus: 'OPEN' as const,
  },
  {
    key: 'nodl',
    topic: 'NG683-E2E-NODL',
    title: 'NG-683 e2e topic: no deadline',
    storedStatus: 'OPEN' as const,
    deadlines: [] as Array<{ stage: number; at: string; tz: string }>,
    nextDeadlineAt: null,
    listStatus: 'OPEN' as const,
    expectedStatus: 'OPEN' as const,
  },
  {
    key: 'closed-nodl',
    topic: 'NG683-E2E-CLOSED-NODL',
    title: 'NG-683 e2e topic: closed at source, undated',
    storedStatus: 'CLOSED' as const,
    deadlines: [] as Array<{ stage: number; at: string; tz: string }>,
    nextDeadlineAt: null,
    listStatus: 'CLOSED' as const,
    expectedStatus: 'CLOSED' as const,
  },
  {
    key: 'closed-future',
    topic: 'NG683-E2E-CLOSED-FUTURE',
    title: 'NG-683 e2e topic: closed at source early',
    storedStatus: 'CLOSED' as const,
    deadlines: [{ stage: 1, at: FUTURE.toISOString(), tz: 'Europe/Brussels' }],
    nextDeadlineAt: FUTURE,
    listStatus: 'CLOSED' as const,
    expectedStatus: 'CLOSED' as const,
  },
] as const;

const OWNER = {
  tenantId: 'ng683-e2e-tenant',
  workspaceId: 'ng683-e2e-ws',
  workspace: 'ng683-e2e',
  userId: 'ng683-e2e-owner',
  email: 'ng683-owner@e2e.nexagrant.test',
};

const TENANTS = [OWNER.tenantId];
const USERS = [OWNER.userId];
const TOPIC_IDS = SCENARIOS.map((s) => s.topic);

async function rollback() {
  for (const topic of TOPIC_IDS) {
    await prisma.topic.deleteMany({ where: { identifier: requireId(topic, 'NG-683 e2e topic') } });
  }
  await prisma.call.deleteMany({ where: { id: CALL } });
  await prisma.programme.deleteMany({ where: { id: PROGRAMME } });
  await prisma.relationship.deleteMany({ where: { tenantId: { in: presentIds(TENANTS) } } });
  await prisma.membership.deleteMany({ where: { tenantId: { in: presentIds(TENANTS) } } });
  await prisma.moduleState.deleteMany({ where: { tenantId: { in: presentIds(TENANTS) } } });
  await prisma.subscription.deleteMany({ where: { tenantId: { in: presentIds(TENANTS) } } });
  await prisma.workspace.deleteMany({ where: { tenantId: { in: presentIds(TENANTS) } } });
  await prisma.user.deleteMany({ where: { id: { in: presentIds(USERS) } } });
  await prisma.tenant.deleteMany({ where: { id: { in: presentIds(TENANTS) } } });
}

async function seed() {
  await rollback();
  await prisma.programme.create({ data: { id: PROGRAMME, name: 'NG-683 e2e programme', sourceKey: 'fixture' } });
  await prisma.call.create({
    data: { id: CALL, programmeId: PROGRAMME, callIdentifier: 'NG683-E2E-CALL', title: 'NG-683 e2e call' },
  });
  for (const s of SCENARIOS) {
    await prisma.topic.create({
      data: {
        callId: CALL,
        identifier: s.topic,
        title: s.title,
        status: s.storedStatus,
        budgetPerProjectCents: BigInt(300000000),
        numProjects: 4,
        deadlines: s.deadlines,
        nextDeadlineAt: s.nextDeadlineAt,
        keywords: ['e2e'],
        description: 'NG-683 fixture description.',
      },
    });
  }
  await prisma.tenant.create({
    data: { id: OWNER.tenantId, name: 'NG-683 e2e (internal)', slug: OWNER.tenantId, country: 'TR', orgType: 'SME' },
  });
  await prisma.subscription.create({ data: { tenantId: OWNER.tenantId, planId: 'pro', status: 'ACTIVE' } });
  // M5 (the opportunity button) and M1 (the partner and similar-project boxes) are on.
  await prisma.moduleState.createMany({
    data: [
      { tenantId: OWNER.tenantId, moduleId: 'M1', status: 'ON', changedBy: 'ng-683 e2e fixture' },
      { tenantId: OWNER.tenantId, moduleId: 'M5', status: 'ON', changedBy: 'ng-683 e2e fixture' },
    ],
  });
  await prisma.workspace.create({
    data: { id: OWNER.workspaceId, tenantId: OWNER.tenantId, name: 'NG-683 workspace', slug: OWNER.workspace },
  });
  await prisma.user.create({ data: { id: OWNER.userId, email: OWNER.email, name: 'NG-683 owner', locale: 'tr' } });
  await prisma.membership.create({
    data: { tenantId: OWNER.tenantId, userId: OWNER.userId, role: 'TENANT_OWNER', workspaceIds: [OWNER.workspaceId] },
  });
}

async function signIn(page: Page) {
  await signInAs(page, { id: OWNER.userId, email: OWNER.email, tenantId: OWNER.tenantId, role: 'TENANT_OWNER' });
}

const WIDTHS = [390, 1440] as const;
const LOCALES = ['tr', 'en'] as const;
const THEMES = ['light', 'dark'] as const;

const setTheme = (page: Page, baseURL: string, theme: (typeof THEMES)[number]) =>
  page.context().addCookies([{ name: 'fabrika-theme', value: theme, url: baseURL }]);

/** The hue a visitor sees in the badge text, read from the painted pixel: green, grey or another. */
const badgeHue = (badge: Locator) =>
  badge.evaluate((el) => {
    const ctx = document.createElement('canvas').getContext('2d')!;
    ctx.fillStyle = getComputedStyle(el).color;
    ctx.fillRect(0, 0, 1, 1);
    const [r, g, b] = ctx.getImageData(0, 0, 1, 1).data as unknown as [number, number, number];
    if (Math.max(r, g, b) - Math.min(r, g, b) < 50) return 'grey';
    return g > r && g > b ? 'green' : `rgb(${r}, ${g}, ${b})`;
  });

test.describe('NG-683 closed call detail', () => {
  test.describe.configure({ mode: 'serial' });
  test.setTimeout(240_000);

  test.beforeAll(seed);
  test.afterAll(async () => {
    await rollback();
    await prisma.$disconnect();
  });

  for (const s of SCENARIOS) {
    for (const locale of LOCALES) {
      const m = MESSAGES[locale];
      const badge = m.callsPage[`status${s.expectedStatus === 'OPEN' ? 'Open' : 'Closed'}`] as string;
      const addLabel = m.callDetails.addButton as string;

      test(`${s.key} ${locale}: detail and list show ${s.expectedStatus}; button only when open`, async ({ page, baseURL }) => {
        await signIn(page);
        const ws = OWNER.workspace;

        const hue = s.expectedStatus === 'OPEN' ? 'green' : 'grey';

        for (const theme of THEMES) for (const width of WIDTHS) {
          await setTheme(page, baseURL!, theme);
          await page.setViewportSize({ width, height: 900 });
          await page.goto(`/${locale}/${ws}/cagrilar/${s.topic}`);
          await page.waitForURL(`**/${locale}/${ws}/cagrilar/${s.topic}**`, { timeout: 30_000 });
          await expectHydrated(page.getByRole('heading', { name: s.title }));

          // The detail badge carries the status a visitor should see, not the stored one.
          await expect(page.locator('html')).toHaveAttribute('data-theme', theme);
          await expect(page.getByTestId('call-status-badge')).toHaveText(badge);
          expect(await badgeHue(page.getByTestId('call-status-badge')), `${theme}: detail badge hue`).toBe(hue);

          const addButton = page.getByRole('button', { name: addLabel });
          if (s.expectedStatus === 'CLOSED') {
            await expect(addButton).toHaveCount(0);
            // Short note in place of the button, TR or EN as the screen's locale.
            await expect(page.getByTestId('call-closed-note')).toHaveText(m.callDetails.closedNote as string);
            // True for every closed call: an undated one has no deadline that could have passed.
            await expect(page.getByTestId('call-closed-note')).not.toContainText(/son tarih|deadline/i);
          } else {
            await expect(addButton).toBeVisible();
            await expect(page.getByTestId('call-closed-note')).toHaveCount(0);
          }
          await page.screenshot({ path: path.join(SHOTS, `${s.key}-detail-${locale}-${width}-${theme}.png`), fullPage: true });
        }

        // The list row for the same call shows the same status. The list reads the live SEDIA search
        // (/api/cagrilar), not the fixture rows, so that route is answered here with the fixture
        // topics as the stored rows carry them, and the list applies the same effective-status rule.
        await page.route('**/api/cagrilar?**', async (route) => {
          await route.fulfill({
            json: {
              success: true,
              totalResults: SCENARIOS.length,
              pageNumber: 1,
              pageSize: 20,
              translated: true,
              topics: SCENARIOS.map((x) => ({
                identifier: x.topic,
                callIdentifier: 'NG683-E2E-CALL',
                title: x.title,
                description: 'NG-683 fixture description.',
                status: x.storedStatus,
                deadlines: x.deadlines,
                nextDeadlineAt: x.nextDeadlineAt ? x.nextDeadlineAt.toISOString() : null,
                budgetPerProjectCents: 300000000,
                numProjects: 4,
                typeOfAction: null,
                keywords: ['e2e'],
              })),
            },
          });
        });
        await page.setViewportSize({ width: 1440, height: 900 });
        for (const theme of THEMES) {
          await setTheme(page, baseURL!, theme);
          await page.goto(`/${locale}/${ws}/cagrilar?status=${s.listStatus}`);
          const row = page.getByRole('row').filter({ hasText: s.title });
          await expect(row).toHaveCount(1, { timeout: 30_000 });
          await expect(page.locator('html')).toHaveAttribute('data-theme', theme);
          const listBadge = row.getByText(badge, { exact: true });
          await expect(listBadge).toBeVisible();
          expect(await badgeHue(listBadge), `${theme}: list badge hue`).toBe(hue);
        }
      });
    }
  }
});
