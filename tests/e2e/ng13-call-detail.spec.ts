import { test, expect, type Page } from '@playwright/test';

import { prisma } from '../../src/lib/db';
import { callSummarySourceVersion } from '../../src/lib/calls/call-summary';
import type { CallDocumentKind } from '../../src/core/contracts/call-detail';
import { shotsDir } from './fixtures/shots';
import { presentIds } from '../helpers/teardown-guard';
import { signInAs } from './fixtures/session';
import { expectHydrated } from './fixtures/hydration';

/**
 * NG-13 (TASK-MVWH03SYYX2H2) — the call detail screen: tabs (summary, financial rules,
 * documents, change history), the AI summary box that is always a draft, and the deadline
 * shown in Brussels time and in the viewer's own zone. In a real browser against a real DB.
 *
 * The tenant, workspace, call and topic are fixture rows with their own ids, removed afterwards.
 * Second stage (BE-06 / NG-47 and BE-07 / NG-48 are on dev): the fixture carries two archived
 * CallDocument rows, a stored CallAiSummary per locale (written as the generator writes it, with
 * the fingerprint of the exact source data, so it is not stale), and a deadline inside the
 * preparation threshold, so the server's warning is shown. The change history is the BE-07 record
 * the K1 sync writes; the tab must show it in the zone it names.
 */

const SHOTS = shotsDir('NG-13-screenshots-2');

// The deadline is 30 days after this run, at 14:00 UTC: inside the 60-day preparation threshold on
// any date, so the warning shows on every run (no calendar bomb). The expected zone texts are built
// from the same instant with Intl, so they hold across DST too (14:00 UTC is 15:00 Brussels in
// winter and 16:00 in summer).
const DEADLINE = (() => {
  const d = new Date(Date.now() + 30 * 24 * 60 * 60 * 1000);
  d.setUTCHours(14, 0, 0, 0);
  return d;
})();
const zoned = (timeZone: string, locale: string) =>
  new Intl.DateTimeFormat(locale, { dateStyle: 'medium', timeStyle: 'short', timeZone }).format(DEADLINE);
const BRUSSELS_TR = zoned('Europe/Brussels', 'tr-TR');
const VIEWER_TR = zoned('America/New_York', 'tr-TR');
const BRUSSELS_EN = zoned('Europe/Brussels', 'en-GB');
const VIEWER_EN = zoned('America/New_York', 'en-GB');
const literal = (s: string) => new RegExp(s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'));

const DOCS: Array<{ name: string; kind: CallDocumentKind; sourceUrl: string; storageUrl: string | null; retrievedAt: Date }> = [
  {
    name: 'Call text (NG-13 e2e)',
    kind: 'CALL_TEXT',
    sourceUrl: 'https://example.invalid/ng13/call-text.pdf',
    storageUrl: null,
    retrievedAt: new Date('2026-11-29T08:00:00Z'),
  },
  {
    name: 'Work programme (NG-13 e2e)',
    kind: 'WORK_PROGRAMME',
    sourceUrl: 'https://example.invalid/ng13/work-programme.pdf',
    storageUrl: 'https://example.invalid/archive/ng13/work-programme.pdf',
    retrievedAt: new Date('2026-11-30T08:00:00Z'),
  },
];

const PROGRAMME = 'NG13E2E';
const CALL = 'ng13-e2e-call';
const TOPIC = 'NG13-E2E-TOPIC-01';
const TOPIC_TITLE = 'NG-13 e2e topic: call detail tabs';

const OWNER = {
  tenantId: 'ng13-e2e-tenant',
  workspaceId: 'ng13-e2e-ws',
  workspace: 'ng13-e2e',
  userId: 'ng13-e2e-owner',
  email: 'ng13-owner@e2e.nexagrant.test',
};

const TENANTS = [OWNER.tenantId];
const USERS = [OWNER.userId];

async function rollback() {
  await prisma.topic.deleteMany({ where: { identifier: TOPIC } });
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
  await prisma.programme.create({ data: { id: PROGRAMME, name: 'NG-13 e2e programme', sourceKey: 'fixture' } });
  await prisma.call.create({
    data: { id: CALL, programmeId: PROGRAMME, callIdentifier: 'NG13-E2E-CALL', title: 'NG-13 e2e call' },
  });
  const topic = await prisma.topic.create({
    data: {
      callId: CALL,
      identifier: TOPIC,
      title: TOPIC_TITLE,
      status: 'OPEN',
      budgetPerProjectCents: BigInt(300000000),
      numProjects: 4,
      // 30 days after the run, 14:00 UTC (see DEADLINE): a different wall clock for the viewer.
      deadlines: [{ stage: 1, at: DEADLINE.toISOString(), tz: 'Europe/Brussels' }],
      keywords: ['e2e'],
      description: 'NG-13 fixture description.',
      // One BE-07 record as the K1 sync writes it (src/lib/calls/call-changes.ts): 09:00 UTC is
      // 10:00 in Brussels, the zone the record names.
      changeLog: [
        {
          id: 'ng13-e2e-change-1',
          at: '2026-11-30T09:00:00.000Z',
          tz: 'Europe/Brussels',
          actor: 'sync:k1',
          fields: [
            { field: 'deadlines', from: [], to: [{ stage: 1, at: DEADLINE.toISOString(), tz: 'Europe/Brussels' }] },
            { field: 'status', from: 'FORTHCOMING', to: 'OPEN' },
          ],
        },
      ],
    },
  });
  await prisma.tenant.create({
    data: { id: OWNER.tenantId, name: 'NG-13 e2e (internal)', slug: OWNER.tenantId, country: 'TR', orgType: 'SME' },
  });
  await prisma.callDocument.createMany({
    data: DOCS.map((doc) => ({ topicId: topic.id, ...doc })),
  });
  // One draft per locale, fingerprinted over the same topic text and document list the page reads.
  const sourceVersion = callSummarySourceVersion(topic, DOCS);
  await prisma.callAiSummary.createMany({
    data: [
      { locale: 'tr', text: 'NG-13 e2e taslak özet metni.' },
      { locale: 'en', text: 'NG-13 e2e draft summary text.' },
    ].map((s) => ({
      tenantId: OWNER.tenantId,
      topicId: topic.id,
      locale: s.locale,
      label: 'DRAFT',
      text: s.text,
      source: `SEDIA ${TOPIC}`,
      sourceVersion,
      provider: 'e2e',
      model: 'e2e-model-v1',
      generatedAt: new Date('2026-11-30T10:00:00Z'),
    })),
  });
  await prisma.subscription.create({ data: { tenantId: OWNER.tenantId, planId: 'pro', status: 'ACTIVE' } });
  await prisma.moduleState.create({
    data: { tenantId: OWNER.tenantId, moduleId: 'M1', status: 'ON', changedBy: 'ng-13 e2e fixture' },
  });
  await prisma.workspace.create({
    data: { id: OWNER.workspaceId, tenantId: OWNER.tenantId, name: 'NG-13 workspace', slug: OWNER.workspace },
  });
  await prisma.user.create({ data: { id: OWNER.userId, email: OWNER.email, name: 'NG-13 owner', locale: 'tr' } });
  await prisma.membership.create({
    data: { tenantId: OWNER.tenantId, userId: OWNER.userId, role: 'TENANT_OWNER', workspaceIds: [OWNER.workspaceId] },
  });
}

async function openCall(page: Page, locale: 'tr' | 'en') {
  await signInAs(page, { id: OWNER.userId, email: OWNER.email, tenantId: OWNER.tenantId, role: 'TENANT_OWNER' });
  await page.goto(`/${locale}/${OWNER.workspace}/cagrilar/${TOPIC}`);
  await page.waitForURL(`**/${locale}/${OWNER.workspace}/cagrilar/${TOPIC}**`, { timeout: 30_000 });
}

// The fixture deadline is 14:00 UTC: 15:00 in Brussels and 09:00 in New York. Pinning the
// viewer's zone makes the "Sizin saatiniz" / "Your time" line deterministic on every runner.
test.use({ timezoneId: 'America/New_York' });

test.describe('NG-13 call detail tabs', () => {
  test.describe.configure({ mode: 'serial' });
  test.setTimeout(120_000);

  test.beforeAll(seed);
  test.afterAll(async () => {
    await rollback();
    await prisma.$disconnect();
  });

  test('tr: tabs switch by click and keyboard; AI summary is a labelled draft; deadline shows both zones', async ({ page }) => {
    await openCall(page, 'tr');
    await expectHydrated(page.getByRole('tablist', { name: 'Çağrı detay bölümleri' }));

    await expect(page.getByRole('heading', { name: TOPIC_TITLE })).toBeVisible();

    // The fixture has no typeOfAction: the badge says "Bilinmiyor", never an invented action type.
    await expect(page.getByText('Bilinmiyor', { exact: true }).first()).toBeVisible();
    await expect(page.getByText('RIA (Research & Innovation Action)')).toHaveCount(0);
    await expect(page.getByText('Horizon Europe')).toHaveCount(0);

    // YZ özeti: always labelled "Taslak", never a decision text.
    const ai = page.getByRole('region', { name: 'YZ özeti' });
    await expect(ai.getByText('Taslak', { exact: true })).toBeVisible();
    await expect(ai.getByText(/[Kk]arar metni değildir/)).toBeVisible();
    // The stored draft: its text, where it came from and which model wrote it, and no stale note
    // (the fingerprint of the fixture's topic text and documents matches).
    await expect(ai.getByText('NG-13 e2e taslak özet metni.')).toBeVisible();
    await expect(ai.getByText('SEDIA NG13-E2E-TOPIC-01', { exact: true })).toBeVisible();
    await expect(ai.getByText('e2e-model-v1', { exact: true })).toBeVisible();
    await expect(ai.getByRole('note')).toHaveCount(0);

    // Summary tab: the stored description (not a placeholder), and the deadline in Brussels time
    // with the viewer's own zone on a second line (the viewer is pinned to New York above).
    const summaryPanel = page.getByRole('tabpanel');
    await expect(summaryPanel.getByText('NG-13 fixture description.')).toBeVisible();
    await expect(summaryPanel.getByText('e2e', { exact: true })).toBeVisible();
    await expect(summaryPanel.getByText(literal(`Brüksel saati: ${BRUSSELS_TR}`)).first()).toBeVisible();
    await expect(summaryPanel.getByText(literal(`Sizin saatiniz: ${VIEWER_TR}`)).first()).toBeVisible({ timeout: 15_000 });
    // The fixture deadline is inside the 60-day preparation threshold (30 days after the run, see
    // DEADLINE), so the server's warning is on the summary tab, with the threshold the platform applies.
    await expect(page.getByRole('alert').getByText('Hazırlık süresi uyarısı')).toBeVisible();
    await expect(page.getByRole('alert').getByText(/Hazırlık süresi kısa: 1\. aşama son tarihine \d+ gün kaldı/)).toBeVisible();
    await expect(page.getByRole('alert').getByText('Platformun hazırlık eşiği 60 gün.')).toBeVisible();

    // Click a tab.
    const rules = page.getByRole('tab', { name: 'Mali kurallar' });
    await rules.click();
    await expect(rules).toHaveAttribute('aria-selected', 'true');
    const rulesPanel = page.getByRole('tabpanel');
    await expect(rulesPanel.getByText('Proje Başına Bütçe:')).toBeVisible();
    // The stored budget (3.000.000 €) and expected project count (4) from the fixture, not mock values.
    await expect(rulesPanel.locator('li', { hasText: 'Beklenen Proje Sayısı:' })).toHaveText(/Beklenen Proje Sayısı:\s*4$/);
    await expect(rulesPanel.locator('li', { hasText: 'Proje Başına Bütçe:' })).toContainText('3.000.000');

    // Keyboard: ArrowRight moves to Belgeler, End jumps to Değişiklik geçmişi.
    await rules.focus();
    await page.keyboard.press('ArrowRight');
    await expect(page.getByRole('tab', { name: 'Belgeler' })).toHaveAttribute('aria-selected', 'true');
    // The archive, newest retrieval first: the work programme (with its archived copy), then the call text.
    const docsPanel = page.getByRole('tabpanel');
    await expect(docsPanel.getByText('Work programme (NG-13 e2e)')).toBeVisible();
    await expect(docsPanel.getByText('Çağrı metni', { exact: true })).toBeVisible();
    await expect(docsPanel.getByText('Çalışma programı', { exact: true })).toBeVisible();
    await expect(docsPanel.getByRole('link', { name: 'Kaynağa git' })).toHaveCount(2);
    // Exactly one archived copy (the work programme has a storageUrl; the call text has none). Counted
    // as text, not as a link: an <a> without href has no link role, so a role query would miss it.
    await expect(docsPanel.getByText('Arşiv kopyası', { exact: true })).toHaveCount(1);
    await expect(docsPanel.getByText(/Alınma zamanı:.*Brüksel saati: 30 Kas 2026 09:00/).first()).toBeVisible();
    await expect(docsPanel.getByText('Bu çağrı için arşivlenmiş belge yok.')).toHaveCount(0);
    await page.keyboard.press('End');
    await expect(page.getByRole('tab', { name: 'Değişiklik geçmişi' })).toHaveAttribute('aria-selected', 'true');
    // The stored BE-07 record: who (the sync, in the reader's words), what (field labels), and
    // when in the zone the record names (Brussels), never an empty state.
    const historyRows = page.getByRole('tabpanel').getByRole('table').getByRole('row');
    await expect(historyRows).toHaveCount(2);
    await expect(historyRows.nth(1)).toContainText('Otomatik eşitleme (k1)');
    await expect(historyRows.nth(1)).toContainText('Son başvuru tarihleri, Durum');
    await expect(historyRows.nth(1).getByText(/Brüksel saati: 30 Kas 2026 10:00/)).toBeVisible();
    await expect(page.getByRole('tabpanel').getByText('Bu çağrı için henüz kayıtlı bir değişiklik yok.')).toHaveCount(0);

    // Visual evidence of the history tab, at a phone and a desktop width.
    await page.setViewportSize({ width: 390, height: 844 });
    await page.screenshot({ path: `${SHOTS}/01-call-detail-history-tr-mobile.png`, fullPage: true });
    await page.setViewportSize({ width: 1280, height: 900 });
    await page.getByRole('tab', { name: 'Özet' }).click();
    await expect(page.getByRole('tab', { name: 'Özet' })).toHaveAttribute('aria-selected', 'true');
    await expect(page.getByRole('tab', { name: 'Değişiklik geçmişi' })).toHaveAttribute('aria-selected', 'false');
    await page.screenshot({ path: `${SHOTS}/02-call-detail-summary-tr-desktop.png`, fullPage: true });

    // NG-405 option A at 360 px: all four tabs in one row, each fully inside the strip, none
    // clipped, at least 44 px tall; nothing scrolls sideways.
    await page.setViewportSize({ width: 360, height: 800 });
    const strip = page.getByRole('tablist', { name: 'Çağrı detay bölümleri' });
    // The preparation warning sits above the strip now, so at 800 px high the strip is below the fold.
    await strip.scrollIntoViewIfNeeded();
    const stripBox = await strip.boundingBox();
    expect(stripBox).not.toBeNull();
    const names = ['Özet', 'Mali kurallar', 'Belgeler', 'Değişiklik geçmişi'];
    const boxes = [];
    for (const name of names) {
      const tab = page.getByRole('tab', { name });
      await expect(tab).toBeInViewport({ ratio: 1 });
      const box = await tab.boundingBox();
      expect(box, name).not.toBeNull();
      boxes.push(box!);
      expect(box!.height, `${name} height`).toBeGreaterThanOrEqual(44);
      expect(box!.x, `${name} left`).toBeGreaterThanOrEqual(stripBox!.x - 0.5);
      expect(box!.x + box!.width, `${name} right`).toBeLessThanOrEqual(stripBox!.x + stripBox!.width + 0.5);
      // The label is not cut: the button's content fits its own box.
      const clipped = await tab.evaluate((el) => el.scrollWidth > el.clientWidth || el.scrollHeight > el.clientHeight);
      expect(clipped, `${name} clipped`).toBe(false);
    }
    // One row: the same top for all four.
    expect(new Set(boxes.map((b) => Math.round(b.y))).size).toBe(1);
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
    // The keyboard still walks the strip at this width.
    await page.getByRole('tab', { name: 'Özet' }).focus();
    await page.keyboard.press('End');
    await expect(page.getByRole('tab', { name: 'Değişiklik geçmişi' })).toBeFocused();
    await page.keyboard.press('ArrowRight');
    await expect(page.getByRole('tab', { name: 'Özet' })).toHaveAttribute('aria-selected', 'true');
    await page.screenshot({ path: `${SHOTS}/04-call-detail-tabs-tr-360.png`, fullPage: true });

    // 320 px: the strip is narrower than 300 px, so it turns into a 2x2 grid instead of squeezing.
    await page.setViewportSize({ width: 320, height: 800 });
    const narrow = [];
    for (const name of names) {
      const box = await page.getByRole('tab', { name }).boundingBox();
      narrow.push(box!);
      expect(box!.height, `${name} height at 320`).toBeGreaterThanOrEqual(44);
    }
    expect(new Set(narrow.map((b) => Math.round(b.y))).size).toBe(2);
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
    await page.screenshot({ path: `${SHOTS}/05-call-detail-tabs-tr-320.png`, fullPage: true });
  });

  test('en: the same screen in English, the AI summary still reads as a draft', async ({ page }) => {
    await openCall(page, 'en');
    await expectHydrated(page.getByRole('tablist', { name: 'Call detail sections' }));
    const ai = page.getByRole('region', { name: 'AI summary' });
    await expect(ai.getByText('Draft', { exact: true })).toBeVisible();
    await expect(ai.getByText('NG-13 e2e draft summary text.')).toBeVisible();
    await expect(ai.getByText('e2e-model-v1', { exact: true })).toBeVisible();
    await expect(page.getByRole('alert').getByText(/Short preparation time/)).toBeVisible();
    await expect(page.getByRole('tab', { name: 'Financial rules' })).toBeVisible();
    await expect(page.getByText(literal(`Brussels time: ${BRUSSELS_EN}`)).first()).toBeVisible();
    await expect(page.getByText(literal(`Your time: ${VIEWER_EN}`)).first()).toBeVisible({ timeout: 15_000 });
    await page.screenshot({ path: `${SHOTS}/03-call-detail-summary-en.png`, fullPage: true });
    await page.getByRole('tab', { name: 'Documents' }).click();
    await expect(page.getByRole('tabpanel').getByText('Call text', { exact: true })).toBeVisible();
    await expect(page.getByRole('tabpanel').getByText('Work programme', { exact: true })).toBeVisible();
    await page.screenshot({ path: `${SHOTS}/06-call-detail-documents-en.png`, fullPage: true });
  });
});
