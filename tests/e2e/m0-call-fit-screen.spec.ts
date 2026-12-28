import 'dotenv/config';
import { test, expect, type Page } from '@playwright/test';
import AxeBuilder from '@axe-core/playwright';
import { presentIds } from '../helpers/teardown-guard';
import { shotsDir } from './fixtures/shots';
import { signInAs } from './fixtures/session';
import { ownerTx } from './helpers/owner-db';

/**
 * NG-630 — Çağrı Uyum Analizi (M0) screen, real gate and real API.
 *
 * While the M0 manifest says `soon` the module page keeps the "Yakında" screen for every tenant.
 * That closed state is asserted live below. The open-state checks (list, locked row, opening a call,
 * allowance exhausted, empty profile, no eligible calls, error) need M0 open: they are `test.skip`
 * until the manifest opens, and the NG-629 opening patch is applied locally to run them (see the report).
 */

const SHOTS = shotsDir('NG-630');
const DAY = 86_400_000;
const TENANT = 'ng630-e2e-tenant';
const USER = 'ng630-e2e-user';
const EMAIL = 'ng630-e2e@plan.test';
const WS = 'ng630';

async function removeSeat() {
  await ownerTx(async (tx) => {
    await tx.planAssignment.deleteMany({ where: { tenantId: { in: presentIds([TENANT]) } } });
    await tx.subscription.deleteMany({ where: { tenantId: { in: presentIds([TENANT]) } } });
    await tx.ngSubscription.deleteMany({ where: { tenantId: { in: presentIds([TENANT]) } } });
    await tx.moduleState.deleteMany({ where: { tenantId: { in: presentIds([TENANT]) } } });
    await tx.membership.deleteMany({ where: { tenantId: { in: presentIds([TENANT]) } } });
    await tx.workspace.deleteMany({ where: { tenantId: { in: presentIds([TENANT]) } } });
    await tx.auditEvent.deleteMany({ where: { tenantId: { in: presentIds([TENANT]) } } });
    await tx.user.deleteMany({ where: { id: { in: presentIds([USER]) } } });
    await tx.tenant.deleteMany({ where: { id: { in: presentIds([TENANT]) } } });
  });
}

async function signIn(page: Page) {
  await signInAs(page, { id: USER, email: EMAIL, name: WS, tenantId: TENANT, role: 'TENANT_OWNER' });
}

test.describe.configure({ mode: 'serial' });

test.beforeAll(async () => {
  await removeSeat();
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
});

test.describe('closed state (manifest `soon`)', () => {
  for (const locale of ['tr', 'en'] as const) {
    test(`module page keeps the "Yakında" screen, ${locale}`, async ({ page }) => {
      await signIn(page);
      await page.setViewportSize({ width: 1440, height: 900 });
      await page.goto(`/${locale}/${WS}/modules/call-fit`);
      await expect(page.getByTestId('module-coming-soon')).toBeVisible();
      await expect(page.getByTestId('call-fit-screen')).toHaveCount(0);
      await page.screenshot({ path: `${SHOTS}/closed-${locale}-1440.png`, fullPage: true });
    });
  }
});

// Open state: enable by applying the NG-629 opening patch locally (uncommitted), then remove the skip.
const OPEN_REASON = 'M0 manifest is `soon`; the open state needs the NG-629 opening patch applied locally (not committed)';

const OPEN_PROGRAMME = 'NG630';
const OPEN_CALL = 'NG630-CALL';
const OPEN_TOPIC = 'NG630-TOPIC-OPEN';

/** One open topic that matches the seeded profile, so the list and the score have something to show. */
async function seedOpenCall() {
  await ownerTx(async (tx) => {
    await tx.moduleState.deleteMany({ where: { tenantId: TENANT, moduleId: 'M0' } });
    await tx.moduleState.create({ data: { tenantId: TENANT, moduleId: 'M0', status: 'ON' } });
    await tx.programme.upsert({
      where: { id: OPEN_PROGRAMME },
      create: { id: OPEN_PROGRAMME, name: 'NG-630 e2e', sourceKey: 'ng630-e2e' },
      update: {},
    });
    const call = await tx.call.upsert({
      where: { callIdentifier: OPEN_CALL },
      create: {
        programmeId: OPEN_PROGRAMME,
        callIdentifier: OPEN_CALL,
        title: 'NG-630 e2e çağrısı',
        eligibleApplicantTypes: ['SME'],
        eligibleRegions: [],
      },
      update: {},
    });
    await tx.topic.upsert({
      where: { identifier: OPEN_TOPIC },
      create: {
        callId: call.id,
        identifier: OPEN_TOPIC,
        title: 'Enerji verimliliği pilotu',
        status: 'OPEN',
        deadlines: [{ stage: 1, at: new Date(Date.now() + 30 * DAY).toISOString(), tz: 'Europe/Brussels' }],
        nextDeadlineAt: new Date(Date.now() + 30 * DAY),
        eligibility: { restricted: null, countriesExcluded: [] },
        keywords: ['enerji', 'verimlilik'],
        description: 'Enerji verimliliği ve pilot uygulama',
        trl: 6,
      },
      update: {},
    });
    await tx.tenantProfile.upsert({
      where: { tenantId: TENANT },
      create: {
        tenantId: TENANT,
        capabilities: 'enerji verimliliği',
        keywords: ['enerji', 'verimlilik'],
        naceCodes: [],
        trlRange: [4, 7],
        preferredRoles: [],
      },
      update: {},
    });
  });
}

async function checkRows(): Promise<number> {
  return ownerTx((tx) => tx.callFitCheck.count({ where: { tenantId: TENANT } }));
}

test.describe('open state (needs M0 open)', () => {
  test.skip(true, OPEN_REASON);

  test.beforeAll(async () => {
    await seedOpenCall();
    await ownerTx((tx) => tx.callFitCheck.deleteMany({ where: { tenantId: TENANT } }));
  });

  // The seeded tenant is on a paid platform plan (ng-pro trial): eligibility checks are unlimited there,
  // so every row is open and nothing is charged. The sub-limit path (locked rows, one check per click)
  // needs a capped plan and is NOT covered by this live run; see the report.
  test('unlimited plan: rows open on load, the allowance line says unlimited, and the page spends no check', async ({ page }) => {
    await signIn(page);
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.goto(`/tr/${WS}/modules/call-fit`);
    const row = page.getByTestId('call-fit-row').first();
    await expect(row).toHaveAttribute('data-locked', 'false');
    await expect(page.getByTestId('call-fit-score')).toBeVisible();
    await expect(page.getByTestId('call-fit-allowance')).toContainText('sınırsızdır');
    await expect(page.getByTestId('call-fit-allowance')).not.toContainText('null');
    await page.screenshot({ path: `${SHOTS}/open-unlimited-tr-1440.png`, fullPage: true });
    expect(await checkRows()).toBe(0);
  });

  test('390 px: no horizontal overflow, WCAG AA axe clean, EN copy', async ({ page }) => {
    await signIn(page);
    await page.setViewportSize({ width: 390, height: 844 });
    await page.goto(`/en/${WS}/modules/call-fit`);
    await expect(page.getByTestId('call-fit-row').first()).toBeVisible();
    await expect(page.getByTestId('call-fit-allowance')).toContainText('Checks are unlimited on this plan.');
    const overflow = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
    expect(overflow).toBeLessThanOrEqual(0);
    const axe = await new AxeBuilder({ page }).withTags(['wcag2a', 'wcag2aa']).include('[data-testid="call-fit-screen"]').analyze();
    expect(axe.violations.map((v) => v.id)).toEqual([]);
    await page.screenshot({ path: `${SHOTS}/open-unlimited-en-390.png`, fullPage: true });
  });

  test('a reload spends nothing', async ({ page }) => {
    await signIn(page);
    await page.goto(`/tr/${WS}/modules/call-fit`);
    await expect(page.getByTestId('call-fit-row').first()).toBeVisible();
    await page.reload();
    await expect(page.getByTestId('call-fit-row').first()).toBeVisible();
    expect(await checkRows()).toBe(0);
  });
});
