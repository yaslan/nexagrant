import { readFileSync } from 'node:fs';
import path from 'node:path';
import { test, expect, type Page } from '@playwright/test';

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
 * Three fixture calls: a passed deadline, a future deadline, and no deadline at all. Each one is
 * checked in TR and EN, at 390 and 1440 wide, on the detail page and on the list row.
 * The stored status is OPEN in every fixture: only the deadline decides the screen's status.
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
    deadlines: [{ stage: 1, at: PAST.toISOString(), tz: 'Europe/Brussels' }],
    nextDeadlineAt: PAST,
    listStatus: 'CLOSED' as const,
    expectedStatus: 'CLOSED' as const,
  },
  {
    key: 'future',
    topic: 'NG683-E2E-FUTURE',
    title: 'NG-683 e2e topic: deadline ahead',
    deadlines: [{ stage: 1, at: FUTURE.toISOString(), tz: 'Europe/Brussels' }],
    nextDeadlineAt: FUTURE,
    listStatus: 'OPEN' as const,
    expectedStatus: 'OPEN' as const,
  },
  {
    key: 'nodl',
    topic: 'NG683-E2E-NODL',
    title: 'NG-683 e2e topic: no deadline',
    deadlines: [] as Array<{ stage: number; at: string; tz: string }>,
    nextDeadlineAt: null,
    listStatus: 'OPEN' as const,
    expectedStatus: 'OPEN' as const,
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
        // The stored status stays OPEN for all three: the passed deadline alone must close it.
        status: 'OPEN',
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

      test(`${s.key} ${locale}: detail and list show ${s.expectedStatus}; button only when open`, async ({ page }) => {
        await signIn(page);
        const ws = OWNER.workspace;

        for (const width of WIDTHS) {
          await page.setViewportSize({ width, height: 900 });
          await page.goto(`/${locale}/${ws}/cagrilar/${s.topic}`);
          await page.waitForURL(`**/${locale}/${ws}/cagrilar/${s.topic}**`, { timeout: 30_000 });
          await expectHydrated(page.getByRole('heading', { name: s.title }));

          // The detail badge carries the status a visitor should see, not the stored OPEN.
          await expect(page.getByTestId('call-status-badge')).toHaveText(badge);

          const addButton = page.getByRole('button', { name: addLabel });
          if (s.expectedStatus === 'CLOSED') {
            await expect(addButton).toHaveCount(0);
            // Short note in place of the button, TR or EN as the screen's locale.
            await expect(page.getByTestId('call-closed-note')).toHaveText(m.callDetails.closedNote as string);
          } else {
            await expect(addButton).toBeVisible();
            await expect(page.getByTestId('call-closed-note')).toHaveCount(0);
          }
          await page.screenshot({ path: path.join(SHOTS, `${s.key}-detail-${locale}-${width}.png`), fullPage: true });
        }

        // The list row for the same call shows the same status. The list reads the live SEDIA search
        // (/api/cagrilar), not the fixture rows, so that route is answered here with the three fixture
        // topics as the stored row carries them: the stored status stays OPEN, and the list applies
        // the same effective-status rule to the deadline.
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
                status: 'OPEN',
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
        await page.goto(`/${locale}/${ws}/cagrilar?status=${s.listStatus}`);
        const row = page.getByRole('row').filter({ hasText: s.title });
        await expect(row).toHaveCount(1, { timeout: 30_000 });
        await expect(row).toContainText(badge);
      });
    }
  }
});
