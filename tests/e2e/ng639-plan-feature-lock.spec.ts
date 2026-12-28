import 'dotenv/config';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { test, expect, type Page } from '@playwright/test';
import tr from '../../messages/tr.json';
import en from '../../messages/en.json';
import { assignInternalPlan } from '../../src/lib/billing/internal-plan';
import { presentIds } from '../helpers/teardown-guard';
import { shotsDir } from './fixtures/shots';
import { signInAs } from './fixtures/session';
import { ownerTx } from './helpers/owner-db';

/**
 * NG-639 — two tenants whose registration trial is over, on the real gate:
 *
 *   ultra — the admin's internal Ultra: call search answers, the partners page opens;
 *   none  — no platform plan, on ng-free: call search answers here too (NG-657, the free plan
 *           holds `call_search`), and the partners page stays closed (`partner_search`).
 *
 * `/api/cagrilar` is asked for real, so the gate decides. Behind the open gate the route asks the
 * live SEDIA, which a test run may not reach: 200 and 503 both mean there is no lock. The table
 * is then filled from the recorded answer, so the row check does not depend on SEDIA.
 *
 * No plan in the catalogue refuses call search any more, so the calls page's own refusal screen
 * (the plan sentence, SEDIA not blamed) is checked on a stubbed 403 with the gate's body.
 */

const SHOTS = shotsDir('NG-639-evidence');
const CALLS_FIXTURE = readFileSync(path.join(__dirname, 'fixtures', 'cagrilar-response.json'), 'utf8');
const FIRST_TITLE = (JSON.parse(CALLS_FIXTURE) as { topics: Array<{ title: string }> }).topics[0]!.title;
const DAY = 86_400_000;

const seat = (state: 'ultra' | 'none') => ({
  tenantId: `ng639-e2e-${state}`,
  userId: `ng639-e2e-${state}-user`,
  email: `ng639-e2e-${state}@plan.test`,
  ws: `ng639-${state}`,
});
const SEATS = [seat('ultra'), seat('none')];
const TENANT_IDS = SEATS.map((s) => s.tenantId);

async function removeSeats() {
  await ownerTx(async (tx) => {
    await tx.planAssignment.deleteMany({ where: { tenantId: { in: presentIds(TENANT_IDS) } } });
    await tx.subscription.deleteMany({ where: { tenantId: { in: presentIds(TENANT_IDS) } } });
    await tx.ngSubscription.deleteMany({ where: { tenantId: { in: presentIds(TENANT_IDS) } } });
    await tx.moduleState.deleteMany({ where: { tenantId: { in: presentIds(TENANT_IDS) } } });
    await tx.membership.deleteMany({ where: { tenantId: { in: presentIds(TENANT_IDS) } } });
    await tx.workspace.deleteMany({ where: { tenantId: { in: presentIds(TENANT_IDS) } } });
    await tx.auditEvent.deleteMany({ where: { tenantId: { in: presentIds(TENANT_IDS) } } });
    await tx.user.deleteMany({ where: { id: { in: presentIds(SEATS.map((s) => s.userId)) } } });
    await tx.tenant.deleteMany({ where: { id: { in: presentIds(TENANT_IDS) } } });
  });
}

async function signIn(page: Page, s: ReturnType<typeof seat>) {
  await signInAs(page, { id: s.userId, email: s.email, name: s.ws, tenantId: s.tenantId, role: 'TENANT_OWNER' });
}

test.describe.configure({ mode: 'serial' });

test.beforeAll(async () => {
  await removeSeats();
  await ownerTx(async (tx) => {
    for (const s of SEATS) {
      await tx.tenant.create({ data: { id: s.tenantId, name: s.ws, slug: s.tenantId, country: 'TR', orgType: 'SME' } });
      await tx.workspace.create({ data: { id: `${s.ws}-ws`, tenantId: s.tenantId, name: s.ws, slug: s.ws } });
      await tx.user.create({ data: { id: s.userId, email: s.email, name: s.ws, locale: 'tr' } });
      await tx.membership.create({
        data: { tenantId: s.tenantId, userId: s.userId, role: 'TENANT_OWNER', workspaceIds: [`${s.ws}-ws`] },
      });
      await tx.moduleState.create({ data: { tenantId: s.tenantId, moduleId: 'M1', status: 'ON' } });
      await tx.ngSubscription.create({
        data: {
          tenantId: s.tenantId,
          planId: 'ng-pro',
          status: 'TRIALING',
          provider: 'ng-trial',
          trialSegment: 'default',
          trialStartedAt: new Date(Date.now() - 15 * DAY),
          trialEndsAt: new Date(Date.now() - DAY),
          trialEndPlanId: 'ng-free',
        },
      });
    }
  });
  await assignInternalPlan(SEATS[0]!.tenantId, 'ultra', null, 'ng639 e2e');
});

test.afterAll(removeSeats);

test('internal Ultra: the calls API is not locked and the table lists the calls', async ({ page }) => {
  const s = SEATS[0]!;
  await signIn(page, s);
  const res = await page.request.get('/api/cagrilar?lang=en&limit=5', { timeout: 40_000 });
  console.log(`[ng639] /api/cagrilar on internal Ultra: ${res.status()}`);
  expect([200, 503]).toContain(res.status());

  await page.route('**/api/cagrilar?**', (route) =>
    route.fulfill({ contentType: 'application/json', body: CALLS_FIXTURE })
  );
  await page.goto(`/tr/${s.ws}/cagrilar`);
  await expect(page.getByTestId('sedia-status')).toHaveAttribute('data-state', 'live', { timeout: 30_000 });
  await expect(page.getByText(FIRST_TITLE, { exact: true })).toBeVisible();
  await page.screenshot({ path: `${SHOTS}/ultra-calls.png` });
});

test('internal Ultra: the partners page opens', async ({ page }) => {
  const s = SEATS[0]!;
  await signIn(page, s);
  await page.goto(`/tr/${s.ws}/ortaklar`);
  await expect(page.getByRole('heading', { level: 1 }).first()).toBeVisible({ timeout: 30_000 });
  await expect(page.getByTestId('ng-plan-gate')).toHaveCount(0);
  await page.screenshot({ path: `${SHOTS}/ultra-partners.png` });
});

for (const [locale, m] of [
  ['tr', tr],
  ['en', en],
] as const) {
  const callsPath = (ws: string) => (locale === 'tr' ? `/tr/${ws}/cagrilar` : `/en/${ws}/calls`);

  test(`no plan (${locale}): the calls API is not locked and the table lists the calls`, async ({ page }) => {
    const s = SEATS[1]!;
    await signIn(page, s);
    const res = await page.request.get(`/api/cagrilar?lang=${locale}&limit=5`, { timeout: 40_000 });
    console.log(`[ng657] /api/cagrilar on the free plan (${locale}): ${res.status()}`);
    expect([200, 503]).toContain(res.status());

    await page.route('**/api/cagrilar?**', (route) =>
      route.fulfill({ contentType: 'application/json', body: CALLS_FIXTURE })
    );
    await page.goto(callsPath(s.ws));
    await expect(page.getByTestId('sedia-status')).toHaveAttribute('data-state', 'live', { timeout: 30_000 });
    await expect(page.getByText(FIRST_TITLE, { exact: true })).toBeVisible();
    await expect(page.getByTestId('calls-load-error')).toHaveCount(0);
    await expect(page.getByText(m.ngGate.NG_FEATURE_NOT_IN_PLAN)).toHaveCount(0);
    await page.screenshot({ path: `${SHOTS}/none-calls-${locale}.png` });
  });

  test(`no plan (${locale}): the partners page is still refused by the plan gate`, async ({ page }) => {
    const s = SEATS[1]!;
    await signIn(page, s);
    await page.goto(locale === 'tr' ? `/tr/${s.ws}/ortaklar` : `/en/${s.ws}/partners`);
    const gate = page.getByTestId('ng-plan-gate');
    await expect(gate).toBeVisible({ timeout: 30_000 });
    await expect(gate).toHaveAttribute('data-ng-code', 'NG_FEATURE_NOT_IN_PLAN');
    await expect(gate).toHaveAttribute('data-ng-feature', 'partner_search');
    await expect(gate).toContainText(m.ngGate.NG_FEATURE_NOT_IN_PLAN);
    await page.screenshot({ path: `${SHOTS}/none-partners-${locale}.png` });
  });

  test(`a plan refusal on the calls page (${locale}): the plan sentence is shown, SEDIA is not blamed`, async ({ page }) => {
    const s = SEATS[1]!;
    await signIn(page, s);
    // The body `ngGateResponse` sends (src/lib/billing/nexagrant/route-gate.ts).
    await page.route('**/api/cagrilar?**', (route) =>
      route.fulfill({ status: 403, json: { error: 'Forbidden', code: 'NG_FEATURE_NOT_IN_PLAN', feature: 'call_search' } })
    );
    await page.goto(callsPath(s.ws));
    await expect(page.getByTestId('calls-load-error')).toHaveText(m.ngGate.NG_FEATURE_NOT_IN_PLAN, { timeout: 30_000 });
    await expect(page.getByTestId('sedia-status')).toHaveAttribute('data-state', 'refused');
    await expect(page.getByTestId('sedia-status')).toHaveText(m.callsPage.callSearchClosed);
    await expect(page.getByText(m.callsPage.liveApiFailed)).toHaveCount(0);
    await page.screenshot({ path: `${SHOTS}/refused-calls-${locale}.png` });
  });
}
