import { test, expect, type Route } from '@playwright/test';

import { prisma } from '../../src/lib/db';
import { formatMinorWhole } from '../../src/lib/money';
import { shotsDir } from './fixtures/shots';
import { expectHydrated } from './fixtures/hydration';
import { signInAs } from './fixtures/session';
import tr from '../../messages/tr.json';

/**
 * NG-454 — "Proje Fırsatına Dönüştür" in the call detail window, in a real browser.
 *
 * The link pointed at the call detail page (`/{ws}/cagrilar/{code}`), and that page answered 404
 * for any topic the nightly K1 run had not stored: its fallback asked SEDIA for the code as free
 * text and five unrelated CREA-* topics came back. The link now opens the pipeline board's own
 * create form (`?fromCall=<code>`), filled on the server from the Topic record: title, code,
 * deadline (UTC + its zone) and budget (minor units + currency). Saving lands the card in G0.
 *
 * Hermetic: the topic is a fixture row in Postgres and `/api/cagrilar` is answered by
 * `page.route`. The SEDIA exact-code lookup for a topic that is NOT stored is pinned by
 * tests/calls-resolve-topic.test.ts (red on the old free-text lookup) and was checked by hand
 * against the live portal with HORIZON-CL2-2027-01-HERITAGE-03 (docs/agent-results/NG-454-coe-gnd.md).
 */
const SHOTS = shotsDir('NG-454-screenshots');

const F = {
  tenantId: 'ng454-e2e-tenant',
  workspaceId: 'ng454-e2e-workspace',
  workspaceSlug: 'ng454-e2e',
  userId: 'ng454-e2e-user',
  email: 'ng454-e2e@fabrika.test',
  name: 'Ece Dönüştür',
  programmeId: 'E2E-NG454',
  callIdentifier: 'E2E-NG454-2027-01',
  code: 'E2E-NG454-2027-01-HERITAGE-03',
  title: 'E2E NG-454: kültürel miras için döngüsel zanaat',
  deadlineAt: '2099-02-10T16:00:00.000Z',
  budgetCents: 350_000_000,
} as const;

const T = tr.pipeline.board;

const API_TOPICS = {
  success: true,
  totalResults: 1,
  pageNumber: 1,
  pageSize: 20,
  topics: [
    {
      identifier: F.code,
      title: F.title,
      status: 'OPEN',
      typeOfAction: 'RIA',
      frameworkProgramme: '43108390',
      callIdentifier: F.callIdentifier,
      callTitle: 'NG-454 fixture',
      isLumpSum: false,
      isTwoStage: false,
      budgetPerProjectCents: F.budgetCents,
      deadlines: [{ stage: 1, at: F.deadlineAt, tz: 'Europe/Brussels' }],
      nextDeadlineAt: F.deadlineAt,
      keywords: [],
      sourceUrl: 'https://example.invalid/ng454',
    },
  ],
};

test.beforeAll(async () => {
  await prisma.tenant.upsert({
    where: { id: F.tenantId },
    update: {},
    create: { id: F.tenantId, name: 'NG-454 E2E', slug: F.tenantId, country: 'TR', orgType: 'SME' },
  });
  await prisma.workspace.upsert({
    where: { id: F.workspaceId },
    update: {},
    create: { id: F.workspaceId, tenantId: F.tenantId, name: 'NG-454 E2E', slug: F.workspaceSlug },
  });
  await prisma.moduleState.upsert({
    where: { tenantId_moduleId: { tenantId: F.tenantId, moduleId: 'M5' } },
    update: { status: 'ON' },
    create: { tenantId: F.tenantId, moduleId: 'M5', status: 'ON', changedBy: 'NG-454 e2e' },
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
    create: { id: F.programmeId, name: 'NG-454 E2E programme', sourceKey: 'sedia' },
  });
  const call = await prisma.call.upsert({
    where: { callIdentifier: F.callIdentifier },
    update: { currency: 'EUR' },
    create: { programmeId: F.programmeId, callIdentifier: F.callIdentifier, title: 'NG-454 fixture', currency: 'EUR' },
  });
  const topic = {
    callId: call.id,
    title: F.title,
    status: 'OPEN' as const,
    deadlines: [{ stage: 1, at: F.deadlineAt, tz: 'Europe/Brussels' }],
    nextDeadlineAt: new Date(F.deadlineAt),
    budgetPerProjectCents: BigInt(F.budgetCents),
  };
  await prisma.topic.upsert({
    where: { identifier: F.code },
    update: topic,
    create: { identifier: F.code, ...topic },
  });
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

async function signIn(page: import('@playwright/test').Page) {
  await signInAs(page, { id: F.userId, email: F.email, name: F.name, role: 'TENANT_OWNER', tenantId: F.tenantId });
}

test('call → "Proje Fırsatına Dönüştür" → filled form → save → card in G0', async ({ page }) => {
  await page.route('**/api/cagrilar?**', (route: Route) => route.fulfill({ json: API_TOPICS }));
  await signIn(page);
  await page.goto(`/tr/${F.workspaceSlug}/cagrilar`);

  const titleButton = page.getByRole('button', { name: F.title, exact: true });
  await expect(titleButton).toBeVisible({ timeout: 30_000 });
  await expectHydrated(titleButton);
  await titleButton.click();

  const convert = page.getByTestId('call-convert-to-opportunity');
  await expect(convert).toBeVisible();
  await expect(convert).toHaveText(tr.callsPage.convertToOpportunity);
  await page.screenshot({ path: `${SHOTS}/01-call-modal.png`, fullPage: true });

  await convert.click();

  // The board, not the call detail page, and not a 404.
  await page.waitForURL(`**/tr/${F.workspaceSlug}/firsatlar?fromCall=${F.code}`, { timeout: 30_000 });
  const form = page.getByTestId('pipeline-create-form');
  await expect(form).toBeVisible({ timeout: 30_000 });
  await expect(page.getByTestId('pipeline-create-title')).toHaveValue(F.title);
  await expect(page.getByTestId('pipeline-create-topic')).toHaveValue(F.code);
  await expect(page.getByTestId('pipeline-create-call-code')).toHaveText(F.code);
  const deadline = page.getByTestId('pipeline-create-call-deadline');
  await expect(deadline).toContainText(tr.callDetails.timeBrusselsLabel);
  await expect(deadline).toContainText('2099');
  await expect(page.getByTestId('pipeline-create-call-budget')).toHaveText(
    formatMinorWhole(F.budgetCents, 'EUR', 'tr'),
  );
  await expect(page.getByTestId('pipeline-create-from-call')).toContainText(T.fromCall.heading);
  await page.screenshot({ path: `${SHOTS}/02-prefilled-form.png`, fullPage: true });

  const submit = form.getByRole('button', { name: T.create });
  await expectHydrated(submit);
  await submit.click();

  // Saved: the form closes, the card sits in G0, and `?fromCall` is gone so a reload does not
  // open the form again.
  await expect(form).toBeHidden({ timeout: 30_000 });
  await expect(page.getByTestId('pipeline-column-G0').getByText(F.title)).toBeVisible({ timeout: 20_000 });
  await expect(page).toHaveURL(new RegExp(`/tr/${F.workspaceSlug}/firsatlar$`));
  await page.screenshot({ path: `${SHOTS}/03-card-in-g0.png`, fullPage: true });

  const rows = await prisma.opportunity.findMany({
    where: { tenantId: F.tenantId, deletedAt: null },
    select: { title: true, stage: true, topicId: true, workspaceId: true },
  });
  expect(rows).toEqual([{ title: F.title, stage: 'G0', topicId: F.code, workspaceId: F.workspaceId }]);

  // A reload shows the stored card, with no form open.
  await page.reload();
  await expect(page.getByTestId('pipeline-column-G0').getByText(F.title)).toBeVisible({ timeout: 30_000 });
  await expect(page.getByTestId('pipeline-create-form')).toHaveCount(0);
});

test('a ?fromCall value that is not a topic code is ignored: no form, nothing echoed', async ({ page }) => {
  await signIn(page);
  const junk = '<img src=x onerror=alert(1)>';
  await page.goto(`/tr/${F.workspaceSlug}/firsatlar?fromCall=${encodeURIComponent(junk)}`);
  await expect(page.getByTestId(`pipeline-column-G0`)).toBeVisible({ timeout: 30_000 });
  await expect(page.getByTestId('pipeline-create-form')).toHaveCount(0);
  await expect(page.getByText(junk)).toHaveCount(0);
});
