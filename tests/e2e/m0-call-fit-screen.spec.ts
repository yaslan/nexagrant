import 'dotenv/config';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { test, expect, type Page } from '@playwright/test';
import AxeBuilder from '@axe-core/playwright';
import { presentIds, requireId } from '../helpers/teardown-guard';
import { shotsDir } from './fixtures/shots';
import { signInAs } from './fixtures/session';
import { ownerTx } from './helpers/owner-db';

/**
 * NG-630 — Çağrı Uyum Analizi (M0) screen, real gate and real API.
 *
 * While the M0 manifest says `soon` the module page keeps the "Yakında" screen for every tenant.
 * That closed state is asserted live below. The open-state checks need M0 open: they are skipped
 * while `statusBadge: 'soon'` is in src/modules/m0/manifest.ts, and run once it is not.
 */

const SHOTS = shotsDir('NG-630');
const DAY = 86_400_000;
const WS = 'ng630';
const TENANT = 'ng630-e2e-tenant';
const USER = 'ng630-e2e-user';
const EMAIL = 'ng630-e2e@plan.test';

/** Tenants on the free plan (3 checks a month) and the two profile edge cases. Each one is its own seat. */
interface Seat {
  tenant: string;
  user: string;
  email: string;
  ws: string;
  planId: string;
  profile: 'full' | 'none' | 'noTrl';
}
const FREE: Seat = { tenant: 'ng630-e2e-free', user: 'ng630-e2e-free-user', email: 'ng630-e2e-free@plan.test', ws: 'ng630f', planId: 'ng-free', profile: 'full' };
const NO_PROFILE: Seat = { tenant: 'ng630-e2e-noprof', user: 'ng630-e2e-noprof-user', email: 'ng630-e2e-noprof@plan.test', ws: 'ng630n', planId: 'ng-free', profile: 'none' };
const NO_TRL: Seat = { tenant: 'ng630-e2e-notrl', user: 'ng630-e2e-notrl-user', email: 'ng630-e2e-notrl@plan.test', ws: 'ng630p', planId: 'ng-free', profile: 'noTrl' };
/** Own seats for B-8 and the state axe run: the list and check budgets are per user, so these never share FREE's. */
const B8: Seat = { tenant: 'ng630-e2e-b8', user: 'ng630-e2e-b8-user', email: 'ng630-e2e-b8@plan.test', ws: 'ng630b', planId: 'ng-free', profile: 'full' };
const STATE_WIDE: Seat = { tenant: 'ng630-e2e-st14', user: 'ng630-e2e-st14-user', email: 'ng630-e2e-st14@plan.test', ws: 'ng630w', planId: 'ng-free', profile: 'full' };
const STATE_NARROW: Seat = { tenant: 'ng630-e2e-st39', user: 'ng630-e2e-st39-user', email: 'ng630-e2e-st39@plan.test', ws: 'ng630x', planId: 'ng-free', profile: 'full' };
const SEATS = [FREE, NO_PROFILE, NO_TRL, B8, STATE_WIDE, STATE_NARROW];

/** The opening patch is applied when the manifest is no longer `soon`. Read at load time so the skip is decided once. */
const M0_SOON = /statusBadge:\s*'soon'/.test(readFileSync(path.resolve('src/modules/m0/manifest.ts'), 'utf8'));
const OPEN_REASON = 'M0 manifest is `soon`; the open state runs only with the NG-629 opening patch applied (not committed)';

async function removeSeat() {
  await ownerTx(async (tx) => {
    await tx.callFitCheck.deleteMany({ where: { tenantId: { in: presentIds([TENANT, ...SEATS.map((s) => s.tenant)]) } } });
    await tx.planAssignment.deleteMany({ where: { tenantId: { in: presentIds([TENANT, ...SEATS.map((s) => s.tenant)]) } } });
    await tx.subscription.deleteMany({ where: { tenantId: { in: presentIds([TENANT, ...SEATS.map((s) => s.tenant)]) } } });
    await tx.ngSubscription.deleteMany({ where: { tenantId: { in: presentIds([TENANT, ...SEATS.map((s) => s.tenant)]) } } });
    await tx.moduleState.deleteMany({ where: { tenantId: { in: presentIds([TENANT, ...SEATS.map((s) => s.tenant)]) } } });
    await tx.membership.deleteMany({ where: { tenantId: { in: presentIds([TENANT, ...SEATS.map((s) => s.tenant)]) } } });
    await tx.workspace.deleteMany({ where: { tenantId: { in: presentIds([TENANT, ...SEATS.map((s) => s.tenant)]) } } });
    await tx.auditEvent.deleteMany({ where: { tenantId: { in: presentIds([TENANT, ...SEATS.map((s) => s.tenant)]) } } });
    await tx.tenantProfile.deleteMany({ where: { tenantId: { in: presentIds([TENANT, ...SEATS.map((s) => s.tenant)]) } } });
    await tx.user.deleteMany({ where: { id: { in: presentIds([USER, ...SEATS.map((s) => s.user)]) } } });
    await tx.tenant.deleteMany({ where: { id: { in: presentIds([TENANT, ...SEATS.map((s) => s.tenant)]) } } });
  });
}

/** One tenant with M0 on, a plan, a workspace and an owner; the profile shape decides the edge case. */
async function seedSeat(seat: Seat, profile: 'full' | 'none' | 'noTrl' = seat.profile) {
  await ownerTx(async (tx) => {
    await tx.tenant.create({ data: { id: seat.tenant, name: seat.ws, slug: seat.tenant, country: 'TR', orgType: 'SME' } });
    await tx.workspace.create({ data: { id: `${seat.ws}-ws`, tenantId: seat.tenant, name: seat.ws, slug: seat.ws } });
    await tx.user.create({ data: { id: seat.user, email: seat.email, name: seat.ws, locale: 'tr' } });
    await tx.membership.create({ data: { tenantId: seat.tenant, userId: seat.user, role: 'TENANT_OWNER', workspaceIds: [`${seat.ws}-ws`] } });
    await tx.ngSubscription.create({ data: { tenantId: seat.tenant, planId: seat.planId, status: 'ACTIVE', provider: 'manual' } });
    await tx.moduleState.create({ data: { tenantId: seat.tenant, moduleId: 'M0', status: 'ON' } });
    if (profile !== 'none') await createProfile(tx, seat.tenant, profile === 'full' ? [4, 7] : []);
  });
}

/** Profile for the matching tests: keywords match the open calls; an empty trlRange is "not declared". */
async function createProfile(tx: Parameters<Parameters<typeof ownerTx>[0]>[0], tenantId: string, trlRange: number[]) {
  await tx.tenantProfile.create({
    data: { tenantId, capabilities: 'enerji verimliliği', keywords: ['enerji', 'verimlilik'], naceCodes: [], trlRange, preferredRoles: [] },
  });
}

/** Full-page screenshot with the Next.js dev indicator hidden (dev-only overlay, not part of the product UI). */
async function shot(page: Page, opts: { path: string; fullPage: boolean }) {
  await page.addStyleTag({ content: 'nextjs-portal { display: none !important; }' });
  await page.screenshot(opts);
}

async function signIn(page: Page) {
  await signInAs(page, { id: USER, email: EMAIL, name: WS, tenantId: TENANT, role: 'TENANT_OWNER' });
}

async function signInSeat(page: Page, seat: Seat) {
  await signInAs(page, { id: seat.user, email: seat.email, name: seat.ws, tenantId: seat.tenant, role: 'TENANT_OWNER' });
}

test.describe.configure({ mode: 'serial' });

test.beforeAll(async () => {
  await removeSeat();
  await removeOpenCalls();
  await ownerTx(async (tx) => {
    await tx.tenant.create({ data: { id: TENANT, name: WS, slug: TENANT, country: 'TR', orgType: 'SME' } });
    await tx.workspace.create({ data: { id: `${WS}-ws`, tenantId: TENANT, name: WS, slug: WS } });
    await tx.user.create({ data: { id: USER, email: EMAIL, name: WS, locale: 'tr' } });
    await tx.membership.create({
      data: { tenantId: TENANT, userId: USER, role: 'TENANT_OWNER', workspaceIds: [`${WS}-ws`] },
    });
    await tx.ngSubscription.create({
      data: {
        tenantId: TENANT,
        planId: 'ng-pro',
        status: 'TRIALING',
        provider: 'ng-trial',
        trialSegment: 'default',
        trialStartedAt: new Date(Date.now() - 2 * DAY),
        trialEndsAt: new Date(Date.now() + 12 * DAY),
        trialEndPlanId: 'ng-free',
      },
    });
  });
});

test.afterAll(async () => {
  await removeSeat();
  await removeOpenCalls();
});

test.describe('closed state (manifest `soon`)', () => {
  test.skip(!M0_SOON, 'M0 manifest is open (NG-629 patch applied); the closed-state screen does not apply');
  for (const locale of ['tr', 'en'] as const) {
    test(`module page keeps the "Yakında" screen, ${locale}`, async ({ page }) => {
      await signIn(page);
      await page.setViewportSize({ width: 1440, height: 900 });
      await page.goto(`/${locale}/${WS}/modules/call-fit`);
      await expect(page.getByTestId('module-coming-soon')).toBeVisible();
      await expect(page.getByTestId('call-fit-screen')).toHaveCount(0);
      // The closed screen itself is inside <main>, so the axe scope is real (a missing scope would pass vacuously).
      await expect(page.locator('main [data-testid="module-coming-soon"]')).toBeVisible();
      expect(await axeClean(page, 'main'), `axe closed ${locale} 1440px`).toEqual([]);
      await shot(page, { path: `${SHOTS}/closed-${locale}-1440.png`, fullPage: true });
    });
  }
});

const OPEN_PROGRAMME = 'NG630';
const OPEN_CALL = 'NG630-CALL';
const OPEN_TOPIC = 'NG630-TOPIC-OPEN';
const COUNTRY_TOPIC = 'NG630-TOPIC-COUNTRY';
const GAP_TOPIC = 'NG630-TOPIC-GAP';
const EXTRA_TOPICS = ['NG630-TOPIC-X1', 'NG630-TOPIC-X2'];
const OPEN_TOPICS = [OPEN_TOPIC, COUNTRY_TOPIC, GAP_TOPIC, ...EXTRA_TOPICS];
const OPEN_CALLS = [OPEN_CALL, `${OPEN_CALL}-GAP`];

/**
 * Deletes only this test's own fixed rows (the ids above), children first: topics, then calls, then the programme.
 * Runs before the suite (a run that died last time leaves nothing behind) and in afterAll (also after a failure).
 * Seeded catalogue rows are never named here.
 */
async function removeOpenCalls() {
  await ownerTx(async (tx) => {
    await tx.topic.deleteMany({ where: { identifier: { in: presentIds(OPEN_TOPICS) } } });
    await tx.call.deleteMany({ where: { callIdentifier: { in: presentIds(OPEN_CALLS) } } });
    // Only when no other call still points at it: other specs (NG-136, NG-209) attach their calls to this programme id,
    // and those rows are not ours, so the programme stays and the FK does not fail the teardown.
    await tx.programme.deleteMany({ where: { id: { in: presentIds([OPEN_PROGRAMME]) }, calls: { none: {} } } });
  });
}

/**
 * The open calls the screens read. One matches the profile, one is blocked by country (Germany only), one has
 * no applicant-type and no TRL record (missing information), and two more match. Topics are global, so every tenant
 * sees them; the tests that need no open call close them and reopen them in a `finally`.
 */
async function seedOpenCalls() {
  await ownerTx(async (tx) => {
    await tx.programme.upsert({
      where: { id: OPEN_PROGRAMME },
      create: { id: OPEN_PROGRAMME, name: 'NG-630 e2e', sourceKey: 'ng630-e2e' },
      update: {},
    });
    const call = await tx.call.upsert({
      where: { callIdentifier: OPEN_CALL },
      create: { programmeId: OPEN_PROGRAMME, callIdentifier: OPEN_CALL, title: 'NG-630 e2e çağrısı', eligibleApplicantTypes: ['SME'], eligibleRegions: [] },
      update: {},
    });
    const gapCall = await tx.call.upsert({
      where: { callIdentifier: `${OPEN_CALL}-GAP` },
      create: { programmeId: OPEN_PROGRAMME, callIdentifier: `${OPEN_CALL}-GAP`, title: 'NG-630 e2e eksik bilgi', eligibleApplicantTypes: [], eligibleRegions: [] },
      update: {},
    });
    const deadlines = [{ stage: 1, at: new Date(Date.now() + 30 * DAY).toISOString(), tz: 'Europe/Brussels' }];
    const topic = (identifier: string, title: string, callId: string, eligibility: object, keywords: string[], trl: number | null) => ({
      callId,
      identifier,
      title,
      status: 'OPEN' as const,
      deadlines,
      nextDeadlineAt: new Date(Date.now() + 30 * DAY),
      eligibility,
      keywords,
      description: 'Enerji verimliliği ve pilot uygulama',
      trl,
    });
    const rows = [
      topic(OPEN_TOPIC, 'Enerji verimliliği pilotu', call.id, { restricted: null, countriesExcluded: [] }, ['enerji', 'verimlilik'], 6),
      topic(COUNTRY_TOPIC, 'Ülke engelli çağrı', call.id, { eligibleCountries: ['DE'], countriesExcluded: [] }, ['enerji', 'verimlilik'], 6),
      topic(GAP_TOPIC, 'Eksik bilgili çağrı', gapCall.id, { restricted: null, countriesExcluded: [] }, ['enerji'], null),
      topic(EXTRA_TOPICS[0] ?? 'NG630-TOPIC-X1', 'Enerji depolama çağrısı', call.id, { restricted: null, countriesExcluded: [] }, ['enerji', 'verimlilik'], 5),
      topic(EXTRA_TOPICS[1] ?? 'NG630-TOPIC-X2', 'Verimlilik ağı çağrısı', call.id, { restricted: null, countriesExcluded: [] }, ['verimlilik'], 7),
    ];
    for (const data of rows) {
      await tx.topic.upsert({ where: { identifier: data.identifier }, create: data, update: { status: 'OPEN', nextDeadlineAt: data.nextDeadlineAt } });
    }
  });
}

/** Closes every NG-630 topic (the list is then empty) and returns what to reopen. */
async function closeOpenCalls() {
  return ownerTx((tx) => tx.topic.updateMany({ where: { identifier: { startsWith: 'NG630-TOPIC-' }, status: 'OPEN' }, data: { status: 'CLOSED' } }));
}

async function reopenOpenCalls() {
  await ownerTx((tx) => tx.topic.updateMany({ where: { identifier: { startsWith: 'NG630-TOPIC-' } }, data: { status: 'OPEN' } }));
}

async function checkRows(seat: Seat): Promise<number> {
  return ownerTx((tx) => tx.callFitCheck.count({ where: { tenantId: seat.tenant } }));
}

async function resetChecks(seat: Seat) {
  await ownerTx((tx) => tx.callFitCheck.deleteMany({ where: { tenantId: requireId(seat.tenant, 'seat.tenant') } }));
}

const locked = (page: Page) => page.locator('[data-testid="call-fit-row"][data-locked="true"]');
const opened = (page: Page) => page.locator('[data-testid="call-fit-row"][data-locked="false"]');
const allowance = (page: Page) => page.getByTestId('call-fit-allowance');
/** Inline failure of an open/check action. Next's route announcer is also role=alert, so the locator is scoped to main. */
const failure = (page: Page) => page.locator('main p[role="alert"]');

/** Overflow in px of the whole document; 0 or less means no horizontal scroll. */
async function horizontalOverflow(page: Page): Promise<number> {
  return page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
}

/** WCAG 2 A/AA axe violations inside `scope` (the call screen by default). */
async function axeClean(page: Page, scope = '[data-testid="call-fit-screen"]'): Promise<string[]> {
  const axe = await new AxeBuilder({ page }).withTags(['wcag2a', 'wcag2aa']).include(scope).analyze();
  return axe.violations.map((v) => v.id);
}

/** Counts the POSTs that reach the check route (a click that is not sent is not counted). */
function countChecks(page: Page): { count: () => number; reset: () => void } {
  let n = 0;
  page.on('request', (r) => {
    if (r.method() === 'POST' && r.url().includes('/api/m0/open-calls/check')) n += 1;
  });
  return { count: () => n, reset: () => (n = 0) };
}

test.describe('open state (needs M0 open)', () => {
  test.skip(M0_SOON, OPEN_REASON);

  test.beforeAll(async () => {
    await seedOpenCalls();
    await ownerTx(async (tx) => {
      await tx.moduleState.create({ data: { tenantId: TENANT, moduleId: 'M0', status: 'ON', changedBy: USER } });
      await createProfile(tx, TENANT, [4, 7]);
      await tx.callFitCheck.deleteMany({ where: { tenantId: TENANT } });
    });
  });

  // The seeded tenant is on a paid platform plan (ng-pro trial): eligibility checks are unlimited there,
  // so every row is open and nothing is charged. The capped plan is covered below.
  test('unlimited plan: rows open on load, the allowance line says unlimited, and the page spends no check', async ({ page }) => {
    await signIn(page);
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.goto(`/tr/${WS}/modules/call-fit`);
    const row = page.getByTestId('call-fit-row').first();
    await expect(row).toHaveAttribute('data-locked', 'false');
    await expect(page.getByTestId('call-fit-score').first()).toBeVisible();
    await expect(allowance(page)).toContainText('sınırsızdır');
    await expect(allowance(page)).not.toContainText('null');
    await shot(page, { path: `${SHOTS}/open-unlimited-tr-1440.png`, fullPage: true });
    expect(await checkRows({ ...SEATS[0]!, tenant: TENANT })).toBe(0);
  });

  test('390 px: no horizontal overflow, WCAG AA axe clean, EN copy', async ({ page }) => {
    await signIn(page);
    await page.setViewportSize({ width: 390, height: 844 });
    await page.goto(`/en/${WS}/modules/call-fit`);
    await expect(page.getByTestId('call-fit-row').first()).toBeVisible();
    await expect(allowance(page)).toContainText('Checks are unlimited on this plan.');
    expect(await horizontalOverflow(page)).toBeLessThanOrEqual(0);
    expect(await axeClean(page)).toEqual([]);
    await shot(page, { path: `${SHOTS}/open-unlimited-en-390.png`, fullPage: true });
  });

  test('a reload spends nothing', async ({ page }) => {
    await signIn(page);
    await page.goto(`/tr/${WS}/modules/call-fit`);
    await expect(page.getByTestId('call-fit-row').first()).toBeVisible();
    await page.reload();
    await expect(page.getByTestId('call-fit-row').first()).toBeVisible();
    expect(await checkRows({ ...SEATS[0]!, tenant: TENANT })).toBe(0);
  });
});

test.describe('capped plan: ng-free, 3 checks a month', () => {
  test.skip(M0_SOON, OPEN_REASON);

  test.beforeAll(async () => {
    await seedSeat(FREE);
    await seedSeat(NO_PROFILE);
    await seedSeat(NO_TRL);
    await seedSeat(B8);
    await seedSeat(STATE_WIDE);
    await seedSeat(STATE_NARROW);
    await seedOpenCalls();
  });

  test.afterAll(async () => {
    await reopenOpenCalls();
  });

  test('B-1 locked list: loading and reloading spend no check (CallFitCheck stays 0)', async ({ page }) => {
    await resetChecks(FREE);
    await signInSeat(page, FREE);
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.goto(`/tr/${FREE.ws}/modules/call-fit`);
    await expect(locked(page).first()).toBeVisible();
    expect(await locked(page).count()).toBeGreaterThanOrEqual(5);
    await expect(allowance(page)).toContainText('0 / 3');
    await expect(page.getByText('Çağrının TRL bilgisi (karşılaştırılmadı)').first()).toBeVisible();
    expect(await checkRows(FREE)).toBe(0);
    await page.reload();
    await expect(locked(page).first()).toBeVisible();
    expect(await checkRows(FREE)).toBe(0);
    expect(await axeClean(page)).toEqual([]);
    await shot(page, { path: `${SHOTS}/kilitli-tr-1440.png`, fullPage: true });
  });

  test('B-2 first open shows 1 / 3 and one DB row; a double click on the next row sends one POST and opens one more call', async ({ page }) => {
    await resetChecks(FREE);
    await signInSeat(page, FREE);
    await page.setViewportSize({ width: 1440, height: 900 });
    const sent = countChecks(page);
    await page.goto(`/tr/${FREE.ws}/modules/call-fit`);
    await expect(locked(page).first()).toBeVisible();
    await locked(page).first().getByRole('button').click();
    await expect(opened(page)).toHaveCount(1);
    await expect(allowance(page)).toContainText('1 / 3');
    expect(await checkRows(FREE)).toBe(1);
    expect(sent.count(), 'POSTs for one click').toBe(1);
    // The double click lands on the second row (the first one is already open): DB 1 -> 2 is the expected result.
    // What must stay at one is the POST count: the second click of the double click is not sent.
    sent.reset();
    // NG-630 A-3: the opened row's heading takes the focus.
    await expect.poll(() => page.evaluate(() => document.activeElement?.tagName)).toBe('H2');
    await shot(page, { path: `${SHOTS}/acik-ilk-tr-1440.png`, fullPage: true });

    await locked(page).first().getByRole('button').dblclick();
    await expect(opened(page)).toHaveCount(2);
    await expect(allowance(page)).toContainText('2 / 3');
    expect(await checkRows(FREE)).toBe(2);
    expect(sent.count(), 'POSTs for the double click').toBe(1);
  });

  test('B-3 the third open uses the last check; the others say so; a reload keeps opened rows and the DB at 3', async ({ page }) => {
    await resetChecks(FREE);
    await signInSeat(page, FREE);
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.goto(`/tr/${FREE.ws}/modules/call-fit`);
    for (let i = 1; i <= 3; i += 1) {
      await expect(locked(page).first()).toBeVisible();
      await locked(page).first().getByRole('button').click();
      await expect(opened(page)).toHaveCount(i);
    }
    await expect(allowance(page)).toContainText('3 / 3');
    expect(await checkRows(FREE)).toBe(3);
    await expect(page.getByTestId('call-fit-exhausted').first()).toBeVisible();
    expect(await page.locator('[data-locked="true"] button').count()).toBe(0);
    await shot(page, { path: `${SHOTS}/hak-bitti-tr-1440.png`, fullPage: true });

    await page.reload();
    await expect(opened(page)).toHaveCount(3);
    await expect(page.getByTestId('call-fit-exhausted').first()).toBeVisible();
    expect(await checkRows(FREE)).toBe(3);
    await shot(page, { path: `${SHOTS}/hak-bitti-yenileme-tr-1440.png`, fullPage: true });
  });

  test('B-4 two tabs: the tab that spent the last check is fine; the other tab says the allowance is used up', async ({ page }) => {
    await resetChecks(FREE);
    await signInSeat(page, FREE);
    await page.setViewportSize({ width: 1440, height: 900 });
    const other = await page.context().newPage();
    await other.setViewportSize({ width: 1440, height: 900 });
    await page.goto(`/tr/${FREE.ws}/modules/call-fit`);
    await other.goto(`/tr/${FREE.ws}/modules/call-fit`);
    await expect(locked(other).first()).toBeVisible();
    for (let i = 1; i <= 3; i += 1) {
      await expect(locked(page).first()).toBeVisible();
      await locked(page).first().getByRole('button').click();
      await expect(opened(page)).toHaveCount(i);
    }
    expect(await checkRows(FREE)).toBe(3);
    // The second tab was loaded before the clicks, so it still shows every row locked. Its first row was paid by
    // the first tab; re-opening a paid call is free (server answers "not charged"), so the probe targets the last
    // call, which nobody has opened yet. The server refuses it with planLimit.
    await other.locator('[data-testid="call-fit-row"][data-locked="true"]').last().getByRole('button').click();
    // NG-661: a 403 on the allowance shows no red alert. The row keeps the used-up line, the live region says it once,
    // and focus moves to the row heading so it is not lost when the open button goes.
    await expect(failure(other)).toHaveCount(0);
    await expect(other.getByTestId('call-fit-exhausted').first()).toBeVisible();
    await expect(other.locator('[aria-live="polite"]')).toContainText('Bu ay kontrol hakkınız bitti. Haklar ');
    await expect.poll(() => other.evaluate(() => document.activeElement?.tagName)).toBe('H2');
    expect(await checkRows(FREE)).toBe(3);
    await shot(other, { path: `${SHOTS}/iki-sekme-hak-bitti-tr-1440.png`, fullPage: true });
    await other.close();
  });

  test('B-5a a call that excludes this organisation: "cannot apply" first, no score number; the real answer is recorded', async ({ page }) => {
    await resetChecks(FREE);
    await signInSeat(page, FREE);
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.goto(`/tr/${FREE.ws}/modules/call-fit`);
    const row = locked(page).filter({ hasText: 'Ülke engelli çağrı' });
    await expect(row).toHaveCount(1);
    const answer = page.waitForResponse((r) => r.url().includes('/api/m0/open-calls/check') && r.request().method() === 'POST');
    await row.getByRole('button').click();
    const body = (await (await answer).json()) as { item: { status: string; score: number | null; locked: boolean } };
    console.log(`[NG-630 B-5a] real answer: status=${body.item.status} score=${JSON.stringify(body.item.score)}`);
    expect(body.item.status).toBe('country_not_eligible');
    await expect(page.getByTestId('call-fit-blocked')).toHaveText('Bu çağrıya başvuramazsınız: ülke şartı uymuyor.');
    await expect(page.getByTestId('call-fit-score')).toHaveText('Uygun olmadığı için puan gösterilmez.');
    expect(await checkRows(FREE)).toBe(1);
    await shot(page, { path: `${SHOTS}/ulke-engelli-tr-1440.png`, fullPage: true });
  });

  test('B-5b an empty profile says so with a link to the profile', async ({ page }) => {
    await signInSeat(page, NO_PROFILE);
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.goto(`/tr/${NO_PROFILE.ws}/modules/call-fit`);
    await expect(page.getByTestId('call-fit-profile')).toContainText('Önce profilinizi doldurun.');
    await expect(page.getByTestId('call-fit-profile').getByRole('link')).toBeVisible();
    await shot(page, { path: `${SHOTS}/bos-profil-tr-1440.png`, fullPage: true });
  });

  test('B-5c an incomplete profile names the missing field in words', async ({ page }) => {
    await signInSeat(page, NO_TRL);
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.goto(`/tr/${NO_TRL.ws}/modules/call-fit`);
    await expect(page.getByTestId('call-fit-profile')).toContainText('Eksik alanlar: TRL aralığı.');
    await shot(page, { path: `${SHOTS}/eksik-profil-tr-1440.png`, fullPage: true });
  });

  test('B-5d no open call: the empty sentence', async ({ page }) => {
    await signInSeat(page, FREE);
    await closeOpenCalls();
    try {
      await page.goto(`/tr/${FREE.ws}/modules/call-fit`);
      // NG-661: no open call at all is its own sentence; "none fits the profile" is only for open calls that do not match.
      await expect(page.getByTestId('call-fit-empty')).toHaveText('Şu an açık çağrı yok.');
      await shot(page, { path: `${SHOTS}/acik-cagri-yok-tr-1440.png`, fullPage: true });
    } finally {
      await reopenOpenCalls();
    }
  });

  // B-6: these answers are stubbed in the browser (page.route); no server answer is produced. Say so in the report.
  test('B-6a 500 on a check: plain sentence, no status code', async ({ page }) => {
    await resetChecks(FREE);
    await signInSeat(page, FREE);
    await page.route('**/api/m0/open-calls/check', (route) => route.fulfill({ status: 500, contentType: 'application/json', body: '{"error":"boom"}' }));
    await page.goto(`/tr/${FREE.ws}/modules/call-fit`);
    await locked(page).first().getByRole('button').click();
    await expect(failure(page)).toHaveText('Beklenmeyen bir hata oluştu. Lütfen tekrar deneyin.');
    expect(await checkRows(FREE)).toBe(0);
  });

  test('B-6b 429 with Retry-After: the seconds are shown', async ({ page }) => {
    await signInSeat(page, FREE);
    await page.route('**/api/m0/open-calls/check', (route) =>
      route.fulfill({ status: 429, contentType: 'application/json', headers: { 'Retry-After': '42' }, body: '{"error":"rate_limited"}' }),
    );
    await page.goto(`/tr/${FREE.ws}/modules/call-fit`);
    await locked(page).first().getByRole('button').click();
    await expect(failure(page)).toHaveText('Çok fazla istek gönderildi. 42 saniye sonra tekrar deneyin.');
  });

  test('B-6c network failure: the connection sentence', async ({ page }) => {
    await signInSeat(page, FREE);
    await page.route('**/api/m0/open-calls/check', (route) => route.abort('failed'));
    await page.goto(`/tr/${FREE.ws}/modules/call-fit`);
    await locked(page).first().getByRole('button').click();
    await expect(failure(page)).toContainText('Bağlantı kurulamadı.');
  });

  test('B-7 keyboard only: Tab to a locked row, Enter opens it, focus lands on the opened row heading', async ({ page }) => {
    await resetChecks(FREE);
    await signInSeat(page, FREE);
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.goto(`/tr/${FREE.ws}/modules/call-fit`);
    await expect(locked(page).first()).toBeVisible();
    let presses = 0;
    for (; presses < 80; presses += 1) {
      await page.keyboard.press('Tab');
      const onRowButton = await page.evaluate(() => document.activeElement?.getAttribute('aria-label')?.includes('için puanı ve gerekçeyi aç') ?? false);
      if (onRowButton) break;
    }
    console.log(`[NG-630 B-7] Tab presses to reach the first locked row's button: ${presses + 1}`);
    await page.keyboard.press('Enter');
    await expect(opened(page)).toHaveCount(1);
    await expect.poll(() => page.evaluate(() => document.activeElement?.tagName)).toBe('H2');
    // The focused heading is the opened row's own heading (id = call-fit-<identifier>), not the button or the page.
    expect(await page.evaluate(() => document.activeElement?.id ?? '')).toMatch(/^call-fit-NG630-/);
    expect(await checkRows(FREE)).toBe(1);
    expect(await axeClean(page)).toEqual([]);
  });

  test('B-8 TR and EN, 1440 and 390 px: no horizontal overflow, axe clean on the locked list', async ({ page }) => {
    // The list budget is per user (UserWindowLimiter). B-8 runs on its own seat, so it needs no wait for the
    // window to clear after B-1..B-7 have used FREE's budget.
    await resetChecks(B8);
    await signInSeat(page, B8);
    for (const [locale, width] of [
      ['en', 390],
      ['tr', 390],
      ['en', 1440],
    ] as const) {
      await page.setViewportSize({ width, height: width === 390 ? 844 : 900 });
      await page.goto(`/${locale}/${B8.ws}/modules/call-fit`);
      await expect(locked(page).first()).toBeVisible();
      expect(await horizontalOverflow(page), `${locale} ${width}px`).toBeLessThanOrEqual(0);
      expect(await axeClean(page), `axe ${locale} ${width}px`).toEqual([]);
      await shot(page, { path: `${SHOTS}/kilitli-${locale}-${width}.png`, fullPage: true });
    }
    expect(await checkRows(B8)).toBe(0);
  });

  // NG-630 Ö-2/notes: the four states the screen has (locked list, blocked call, open row, no check left), TR,
  // at 1440 and 390 px, each axe-clean. The exhausted frame at 390 px is the one the review asked for.
  for (const [seat, width] of [
    [STATE_WIDE, 1440],
    [STATE_NARROW, 390],
  ] as const) {
    test(`states, TR ${width} px: locked, blocked, open and no-check-left are axe clean; the list keeps 3 checks`, async ({ page }) => {
      await resetChecks(seat);
      await signInSeat(page, seat);
      await page.setViewportSize({ width, height: width === 390 ? 844 : 900 });
      await page.goto(`/tr/${seat.ws}/modules/call-fit`);
      await expect(locked(page).first()).toBeVisible();
      expect(await axeClean(page), `axe locked ${width}px`).toEqual([]);

      await locked(page).filter({ hasText: 'Ülke engelli çağrı' }).getByRole('button').click();
      await expect(page.getByTestId('call-fit-blocked')).toBeVisible();
      expect(await axeClean(page), `axe blocked ${width}px`).toEqual([]);

      await locked(page).first().getByRole('button').click();
      await expect(opened(page)).toHaveCount(2);
      expect(await axeClean(page), `axe open ${width}px`).toEqual([]);

      await locked(page).first().getByRole('button').click();
      await expect(page.getByTestId('call-fit-exhausted').first()).toBeVisible();
      expect(await axeClean(page), `axe no-check-left ${width}px`).toEqual([]);
      expect(await horizontalOverflow(page), `overflow ${width}px`).toBeLessThanOrEqual(0);
      await shot(page, { path: `${SHOTS}/hak-bitti-tr-${width}.png`, fullPage: true });
      expect(await checkRows(seat)).toBe(3);
    });
  }
});
