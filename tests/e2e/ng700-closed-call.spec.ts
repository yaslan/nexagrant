import { test, expect, type Page, type Route } from '@playwright/test';

import { prisma } from '../../src/lib/db';
import { getWorkspaceRoute } from '../../src/lib/routes';
import { shotsDir } from './fixtures/shots';
import { expectHydrated } from './fixtures/hydration';
import { signInAs } from './fixtures/session';
import tr from '../../messages/tr.json';
import en from '../../messages/en.json';

/**
 * NG-700 — a closed call takes no new project opportunity, in a real browser and over the real
 * server actions and database.
 *
 *  - the call list shows no "convert to opportunity" link for a closed call (the open one keeps it);
 *  - a call that closes while its detail page is still open: the button is still there, the click is
 *    refused by the server, the window says the call is closed, and no row is written;
 *  - the manual form with a closed call's code: refused, the message sits inside the open form and is
 *    on top of the backdrop (hit-tested), no row written;
 *  - the "?fromCall=" address of a closed call: the form opens filled, and saving is refused the same way.
 *
 * Screenshots go to the folder named by E2E_SHOTS_ROOT (the NG-700 run sets it to docs/artifacts).
 */

const SHOTS = shotsDir('NG-700');

const F = {
  tenantId: 'ng700-e2e-tenant',
  workspaceId: 'ng700-e2e-workspace',
  workspaceSlug: 'ng700-e2e',
  userId: 'ng700-e2e-user',
  email: 'ng700-e2e@fabrika.test',
  name: 'NG-700 Sahibi',
  programmeId: 'E2E-NG700',
  callIdentifier: 'E2E-NG700-2027-01',
  closedCode: 'E2E-NG700-2027-01-CLOSED-01',
  closedTitle: 'E2E NG-700: kapanmış çağrı, sunucu reddi',
  liveCode: 'E2E-NG700-2027-01-LIVE-01',
  liveTitle: 'E2E NG-700: açık çağrı, fırsat eklenebilir',
  racedCode: 'E2E-NG700-2027-01-RACE-01',
  racedTitle: 'E2E NG-700: sayfa açıkken kapanan çağrı',
  futureAt: '2099-02-10T16:00:00.000Z',
  pastAt: '2020-02-10T16:00:00.000Z',
} as const;

const CODES = [F.closedCode, F.liveCode, F.racedCode] as const;

const SIZES = [{ name: '1440', width: 1440, height: 900 }] as const;
const MOBILE = { name: '390', width: 390, height: 844 } as const;

/**
 * The refusal must be READABLE: an alert inside the open create form whose centre point is that
 * alert (or one of its own nodes) when hit-tested. A toast on the board sits behind the <dialog>'s
 * backdrop, so the text is in the DOM but another element is on top of it at that point.
 */
async function expectReadableInForm(page: Page, text: string) {
  const alert = page.getByTestId('pipeline-create-form').getByRole('alert').filter({ hasText: text });
  await expect(alert).toBeVisible({ timeout: 30_000 });
  const onTop = await alert.evaluate((el) => {
    const r = el.getBoundingClientRect();
    const hit = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2);
    return hit !== null && (hit === el || el.contains(hit));
  });
  expect(onTop, `the refusal "${text}" is covered by another element`).toBe(true);
  expect(await page.getByTestId('pipeline-toast').count()).toBe(0);
}

const LOCALES = [
  { locale: 'tr', messages: tr },
  { locale: 'en', messages: en },
] as const;

/** The list (`/api/cagrilar`) answers from the mock below: a closed call carries CLOSED here. */
function apiTopic(identifier: string, title: string, status: 'OPEN' | 'CLOSED') {
  return {
    identifier,
    title,
    status,
    typeOfAction: 'RIA',
    frameworkProgramme: '43108390',
    callIdentifier: F.callIdentifier,
    callTitle: 'NG-700 fixture',
    isLumpSum: false,
    isTwoStage: false,
    budgetPerProjectCents: 350_000_000,
    deadlines: [{ stage: 1, at: status === 'CLOSED' ? F.pastAt : F.futureAt, tz: 'Europe/Brussels' }],
    nextDeadlineAt: status === 'CLOSED' ? F.pastAt : F.futureAt,
    keywords: [],
    sourceUrl: 'https://example.invalid/ng700',
  };
}

const API_TOPICS = {
  success: true,
  totalResults: 2,
  pageNumber: 1,
  pageSize: 20,
  topics: [
    apiTopic(F.closedCode, F.closedTitle, 'CLOSED'),
    apiTopic(F.liveCode, F.liveTitle, 'OPEN'),
  ],
};

async function setDeadline(identifier: string, at: string, status: 'OPEN' | 'CLOSED' = 'OPEN') {
  const when = new Date(at);
  await prisma.topic.update({
    where: { identifier },
    data: { nextDeadlineAt: when, deadlines: [{ stage: 1, at, tz: 'Europe/Brussels' }], status },
  });
}

async function countOpportunities(topicId: string) {
  return prisma.opportunity.count({ where: { tenantId: F.tenantId, topicId } });
}

async function signIn(page: Page) {
  await signInAs(page, { id: F.userId, email: F.email, name: F.name, role: 'TENANT_OWNER', tenantId: F.tenantId });
}

test.beforeAll(async () => {
  await prisma.tenant.upsert({
    where: { id: F.tenantId },
    update: {},
    create: { id: F.tenantId, name: 'NG-700 E2E', slug: F.tenantId, country: 'TR', orgType: 'SME' },
  });
  await prisma.workspace.upsert({
    where: { id: F.workspaceId },
    update: {},
    create: { id: F.workspaceId, tenantId: F.tenantId, name: 'NG-700 E2E', slug: F.workspaceSlug },
  });
  await prisma.moduleState.upsert({
    where: { tenantId_moduleId: { tenantId: F.tenantId, moduleId: 'M5' } },
    update: { status: 'ON' },
    create: { tenantId: F.tenantId, moduleId: 'M5', status: 'ON', changedBy: 'NG-700 e2e' },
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
    create: { id: F.programmeId, name: 'NG-700 E2E programme', sourceKey: 'sedia' },
  });
  const call = await prisma.call.upsert({
    where: { callIdentifier: F.callIdentifier },
    update: { currency: 'EUR' },
    create: { programmeId: F.programmeId, callIdentifier: F.callIdentifier, title: 'NG-700 fixture', currency: 'EUR' },
  });
  const rows = [
    { identifier: F.closedCode, title: F.closedTitle, status: 'CLOSED' as const, at: F.pastAt },
    { identifier: F.liveCode, title: F.liveTitle, status: 'OPEN' as const, at: F.futureAt },
    { identifier: F.racedCode, title: F.racedTitle, status: 'OPEN' as const, at: F.futureAt },
  ];
  for (const r of rows) {
    const topic = {
      callId: call.id,
      title: r.title,
      status: r.status,
      deadlines: [{ stage: 1, at: r.at, tz: 'Europe/Brussels' }],
      nextDeadlineAt: new Date(r.at),
      budgetPerProjectCents: BigInt(350_000_000),
    };
    await prisma.topic.upsert({ where: { identifier: r.identifier }, update: topic, create: { identifier: r.identifier, ...topic } });
  }
});

test.beforeEach(async () => {
  await prisma.opportunity.deleteMany({ where: { tenantId: F.tenantId } });
  // Each test starts with the raced call open again; the race test closes it itself.
  await setDeadline(F.racedCode, F.futureAt, 'OPEN');
});

test.afterAll(async () => {
  await prisma.opportunity.deleteMany({ where: { tenantId: F.tenantId } });
  await prisma.topic.deleteMany({ where: { identifier: { in: [...CODES] } } });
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
  const listPath = getWorkspaceRoute('calls', locale, F.workspaceSlug);
  const detailPath = (code: string) =>
    getWorkspaceRoute('callDetail', locale, F.workspaceSlug, encodeURIComponent(code));

  test.describe(locale, () => {
    test('call list: a closed call has no convert link, an open call keeps it', async ({ page }) => {
      await page.route('**/api/cagrilar?**', (route: Route) => route.fulfill({ json: API_TOPICS }));
      await page.route('**/api/calls?**', (route: Route) => route.fulfill({ json: API_TOPICS }));
      await signIn(page);
      for (const size of SIZES) {
        await page.setViewportSize({ width: size.width, height: size.height });
        await page.goto(listPath);

        const closedTitle = page.getByRole('button', { name: F.closedTitle, exact: true });
        await expect(closedTitle).toBeVisible({ timeout: 30_000 });
        await expectHydrated(closedTitle);
        await closedTitle.click();
        await expect(page.getByTestId('call-convert-to-opportunity')).toHaveCount(0);
        await page.screenshot({ path: `${SHOTS}/${locale}-${size.name}-list-closed-no-link.png`, fullPage: true });
        // A fresh page for the open call: the closed call's dialog is still open on this one.
        await page.goto(listPath);
        const liveTitle = page.getByRole('button', { name: F.liveTitle, exact: true });
        await expect(liveTitle).toBeVisible({ timeout: 30_000 });
        await liveTitle.click();
        await expect(page.getByTestId('call-convert-to-opportunity')).toHaveCount(1);
        await page.screenshot({ path: `${SHOTS}/${locale}-${size.name}-list-open-link.png`, fullPage: true });
      }
    });

    test('a call that closes while its detail page is open: the server refuses, the window says so, nothing is written', async ({ page }) => {
      await signIn(page);
      await page.setViewportSize({ width: SIZES[0].width, height: SIZES[0].height });
      await page.goto(detailPath(F.racedCode));

      const button = page.getByRole('button', { name: label, exact: true });
      await expect(button).toBeVisible({ timeout: 30_000 });
      await expectHydrated(button);

      // The call closes in the database after the page was drawn.
      await setDeadline(F.racedCode, F.pastAt, 'OPEN');
      await button.click();

      // The window's own alert (Next.js also has a role=alert node, so match by text).
      const alert = page.getByRole('alert').filter({ hasText: messages.callDetails.addClosedError });
      await expect(alert).toBeVisible({ timeout: 30_000 });
      await page.screenshot({ path: `${SHOTS}/${locale}-1440-detail-refused.png`, fullPage: true });
      expect(await countOpportunities(F.racedCode)).toBe(0);
    });

    test('manual form: a closed call code is refused with the closed-call message, nothing is written', async ({ page }) => {
      for (const size of [SIZES[0], MOBILE]) {
        await signIn(page);
        await page.setViewportSize({ width: size.width, height: size.height });
        await page.goto(pipelinePath);

        const add = page.getByTestId('pipeline-add-G0');
        await expect(add).toBeVisible({ timeout: 30_000 });
        await expectHydrated(add);
        await add.click();

        await page.getByTestId('pipeline-create-title').fill(`${F.closedTitle} (manual)`);
        await page.getByTestId('pipeline-create-topic').fill(F.closedCode);
        const form = page.getByTestId('pipeline-create-form');
        await form.getByRole('button', { name: messages.pipeline.board.create }).click();

        await expectReadableInForm(page, messages.pipeline.createClosedCall);
        await page.screenshot({ path: `${SHOTS}/${locale}-${size.name}-manual-refused.png`, fullPage: true });
        expect(await countOpportunities(F.closedCode)).toBe(0);
      }
    });

    test('?fromCall of a closed call: the form opens filled, saving is refused the same way', async ({ page }) => {
      await signIn(page);
      await page.setViewportSize({ width: SIZES[0].width, height: SIZES[0].height });
      await page.goto(`${pipelinePath}?fromCall=${encodeURIComponent(F.closedCode)}`);

      const form = page.getByTestId('pipeline-create-form');
      await expect(form).toBeVisible({ timeout: 30_000 });
      await expect(page.getByTestId('pipeline-create-topic')).toHaveValue(F.closedCode);
      await form.getByRole('button', { name: messages.pipeline.board.create }).click();

      await expectReadableInForm(page, messages.pipeline.createClosedCall);
      expect(await countOpportunities(F.closedCode)).toBe(0);
    });
  });
}
