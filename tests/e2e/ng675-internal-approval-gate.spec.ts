import { appendFileSync, mkdirSync } from 'node:fs';

import { test, expect, type Page } from '@playwright/test';

import { prisma } from '../../src/lib/db';
import { expectHydrated } from './fixtures/hydration';
import { signInAs } from './fixtures/session';

/**
 * NG-675 step 4 (screen): the internal approval entered on the G0 gate screen, with M5 closed and
 * with M5 open, by real clicks, in TR and EN.
 *
 *   - M5 closed: the save is refused by the route (`{ code: 'MODULE_OFF', module: 'M5' }`); the
 *     screen says the module is closed, not "Kayıt yapılamadı" / "Could not save"; no row is written.
 *   - M5 open: the same clicks save the decision and the screen says "Kaydedildi" / "Saved".
 *
 * Screenshots go to NG675_SHOTS_DIR (default: the artifacts folder of the card), at 390 and 1440 wide.
 * Fixture rows only; the rollback runs before each seed.
 */

const SHOTS = process.env.NG675_SHOTS_DIR ?? '/mnt/d/agentdesk/docs/artifacts/NG-675';
mkdirSync(SHOTS, { recursive: true });

const TENANT = 'ng675-gate-tenant';
const WORKSPACE = 'ng675-gate-workspace';
const SLUG = 'ng675-gate';
const OWNER = 'ng675-gate-owner';
const OWNER_EMAIL = 'ng675-gate-owner@fabrika.test';
const OPP = 'ng675-gate-opp';
const PROGRAMME = 'ng675-gate-programme';
const CALL = 'ng675-gate-call';
const TOPIC = 'ng675-gate-topic';
const TOPIC_IDENTIFIER = 'HORIZON-NG675GATE-2027-01-D1-01';
const STAT_SOURCE = 'ng675-gate-e2e';

const TEXT = {
  tr: {
    closed: 'Bu modül kapalı; kayıt yapılmadı.',
    saved: 'Kaydedildi',
    failed: 'Kayıt yapılamadı',
  },
  en: {
    closed: 'This module is closed; nothing was saved.',
    saved: 'Saved',
    failed: 'Could not save',
  },
} as const;

async function rollback() {
  await prisma.internalApproval.deleteMany({ where: { tenantId: TENANT } });
  await prisma.auditEvent.deleteMany({ where: { tenantId: TENANT } });
  await prisma.opportunity.deleteMany({ where: { tenantId: TENANT } });
  await prisma.subscription.deleteMany({ where: { tenantId: TENANT } });
  await prisma.moduleState.deleteMany({ where: { tenantId: TENANT } });
  await prisma.membership.deleteMany({ where: { tenantId: TENANT } });
  await prisma.user.deleteMany({ where: { id: OWNER } });
  await prisma.workspace.deleteMany({ where: { tenantId: TENANT } });
  await prisma.tenant.deleteMany({ where: { id: TENANT } });
  await prisma.topic.deleteMany({ where: { id: TOPIC } });
  await prisma.call.deleteMany({ where: { id: CALL } });
  await prisma.programme.deleteMany({ where: { id: PROGRAMME } });
}

/** The tenant with M5 at `status`, one owner, and an opportunity sitting at G0 with its topic. */
async function seed(status: 'ON' | 'OFF') {
  await rollback();
  await prisma.tenant.create({
    data: { id: TENANT, name: SLUG, slug: SLUG, country: 'TR', orgType: 'SME', kind: 'ORGANIZATION' },
  });
  await prisma.workspace.create({ data: { id: WORKSPACE, tenantId: TENANT, name: SLUG, slug: SLUG } });
  await prisma.user.create({ data: { id: OWNER, email: OWNER_EMAIL, name: OWNER, locale: 'tr' } });
  await prisma.membership.create({ data: { userId: OWNER, tenantId: TENANT, role: 'TENANT_OWNER', workspaceIds: [WORKSPACE] } });
  await prisma.subscription.create({ data: { tenantId: TENANT, planId: 'pro', status: 'ACTIVE' } });
  await prisma.moduleState.create({ data: { tenantId: TENANT, moduleId: 'M5', status, changedBy: STAT_SOURCE } });
  await prisma.programme.create({ data: { id: PROGRAMME, name: 'NG675 Gate Programme', sourceKey: STAT_SOURCE } });
  await prisma.call.create({
    data: { id: CALL, programmeId: PROGRAMME, callIdentifier: 'HORIZON-NG675GATE-2027', title: 'NG675 Gate Call', currency: 'EUR' },
  });
  await prisma.topic.create({
    data: {
      id: TOPIC,
      callId: CALL,
      identifier: TOPIC_IDENTIFIER,
      title: 'NG675 gate topic',
      status: 'OPEN',
      typeOfAction: 'IA',
      isLumpSum: true,
      isTwoStage: true,
      budgetPerProjectCents: BigInt(600_000_000),
      deadlines: [{ stage: 1, at: '2027-12-15T17:00:00Z', tz: 'Europe/Brussels' }],
      eligibility: {},
      keywords: [],
    },
  });
  await prisma.opportunity.create({
    data: { id: OPP, tenantId: TENANT, workspaceId: WORKSPACE, title: 'NG-675 G0 onay fırsatı', stage: 'G0', topicId: TOPIC_IDENTIFIER },
  });
}

const approvalRows = () => prisma.internalApproval.count({ where: { opportunityId: OPP } });

const gateUrl = (locale: 'tr' | 'en') => `/${locale}/${SLUG}/pipeline/${OPP}/gates/G0`;

async function fillAndSave(page: Page) {
  await page.getByTestId('gate-input-participation-approved').check();
  await page.getByTestId('gate-input-participation-date').fill('2027-01-15');
  await page.getByTestId('gate-input-participation-ref').fill('KRL-NG675-2027-01');
  await page.getByTestId('gate-input-participation-save').click();
}

/** Line count of a rendered message: its box height over its computed line height. */
async function linesOf(page: Page, text: string): Promise<number> {
  const el = page.getByText(text, { exact: true }).first();
  const box = await el.boundingBox();
  const lineHeight = await el.evaluate((node) => parseFloat(getComputedStyle(node).lineHeight));
  if (!box || !Number.isFinite(lineHeight)) return -1;
  return Math.round(box.height / lineHeight);
}

async function shoot(page: Page, name: string) {
  // Screenshot only: the Next.js dev badge (dev server only, not in production) covers the message at 390.
  await page.addStyleTag({ content: 'nextjs-portal { display: none !important; }' });
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.screenshot({ path: `${SHOTS}/${name}-1440.png`, fullPage: true });
  await page.setViewportSize({ width: 390, height: 844 });
  await page.screenshot({ path: `${SHOTS}/${name}-390.png`, fullPage: true });
}

test.describe.configure({ mode: 'serial' });
test.afterAll(rollback);

for (const locale of ['tr', 'en'] as const) {
  const copy = TEXT[locale];

  test(`[${locale}] M5 closed after the page loaded: the save says the module is closed, is refused and writes no row`, async ({ page }) => {
    // With M5 already off at load, the route shows the whole-page closed screen instead of the form,
    // so the form is opened with M5 on and M5 is switched off before the save (the save is the refused path).
    await seed('ON');
    await signInAs(page, { id: OWNER, email: OWNER_EMAIL, role: 'TENANT_OWNER', tenantId: TENANT });
    await page.goto(gateUrl(locale));
    await expectHydrated(page.getByTestId('gate-checklist'));
    await prisma.moduleState.update({ where: { tenantId_moduleId: { tenantId: TENANT, moduleId: 'M5' } }, data: { status: 'OFF' } });
    await fillAndSave(page);

    await expect(page.getByText(copy.closed, { exact: true })).toBeVisible();
    await expect(page.getByText(copy.failed, { exact: false })).toHaveCount(0);
    await expect(page.getByRole('status').filter({ hasText: copy.saved })).toHaveCount(0);
    expect(await approvalRows()).toBe(0);
    await shoot(page, `ng675-g0-m5-kapali-${locale}`);
    // Measured, not asserted: the line count of the closed message at both widths goes to the report.
    const counts: Record<string, number> = {};
    for (const width of [1440, 390]) {
      await page.setViewportSize({ width, height: 900 });
      counts[`${width}`] = await linesOf(page, copy.closed);
    }
    appendFileSync(`${SHOTS}/ng675-lines.jsonl`, `${JSON.stringify({ locale, state: 'OFF', lines: counts })}\n`);
  });

  test(`[${locale}] M5 open: the same clicks save the decision`, async ({ page }) => {
    await seed('ON');
    await signInAs(page, { id: OWNER, email: OWNER_EMAIL, role: 'TENANT_OWNER', tenantId: TENANT });
    await page.goto(gateUrl(locale));
    await expectHydrated(page.getByTestId('gate-checklist'));
    await fillAndSave(page);

    await expect(page.getByRole('status')).toContainText(copy.saved);
    await expect(page.getByText(copy.closed, { exact: true })).toHaveCount(0);
    await expect.poll(() => approvalRows()).toBe(1);
    // The screenshot waits for the save button to leave its pending label, so the frame shows the settled state.
    await expect(page.getByTestId('gate-input-participation-save')).toBeEnabled();
    await shoot(page, `ng675-g0-m5-acik-${locale}`);
  });
}
