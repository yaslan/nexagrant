import { test, expect, type Page } from '@playwright/test';

import { prisma } from '../../src/lib/db';
import { shotsDir } from './fixtures/shots';
import { presentIds } from '../helpers/teardown-guard';
import { signInAs } from './fixtures/session';
import { expectHydrated } from './fixtures/hydration';

/**
 * NG-50 (BE-16) — "Similar funded projects" on the call detail page, in a real
 * browser against a real database.
 *
 * Fixture: one topic, seven CORDIS projects. Five are funded matches (same topic
 * code or same topic in another year), each with a consortium and a budget; one
 * is TERMINATED and one is INTERREG, both with the same code, and must not show.
 * A second topic matches nothing (no_match). The no_data answer cannot be made
 * in a database that holds CORDIS grants, so that case answers the browser's
 * request from a fixture body (the box's reading is the thing under test).
 *
 * Ids start with NG50E2E; removed before and after.
 */

const SHOTS = shotsDir('TASK-MW2STQRE49369-screenshots');

const PROGRAMME = 'NG50E2E';
const CALL = 'ng50-e2e-call';
const TOPIC = 'NG50E2E-CL9-2026-D1-01';
const LONELY = 'NG50E2E-ZZ-2026-Q9-99';

const PRO = {
  tenantId: 'ng50-e2e-pro',
  workspaceId: 'ng50-e2e-pro-ws',
  workspace: 'ng50-pro',
  userId: 'ng50-e2e-pro-user',
  email: 'ng50-pro@e2e.fonbridge.test',
};

const ORGS = [
  { organisationId: 'NG50E2E-ORG-TR', name: 'NG50 Anadolu Teknik Üniversitesi', country: 'TR', activityType: 'HES' },
  { organisationId: 'NG50E2E-ORG-DE', name: 'NG50 Fraunhofer Fixture', country: 'DE', activityType: 'REC' },
  { organisationId: 'NG50E2E-ORG-FR', name: 'NG50 Paris Fixture SME', country: 'FR', activityType: 'PRC', sme: true },
];

async function rollback() {
  await prisma.cordisProject.deleteMany({ where: { id: { startsWith: 'NG50E2E-' } } });
  await prisma.cordisOrganization.deleteMany({ where: { organisationId: { startsWith: 'NG50E2E-' } } });
  await prisma.topic.deleteMany({ where: { identifier: { in: [TOPIC, LONELY] } } });
  await prisma.call.deleteMany({ where: { id: CALL } });
  await prisma.programme.deleteMany({ where: { id: PROGRAMME } });
  await prisma.membership.deleteMany({ where: { tenantId: { in: presentIds([PRO.tenantId]) } } });
  await prisma.moduleState.deleteMany({ where: { tenantId: { in: presentIds([PRO.tenantId]) } } });
  await prisma.subscription.deleteMany({ where: { tenantId: { in: presentIds([PRO.tenantId]) } } });
  await prisma.workspace.deleteMany({ where: { tenantId: { in: presentIds([PRO.tenantId]) } } });
  await prisma.user.deleteMany({ where: { id: { in: presentIds([PRO.userId]) } } });
  await prisma.tenant.deleteMany({ where: { id: { in: presentIds([PRO.tenantId]) } } });
}

async function seed() {
  await rollback();
  await prisma.programme.create({ data: { id: PROGRAMME, name: 'NG-50 e2e programme', sourceKey: 'fixture' } });
  await prisma.call.create({
    data: { id: CALL, programmeId: PROGRAMME, callIdentifier: 'NG50E2E-CALL', title: 'NG-50 e2e call' },
  });
  for (const identifier of [TOPIC, LONELY]) {
    await prisma.topic.create({
      data: {
        callId: CALL,
        identifier,
        // Words that occur in no real CORDIS text, so real rows cannot enter the result.
        title: identifier === TOPIC ? 'NG-50 e2e topic: vorbix plinth' : 'NG-50 e2e topic: qwazzle frond',
        status: 'OPEN',
        deadlines: [],
        keywords: [],
      },
    });
  }
  await prisma.cordisOrganization.createMany({ data: ORGS });

  const project = (n: number, extra: Record<string, unknown> = {}) => ({
    id: `NG50E2E-P${n}`,
    acronym: `NGFIVE${n}`,
    title: `Fixture funded project ${n}`,
    objective: 'Plain fixture text.',
    framework: 'HORIZON',
    status: 'SIGNED',
    startDate: new Date('2024-01-01T00:00:00Z'),
    endDate: new Date('2027-12-31T00:00:00Z'),
    // Whole EUR, as CORDIS stores them: P1 total 5,000,000, EC 4,000,000; each next one 100,000 less.
    totalCost: BigInt(5_000_000 - (n - 1) * 100_000),
    ecMaxContribution: BigInt(4_000_000 - (n - 1) * 100_000),
    ...extra,
  });
  await prisma.cordisProject.createMany({
    data: [
      project(1),
      project(2),
      project(3),
      project(4),
      project(5),
      project(6, { status: 'TERMINATED' }),
      project(7, { framework: 'INTERREG' }),
    ],
  });
  await prisma.cordisProjectTopic.createMany({
    data: [
      { projectId: 'NG50E2E-P1', topicCode: TOPIC },
      { projectId: 'NG50E2E-P2', topicCode: TOPIC },
      { projectId: 'NG50E2E-P3', topicCode: TOPIC },
      { projectId: 'NG50E2E-P4', topicCode: 'NG50E2E-CL9-2024-D1-01' },
      { projectId: 'NG50E2E-P5', topicCode: 'NG50E2E-CL9-2022-D1-01' },
      { projectId: 'NG50E2E-P6', topicCode: TOPIC },
      { projectId: 'NG50E2E-P7', topicCode: TOPIC },
    ],
  });
  const participations = [];
  for (let n = 1; n <= 7; n++) {
    participations.push(
      { projectId: `NG50E2E-P${n}`, organisationId: 'NG50E2E-ORG-TR', role: 'coordinator', order: 1, ecContribution: BigInt(2_000_000) },
      { projectId: `NG50E2E-P${n}`, organisationId: 'NG50E2E-ORG-DE', role: 'participant', order: 2, ecContribution: BigInt(1_000_000) },
      { projectId: `NG50E2E-P${n}`, organisationId: 'NG50E2E-ORG-FR', role: 'participant', order: 3, ecContribution: null },
    );
  }
  await prisma.cordisParticipation.createMany({ data: participations });

  await prisma.tenant.create({
    data: { id: PRO.tenantId, name: 'NG-50 e2e pro (internal)', slug: PRO.tenantId, country: 'TR', orgType: 'SME' },
  });
  await prisma.subscription.create({ data: { tenantId: PRO.tenantId, planId: 'pro', status: 'ACTIVE' } });
  await prisma.moduleState.create({
    data: { tenantId: PRO.tenantId, moduleId: 'M1', status: 'ON', changedBy: 'ng50 e2e fixture' },
  });
  await prisma.workspace.create({
    data: { id: PRO.workspaceId, tenantId: PRO.tenantId, name: 'NG-50 pro', slug: PRO.workspace },
  });
  await prisma.user.create({ data: { id: PRO.userId, email: PRO.email, name: 'NG-50 pro', locale: 'tr' } });
  await prisma.membership.create({
    data: { tenantId: PRO.tenantId, userId: PRO.userId, role: 'TENANT_OWNER', workspaceIds: [PRO.workspaceId] },
  });
}

async function open(page: Page, locale: 'tr' | 'en', topic: string) {
  await signInAs(page, { id: PRO.userId, email: PRO.email, tenantId: PRO.tenantId, role: 'TENANT_OWNER' });
  const path = `/${locale}/${PRO.workspace}/cagrilar/${topic}`;
  await page.goto(path);
  await page.waitForURL(`**${path}**`, { timeout: 30_000 });
  await expectHydrated(page.getByTestId('similar-projects-box'));
}

test.describe('NG-50 similar funded projects', () => {
  test.describe.configure({ mode: 'serial' });
  test.setTimeout(120_000);

  test.beforeAll(seed);
  test.afterAll(async () => {
    await rollback();
    await prisma.$disconnect();
  });

  test('tr: five funded projects with consortium and budget; terminated and INTERREG left out', async ({ page }) => {
    await open(page, 'tr', TOPIC);

    const box = page.getByTestId('similar-projects-box');
    await expect(box.getByRole('heading', { name: 'Benzer fonlanmış projeler' })).toBeVisible();
    await expect(box.getByTestId('similar-projects-count')).toHaveText('5 benzer fonlanmış proje');
    await expect(box.getByTestId('similar-projects-warning')).toHaveCount(0);
    // Ö-1: the searched programmes are named from the API, in Turkish; the Horizon Europe claim stays out.
    await expect(box.getByTestId('similar-projects-attribution')).toHaveText(
      'Kaynak: CORDIS (HORIZON, H2020), Avrupa Komisyonu (CC BY 4.0). Aranan programlar: HORIZON, H2020.',
    );

    const cards = box.getByTestId('similar-project');
    await expect(cards).toHaveCount(5);
    // Same code (4 + family 2 + cluster 1) first, by EC desc; then the two other-year ones.
    await expect(cards.evaluateAll((els) => els.map((e) => e.getAttribute('data-project-id')))).resolves.toEqual([
      'NG50E2E-P1',
      'NG50E2E-P2',
      'NG50E2E-P3',
      'NG50E2E-P4',
      'NG50E2E-P5',
    ]);
    await expect(box.locator('[data-project-id="NG50E2E-P6"], [data-project-id="NG50E2E-P7"]')).toHaveCount(0);

    const first = cards.first();
    await expect(first.getByRole('link', { name: /NGFIVE1 — Fixture funded project 1/ })).toHaveAttribute(
      'href',
      'https://cordis.europa.eu/project/id/NG50E2E-P1',
    );
    // Whole EUR from CORDIS → cents in the API → formatted back to whole EUR here.
    await expect(first.getByTestId('similar-project-total')).toContainText('5.000.000');
    await expect(first.getByTestId('similar-project-ec')).toContainText('4.000.000');
    await expect(first.getByTestId('similar-project-consortium')).toHaveText('3 ortak, 3 ülke');
    await expect(first.getByTestId('similar-project-coordinator')).toHaveText('NG50 Anadolu Teknik Üniversitesi (TR)');
    await expect(first.getByTestId('similar-project-evidence')).toHaveText('Kayıt: CORDIS proje NG50E2E-P1');
    // NG-16: 2024-01-01 → 2027-12-31 counts 48 months; BE-16 sends no outputs yet, so the card says so.
    await expect(first.getByTestId('similar-project-duration')).toHaveText('48 ay');
    await expect(first.getByTestId('similar-project-outputs')).toHaveText('veri hazırlanıyor');

    await first.getByText('Konsorsiyumu göster (3 ortak)').click();
    const members = first.getByTestId('similar-project-members').getByRole('listitem');
    await expect(members).toHaveCount(3);
    await expect(members.first()).toContainText('NG50 Anadolu Teknik Üniversitesi · TR · koordinatör');

    await box.scrollIntoViewIfNeeded();
    await page.screenshot({ path: `${SHOTS}/ng50-similar-projects-tr.png`, fullPage: true });
  });

  test('en: same list in English', async ({ page }) => {
    await open(page, 'en', TOPIC);
    const box = page.getByTestId('similar-projects-box');
    await expect(box.getByRole('heading', { name: 'Similar funded projects' })).toBeVisible();
    await expect(box.getByTestId('similar-projects-count')).toHaveText('5 similar funded projects');
    // B-1: the English screen words its own attribution, never the Turkish one from the API meta.
    const attribution = box.getByTestId('similar-projects-attribution');
    await expect(attribution).toHaveText(
      'Source: CORDIS (HORIZON, H2020), European Commission (CC BY 4.0). Searched programmes: HORIZON, H2020.',
    );
    await expect(attribution).not.toContainText('Kaynak');
    await expect(box.getByTestId('similar-project').first().getByTestId('similar-project-consortium')).toHaveText(
      '3 partners, 3 countries',
    );
  });

  test('no match: the box warns instead of listing', async ({ page }) => {
    await open(page, 'tr', LONELY);
    const box = page.getByTestId('similar-projects-box');
    const warning = box.getByTestId('similar-projects-warning');
    await expect(warning).toHaveText("Bu konu için CORDIS'te benzer fonlanmış proje bulunamadı.");
    await expect(warning).toHaveAttribute('data-status', 'no_match');
    await expect(box.getByTestId('similar-project')).toHaveCount(0);
  });

  test('no CORDIS data yet: the box says the data is not imported', async ({ page }) => {
    await page.route('**/api/cordis/similar-projects?**', (route) =>
      route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({ success: true, status: 'no_data', topicIdentifier: TOPIC, minimum: 5, meta: {}, data: [] }),
      }),
    );
    await open(page, 'tr', TOPIC);
    const warning = page.getByTestId('similar-projects-box').getByTestId('similar-projects-warning');
    await expect(warning).toHaveText(
      'Veri hazırlanıyor: CORDIS proje kayıtları henüz içe aktarılmadı; benzer projeler hazır olduğunda burada görünecek.',
    );
    await expect(warning).toHaveAttribute('data-status', 'no_data');
    await page.getByTestId('similar-projects-box').scrollIntoViewIfNeeded();
    await page.screenshot({ path: `${SHOTS}/ng50-similar-projects-no-data.png` });
  });

  // NG-495: the API answers 404 for a topic it does not know yet (a topic just imported, before its CORDIS
  // rows). The box must stay on the page and say the data is being prepared; it is hidden only for 400/401/403.
  test('404 topic not known yet: the box stays and says the data is being prepared', async ({ page }) => {
    await page.route('**/api/cordis/similar-projects?**', (route) =>
      route.fulfill({
        status: 404,
        contentType: 'application/json',
        body: JSON.stringify({ success: false, error: 'topic_not_found' }),
      }),
    );
    await open(page, 'tr', TOPIC);
    const box = page.getByTestId('similar-projects-box');
    await expect(box.getByRole('heading', { name: 'Benzer fonlanmış projeler' })).toBeVisible();
    const warning = box.getByTestId('similar-projects-warning');
    await expect(warning).toHaveText(
      'Veri hazırlanıyor: CORDIS proje kayıtları henüz içe aktarılmadı; benzer projeler hazır olduğunda burada görünecek.',
    );
    await expect(warning).toHaveAttribute('data-status', 'no_data');
    await expect(box.getByTestId('similar-project')).toHaveCount(0);
  });
});
