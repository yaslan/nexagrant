import { test, expect, type Page } from '@playwright/test';

import { prisma } from '../../src/lib/db';
import { getWorkspaceRoute } from '../../src/lib/routes';
import { shotsDir } from './fixtures/shots';
import { expectHydrated } from './fixtures/hydration';
import { signInAs } from './fixtures/session';
import tr from '../../messages/tr.json';
import en from '../../messages/en.json';

/**
 * NG-658 — the call detail button ("Proje Fırsatına Dönüştür") in a real browser, over the real
 * server actions and database.
 *
 *  - M5 closed: no button; a short note; the Modules link for a role that may change modules;
 *  - M5 open: one click makes one opportunity and lands on the pipeline; a second page that still
 *    shows the button gets OPPORTUNITY_EXISTS and then the link to that opportunity; two clicks at
 *    the same moment make one opportunity.
 *
 * Only the database is counted (the authoritative answer). Screenshots go to the folder named by
 * E2E_SHOTS_ROOT (the NG-658 run sets it to docs/artifacts).
 */

const SHOTS = shotsDir('NG-658');

const F = {
  tenantId: 'ng658-e2e-tenant',
  workspaceId: 'ng658-e2e-workspace',
  workspaceSlug: 'ng658-e2e',
  userId: 'ng658-e2e-user',
  email: 'ng658-e2e@fabrika.test',
  name: 'NG-658 Sahibi',
  programmeId: 'E2E-NG658',
  callIdentifier: 'E2E-NG658-2027-01',
  code: 'E2E-NG658-2027-01-CALL-01',
  title: 'E2E NG-658: kültürel miras için döngüsel zanaat',
} as const;

const SIZES = [
  { name: '1440', width: 1440, height: 900 },
  { name: '360', width: 360, height: 780 },
] as const;

const LOCALES = [
  { locale: 'tr', messages: tr },
  { locale: 'en', messages: en },
] as const;

async function setModuleM5(status: 'ON' | 'OFF') {
  await prisma.moduleState.upsert({
    where: { tenantId_moduleId: { tenantId: F.tenantId, moduleId: 'M5' } },
    update: { status },
    create: { tenantId: F.tenantId, moduleId: 'M5', status, changedBy: 'NG-658 e2e' },
  });
}

async function countOpportunities() {
  return prisma.opportunity.count({ where: { tenantId: F.tenantId, topicId: F.code } });
}

function callPath(locale: string) {
  return getWorkspaceRoute('callDetail', locale, F.workspaceSlug, encodeURIComponent(F.code));
}

async function signIn(page: Page) {
  await signInAs(page, { id: F.userId, email: F.email, name: F.name, role: 'TENANT_OWNER', tenantId: F.tenantId });
}

test.beforeAll(async () => {
  await prisma.tenant.upsert({
    where: { id: F.tenantId },
    update: {},
    create: { id: F.tenantId, name: 'NG-658 E2E', slug: F.tenantId, country: 'TR', orgType: 'SME' },
  });
  await prisma.workspace.upsert({
    where: { id: F.workspaceId },
    update: {},
    create: { id: F.workspaceId, tenantId: F.tenantId, name: 'NG-658 E2E', slug: F.workspaceSlug },
  });
  await prisma.user.upsert({
    where: { id: F.userId },
    update: { email: F.email, name: F.name },
    create: { id: F.userId, email: F.email, name: F.name, locale: 'tr' },
  });
  await prisma.membership.upsert({
    where: { tenantId_userId: { tenantId: F.tenantId, userId: F.userId } },
    update: { role: 'TENANT_OWNER', workspaceIds: [F.workspaceId] },
    create: { userId: F.userId, tenantId: F.tenantId, role: 'TENANT_OWNER', workspaceIds: [F.workspaceId] },
  });
  await prisma.programme.upsert({
    where: { id: F.programmeId },
    update: {},
    create: { id: F.programmeId, name: 'NG-658 E2E programme', sourceKey: 'sedia' },
  });
  const call = await prisma.call.upsert({
    where: { callIdentifier: F.callIdentifier },
    update: { currency: 'EUR' },
    create: { programmeId: F.programmeId, callIdentifier: F.callIdentifier, title: 'NG-658 fixture', currency: 'EUR' },
  });
  const topic = {
    callId: call.id,
    title: F.title,
    status: 'OPEN' as const,
    deadlines: [{ stage: 1, at: '2099-02-10T16:00:00.000Z', tz: 'Europe/Brussels' }],
    nextDeadlineAt: new Date('2099-02-10T16:00:00.000Z'),
  };
  await prisma.topic.upsert({
    where: { identifier: F.code },
    update: topic,
    create: { identifier: F.code, ...topic },
  });
});

test.beforeEach(async () => {
  await prisma.opportunity.deleteMany({ where: { tenantId: F.tenantId } });
});

test.afterAll(async () => {
  await prisma.opportunity.deleteMany({ where: { tenantId: F.tenantId } });
  await prisma.topic.deleteMany({ where: { identifier: F.code } });
  await prisma.call.deleteMany({ where: { callIdentifier: F.callIdentifier } });
  await prisma.programme.deleteMany({ where: { id: F.programmeId } });
  await prisma.membership.deleteMany({ where: { tenantId: F.tenantId } });
  await prisma.user.deleteMany({ where: { id: F.userId } });
  await prisma.moduleState.deleteMany({ where: { tenantId: F.tenantId } });
  await prisma.workspace.deleteMany({ where: { id: F.workspaceId } });
  await prisma.tenant.deleteMany({ where: { id: F.tenantId } });
  await prisma.$disconnect();
});

for (const { locale, messages } of LOCALES) {
  const label = messages.callDetails.addButton;
  const pipelinePath = getWorkspaceRoute('pipeline', locale, F.workspaceSlug);

  test.describe(`${locale}`, () => {
    test('M5 closed: no button, a short note and the Modules link; nothing is written', async ({ page }) => {
      await setModuleM5('OFF');
      await signIn(page);
      for (const size of SIZES) {
        await page.setViewportSize({ width: size.width, height: size.height });
        await page.goto(callPath(locale));
        await expect(page.getByText(messages.callDetails.moduleOffNote)).toBeVisible({ timeout: 30_000 });
        await expect(page.getByRole('button', { name: label, exact: true })).toHaveCount(0);
        await expect(page.getByRole('link', { name: messages.callDetails.moduleOffOpenSettings })).toBeVisible();
        await page.screenshot({ path: `${SHOTS}/${locale}-${size.name}-m5-closed.png`, fullPage: true });
      }
      expect(await countOpportunities()).toBe(0);
    });

    test('M5 open: one click makes one opportunity and lands on the pipeline', async ({ page }) => {
      await setModuleM5('ON');
      await signIn(page);
      await page.setViewportSize({ width: SIZES[0].width, height: SIZES[0].height });
      await page.goto(callPath(locale));

      const button = page.getByRole('button', { name: label, exact: true });
      await expect(button).toBeVisible({ timeout: 30_000 });
      await expectHydrated(button);
      await page.screenshot({ path: `${SHOTS}/${locale}-1440-m5-open-button.png`, fullPage: true });

      await button.click();
      await page.waitForURL(`**${pipelinePath}`, { timeout: 30_000 });
      expect(await countOpportunities()).toBe(1);
    });

    test('M5 open: a second page still showing the button gets the existing opportunity, not a second one', async ({ page }) => {
      await setModuleM5('ON');
      await signIn(page);
      const second = await page.context().newPage();
      await signIn(second);
      try {
        await page.goto(callPath(locale));
        await second.goto(callPath(locale));
        const firstButton = page.getByRole('button', { name: label, exact: true });
        const secondButton = second.getByRole('button', { name: label, exact: true });
        await expect(firstButton).toBeVisible({ timeout: 30_000 });
        await expect(secondButton).toBeVisible({ timeout: 30_000 });

        await firstButton.click();
        await page.waitForURL(`**${pipelinePath}`, { timeout: 30_000 });
        expect(await countOpportunities()).toBe(1);

        await secondButton.click();
        await expect(second.getByText(messages.callDetails.opportunityExists)).toBeVisible({ timeout: 30_000 });
        await expect(second.getByRole('button', { name: label, exact: true })).toHaveCount(0);
        await expect(second.getByRole('link', { name: messages.callDetails.opportunityExistsLink })).toBeVisible();
        await second.setViewportSize({ width: SIZES[1].width, height: SIZES[1].height });
        await second.screenshot({ path: `${SHOTS}/${locale}-360-m5-open-existing.png`, fullPage: true });
        expect(await countOpportunities()).toBe(1);
      } finally {
        await second.close();
      }
    });

    test('M5 open: two clicks at the same moment make one opportunity', async ({ page }) => {
      await setModuleM5('ON');
      await signIn(page);
      const second = await page.context().newPage();
      await signIn(second);
      try {
        await page.goto(callPath(locale));
        await second.goto(callPath(locale));
        const firstButton = page.getByRole('button', { name: label, exact: true });
        const secondButton = second.getByRole('button', { name: label, exact: true });
        await expect(firstButton).toBeVisible({ timeout: 30_000 });
        await expect(secondButton).toBeVisible({ timeout: 30_000 });

        await Promise.all([firstButton.click(), secondButton.click()]);
        // Both requests have answered when each page has left the button: one redirects to the
        // pipeline, the other shows the link to the existing opportunity.
        await expect
          .poll(
            async () =>
              (await page.url()).includes(pipelinePath) ||
              (await second.getByRole('link', { name: messages.callDetails.opportunityExistsLink }).count()) > 0,
            { timeout: 30_000 },
          )
          .toBe(true);
        expect(await countOpportunities()).toBe(1);
      } finally {
        await second.close();
      }
    });
  });
}
