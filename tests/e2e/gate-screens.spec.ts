import { test, expect, type Page } from '@playwright/test';

import { prisma } from '../../src/lib/db';
import { expectHydrated } from './fixtures/hydration';
import { shotsDir } from './fixtures/shots';
import { signInAs } from './fixtures/session';

/**
 * NG-21: the G0 and G1 gate screens, by real clicks, in two roles.
 *
 *   - An opportunity with something missing: the owner sees the list and a disabled approve
 *     button; a MEMBER sees the list and no button at all (`evaluate_gates`).
 *   - A confirmed partner seat before any G0 pass: the risky-start warning.
 *   - An opportunity whose G1 conditions hold: the owner approves, the decision is filed and the
 *     stage moves, read back from the database.
 *
 * FIXTURE rows (no screen writes them): the Pro subscription and ModuleState M5/M8; the G0 pass on
 * the G1 opportunity; the confirmed seat and its backup candidate (the M8 flow that writes them is
 * covered by g0-g1-chain.spec.ts).
 */

const TENANT = 'ng21-gates-tenant';
const WORKSPACE = 'ng21-gates-workspace';
const SLUG = 'ng21-gates';
const OWNER = 'ng21-gates-owner';
const OWNER_EMAIL = 'ng21-gates-owner@fabrika.test';
const MEMBER = 'ng21-gates-member';
const MEMBER_EMAIL = 'ng21-gates-member@fabrika.test';
const OPP_MISSING = 'ng21-gates-opp-missing';
const OPP_READY = 'ng21-gates-opp-ready';

// The matcher's breakdown shape (seat-dimension-scale.ts): only rows in it count as candidates.
const MATCH_BREAKDOWN = { topicExperience: 10, geographicBalance: 20, collabHistory: 5, rivalRisk: 0 };

const SHOTS = shotsDir('NG-21-screenshots');
const shot = (page: Page, name: string) => page.screenshot({ path: `${SHOTS}/NG-21-${name}.png`, fullPage: true });

async function rollback() {
  const tenantId = TENANT;
  await prisma.seatCandidate.deleteMany({ where: { tenantId } });
  await prisma.consortiumSeat.deleteMany({ where: { tenantId } });
  await prisma.gateDecision.deleteMany({ where: { tenantId } });
  await prisma.auditEvent.deleteMany({ where: { tenantId } });
  await prisma.opportunity.deleteMany({ where: { tenantId } });
  await prisma.subscription.deleteMany({ where: { tenantId } });
  await prisma.moduleState.deleteMany({ where: { tenantId } });
  await prisma.membership.deleteMany({ where: { tenantId } });
  await prisma.user.deleteMany({ where: { id: { in: [OWNER, MEMBER] } } });
  await prisma.workspace.deleteMany({ where: { tenantId } });
  await prisma.tenant.deleteMany({ where: { id: tenantId } });
}

async function seed() {
  await rollback();
  await prisma.tenant.create({ data: { id: TENANT, name: SLUG, slug: SLUG, country: 'TR', orgType: 'SME', kind: 'ORGANIZATION' } });
  await prisma.workspace.create({ data: { id: WORKSPACE, tenantId: TENANT, name: SLUG, slug: SLUG } });
  for (const [id, email, role] of [
    [OWNER, OWNER_EMAIL, 'TENANT_OWNER'],
    [MEMBER, MEMBER_EMAIL, 'MEMBER'],
  ] as const) {
    await prisma.user.create({ data: { id, email, name: id, locale: 'tr' } });
    await prisma.membership.create({ data: { userId: id, tenantId: TENANT, role, workspaceIds: [WORKSPACE] } });
  }
  // FIXTURE: plan and modules.
  await prisma.subscription.create({ data: { tenantId: TENANT, planId: 'pro', status: 'ACTIVE' } });
  await prisma.moduleState.createMany({
    data: ['M5', 'M8'].map((moduleId) => ({ tenantId: TENANT, moduleId, status: 'ON' as const, changedBy: 'ng21-e2e' })),
  });

  // No topic: G0 scores far below its threshold, so the engine lists it as missing. A partner is
  // already confirmed: work for G1 started before G0 was passed.
  await prisma.opportunity.create({
    data: { id: OPP_MISSING, tenantId: TENANT, workspaceId: WORKSPACE, title: 'NG-21 eksikli fırsat', stage: 'G0' },
  });
  await prisma.consortiumSeat.create({
    data: { tenantId: TENANT, opportunityId: OPP_MISSING, roleKey: 'research', status: 'CONFIRMED', organizationId: 'NG21-PIC-1' },
  });

  // G1 holds: G0 passed (FIXTURE), one critical seat confirmed with a member, a backup candidate.
  await prisma.opportunity.create({
    data: { id: OPP_READY, tenantId: TENANT, workspaceId: WORKSPACE, title: 'NG-21 hazır fırsat', stage: 'G0' },
  });
  await prisma.gateDecision.create({
    data: { tenantId: TENANT, opportunityId: OPP_READY, gate: 'G0', passed: true, inputs: {}, ruleVersion: '1.0', decidedBy: 'ng21-e2e-fixture' },
  });
  const seat = await prisma.consortiumSeat.create({
    data: { tenantId: TENANT, opportunityId: OPP_READY, roleKey: 'research', status: 'CONFIRMED', organizationId: 'NG21-PIC-1' },
  });
  await prisma.seatCandidate.create({
    data: { tenantId: TENANT, seatId: seat.id, organizationId: 'NG21-PIC-2', score: 9, breakdown: MATCH_BREAKDOWN, rank: 1 },
  });
}

const signInOwner = (page: Page) => signInAs(page, { id: OWNER, email: OWNER_EMAIL, role: 'TENANT_OWNER', tenantId: TENANT });
const signInMember = (page: Page) => signInAs(page, { id: MEMBER, email: MEMBER_EMAIL, role: 'MEMBER', tenantId: TENANT });

test.describe.configure({ mode: 'serial' });

test.beforeAll(seed);
test.afterAll(async () => {
  if (process.env.NG21_GATES_KEEP !== '1') await rollback();
});

test('G0 with something missing: the owner sees the list, the approve button is off, the risk is flagged', async ({ page }) => {
  await signInOwner(page);
  await page.goto(`/tr/${SLUG}/pipeline/${OPP_MISSING}/gates/G0`);

  const missing = page.getByTestId('gate-missing-list');
  await expect(missing).toBeVisible();
  // No topic: the scorer still answers, far below the threshold the engine reads.
  await expect(missing.locator('li[data-code="G0_SCORE_BELOW"]')).toHaveCount(1);

  const approve = page.getByTestId('gate-approve');
  await expect(approve).toBeVisible();
  await expect(approve).toBeDisabled();
  await expect(approve).toHaveAttribute('aria-describedby', 'gate-approve-hint');

  await expect(page.getByTestId('gate-risky-start')).toContainText('Riskli başlangıç');
  // The G0 records the engine does not decide on yet are marked, not counted as blocking.
  await expect(page.locator('[data-testid="gate-checklist"] [data-key="euLogin"]')).toContainText('kural beklemede');
  await shot(page, 'g0-owner-missing');

  // Nothing was filed by looking.
  expect(await prisma.gateDecision.count({ where: { opportunityId: OPP_MISSING } })).toBe(0);
});

test('G0 for a MEMBER: the same list, no approve button', async ({ page }) => {
  await signInMember(page);
  await page.goto(`/tr/${SLUG}/pipeline/${OPP_MISSING}/gates/G0`);
  await expect(page.getByTestId('gate-missing-list')).toBeVisible();
  await expect(page.getByTestId('gate-approve')).toHaveCount(0);
  await shot(page, 'g0-member');

  // Phone width: the checklist stacks, nothing scrolls sideways.
  await page.setViewportSize({ width: 390, height: 844 });
  await expect(page.getByTestId('gate-checklist')).toBeVisible();
  const overflow = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
  expect(overflow).toBeLessThanOrEqual(0);
  await shot(page, 'g0-member-mobile');
});

test('G1 ready: the owner approves, the decision is filed and the stage moves', async ({ page }) => {
  await signInOwner(page);
  await page.goto(`/tr/${SLUG}/pipeline/${OPP_READY}`);
  // The way in from the opportunity: the detail page links the screen for the current gate.
  const link = page.getByTestId('pipeline-gate-screens');
  await expectHydrated(link);
  await link.click();
  await page.getByTestId('gate-tab-G1').click();
  await expect(page).toHaveURL(new RegExp(`/pipeline/${OPP_READY}/gates/G1$`));

  await expect(page.getByTestId('gate-missing-empty')).toBeVisible();
  for (const rule of ['nda', 'budgetThreshold', 'partnerWithdrawal']) {
    await expect(page.getByTestId(`gate-pending-${rule}`)).toHaveText('kural beklemede');
  }
  await expect(page.getByTestId('gate-risky-start')).toHaveCount(0);
  // Letters of intent: the rule exists and ships off (NG-364), so it is "off", not "pending".
  const checklist = page.getByTestId('gate-checklist');
  await expect(checklist.locator('[data-key="loi"]')).toContainText('kural kapalı');
  // The partner count is a number, not a condition: no rule note under it.
  await expect(checklist.locator('[data-key="partners"]')).toHaveText(/1 \/ 1 koltuk dolu$/);

  const approve = page.getByTestId('gate-approve');
  await expect(approve).toBeEnabled();
  await shot(page, 'g1-owner-ready');
  await approve.click();

  await expect(page.getByTestId('gate-approve-result')).toContainText('G1 kapısı onaylandı');
  await shot(page, 'g1-owner-approved');

  const decisions = await prisma.gateDecision.findMany({
    where: { opportunityId: OPP_READY, gate: 'G1' },
    select: { passed: true, decidedBy: true },
  });
  const opp = await prisma.opportunity.findUniqueOrThrow({ where: { id: OPP_READY }, select: { stage: true } });
  console.log(`[NG-21 DB] G1 decisions: ${JSON.stringify(decisions)} stage: ${opp.stage}`);
  expect(decisions).toEqual([{ passed: true, decidedBy: OWNER }]);
  expect(opp.stage).toBe('G1');
});
