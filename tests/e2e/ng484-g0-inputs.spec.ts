import { test, expect, type Page } from '@playwright/test';

import { prisma } from '../../src/lib/db';
import { expectHydrated } from './fixtures/hydration';
import { shotsDir } from './fixtures/shots';
import { signInAs } from './fixtures/session';

/**
 * NG-484 (CANLI7-A1): the G0 gate screen takes its three records by real clicks, and the score is
 * then computed from what the screen holds.
 *
 *   - The owner sets EU Login and LEAR, approves the participation decision with a date and a
 *     reference; each save is read back from the database and survives a reload.
 *   - The G0 score row shows a number (not "Hesaplanamadı") once the topic's base rate and the
 *     organisation's CORDIS history exist.
 *   - A MEMBER sees the checklist and none of the three inputs (`manage_users`,
 *     `approve_dual_approval`).
 *
 * FIXTURE rows (no screen in this test writes them): the Pro subscription and ModuleState M5 (the
 * gate screen's module); the opportunity itself (its creation form is covered by
 * g0-g1-chain.spec.ts); the programme, call and topic; the TopicStat base rate; the CORDIS history
 * of the tenant's PIC; and the tenant's PIC, which is entered on the profile form elsewhere.
 */

const TENANT = 'ng484-g0-tenant';
const WORKSPACE = 'ng484-g0-workspace';
const SLUG = 'ng484-g0';
const OWNER = 'ng484-g0-owner';
const OWNER_EMAIL = 'ng484-g0-owner@fabrika.test';
const MEMBER = 'ng484-g0-member';
const MEMBER_EMAIL = 'ng484-g0-member@fabrika.test';
const OPP = 'ng484-g0-opp';
const PROGRAMME = 'ng484-g0-programme';
const CALL = 'ng484-g0-call';
const TOPIC = 'ng484-g0-topic';
const TOPIC_IDENTIFIER = 'HORIZON-NG484E2E-2027-01-D1-01';
const STAT_SOURCE = 'ng484-g0-e2e';
const PIC = '911484001';
const PARTNERS = ['922484001', '922484002'];
const PROJECTS = ['ng484-g0-project-1', 'ng484-g0-project-2', 'ng484-g0-project-3'];

const SHOTS = shotsDir('NG-484-screenshots');
const shot = (page: Page, name: string) => page.screenshot({ path: `${SHOTS}/NG-484-${name}.png`, fullPage: true });

async function rollback() {
  await prisma.internalApproval.deleteMany({ where: { tenantId: TENANT } });
  await prisma.orgReadiness.deleteMany({ where: { tenantId: TENANT } });
  await prisma.gateDecision.deleteMany({ where: { tenantId: TENANT } });
  await prisma.auditEvent.deleteMany({ where: { tenantId: TENANT } });
  await prisma.opportunity.deleteMany({ where: { tenantId: TENANT } });
  await prisma.subscription.deleteMany({ where: { tenantId: TENANT } });
  await prisma.moduleState.deleteMany({ where: { tenantId: TENANT } });
  await prisma.membership.deleteMany({ where: { tenantId: TENANT } });
  await prisma.user.deleteMany({ where: { id: { in: [OWNER, MEMBER] } } });
  await prisma.workspace.deleteMany({ where: { tenantId: TENANT } });
  await prisma.tenant.deleteMany({ where: { id: TENANT } });
  await prisma.topicStat.deleteMany({ where: { source: STAT_SOURCE } });
  await prisma.topic.deleteMany({ where: { id: TOPIC } });
  await prisma.call.deleteMany({ where: { id: CALL } });
  await prisma.programme.deleteMany({ where: { id: PROGRAMME } });
  await prisma.cordisParticipation.deleteMany({ where: { projectId: { in: PROJECTS } } });
  await prisma.cordisProjectTopic.deleteMany({ where: { projectId: { in: PROJECTS } } });
  await prisma.cordisProject.deleteMany({ where: { id: { in: PROJECTS } } });
  await prisma.cordisOrganization.deleteMany({ where: { organisationId: { in: [PIC, ...PARTNERS] } } });
}

async function seed() {
  await rollback();
  await prisma.tenant.create({
    data: { id: TENANT, name: SLUG, slug: SLUG, country: 'TR', orgType: 'SME', kind: 'ORGANIZATION', pic: PIC },
  });
  await prisma.workspace.create({ data: { id: WORKSPACE, tenantId: TENANT, name: SLUG, slug: SLUG } });
  for (const [id, email, role] of [
    [OWNER, OWNER_EMAIL, 'TENANT_OWNER'],
    [MEMBER, MEMBER_EMAIL, 'MEMBER'],
  ] as const) {
    await prisma.user.create({ data: { id, email, name: id, locale: 'tr' } });
    await prisma.membership.create({ data: { userId: id, tenantId: TENANT, role, workspaceIds: [WORKSPACE] } });
  }
  // FIXTURE: plan and the gate screen's module.
  await prisma.subscription.create({ data: { tenantId: TENANT, planId: 'pro', status: 'ACTIVE' } });
  await prisma.moduleState.create({ data: { tenantId: TENANT, moduleId: 'M5', status: 'ON', changedBy: STAT_SOURCE } });

  // FIXTURE: catalogue, base rate and CORDIS history for the score.
  await prisma.programme.create({ data: { id: PROGRAMME, name: 'NG484 E2E Programme', sourceKey: STAT_SOURCE } });
  await prisma.call.create({
    data: { id: CALL, programmeId: PROGRAMME, callIdentifier: 'HORIZON-NG484E2E-2027', title: 'NG484 E2E Call', currency: 'EUR' },
  });
  await prisma.topic.create({
    data: {
      id: TOPIC,
      callId: CALL,
      identifier: TOPIC_IDENTIFIER,
      title: 'NG484 E2E topic',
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
  // `topicPrefixOf` drops the last segment of the identifier.
  await prisma.topicStat.create({
    data: { topicPrefix: 'HORIZON-NG484E2E-2027-01-D1', country: null, proposals: 100, funded: 22, successRate: 22, source: STAT_SOURCE },
  });
  await prisma.cordisOrganization.createMany({
    data: [PIC, ...PARTNERS].map((organisationId) => ({ organisationId, name: `NG484 E2E ${organisationId}`, country: 'TR' })),
  });
  for (const id of PROJECTS) {
    await prisma.cordisProject.create({ data: { id, title: id, framework: 'HORIZON', masterCall: 'HORIZON-NG484E2E-2027-01-D1' } });
    await prisma.cordisProjectTopic.create({ data: { projectId: id, topicCode: 'HORIZON-NG484E2E-2027-01-D1' } });
    await prisma.cordisParticipation.createMany({
      data: [
        { projectId: id, organisationId: PIC, role: 'coordinator' },
        ...PARTNERS.map((organisationId) => ({ projectId: id, organisationId, role: 'participant' })),
      ],
    });
  }

  // The opportunity sits at G0 with the topic attached (its creation form is another test's).
  await prisma.opportunity.create({
    data: { id: OPP, tenantId: TENANT, workspaceId: WORKSPACE, title: 'NG-484 G0 girdi fırsatı', stage: 'G0', topicId: TOPIC_IDENTIFIER },
  });
}

const signInOwner = (page: Page) => signInAs(page, { id: OWNER, email: OWNER_EMAIL, role: 'TENANT_OWNER', tenantId: TENANT });
const signInMember = (page: Page) => signInAs(page, { id: MEMBER, email: MEMBER_EMAIL, role: 'MEMBER', tenantId: TENANT });
const gateUrl = `/tr/${SLUG}/pipeline/${OPP}/gates/G0`;

test.describe.configure({ mode: 'serial' });

test.beforeAll(seed);
test.afterAll(async () => {
  if (process.env.NG484_KEEP !== '1') await rollback();
});

test('G0 inputs: the owner enters EU Login, LEAR and the participation decision, and a score appears', async ({ page }) => {
  await signInOwner(page);
  await page.goto(gateUrl);
  await expectHydrated(page.getByTestId('gate-checklist'));
  await shot(page, 'g0-before');

  // EU Login and LEAR: a select each, saved on change.
  await page.getByTestId('gate-input-euLoginReady').selectOption('yes');
  await expect.poll(async () => (await prisma.orgReadiness.findFirst({ where: { tenantId: TENANT } }))?.euLoginReady).toBe(true);
  await page.getByTestId('gate-input-learReady').selectOption('yes');
  await expect.poll(async () => (await prisma.orgReadiness.findFirst({ where: { tenantId: TENANT } }))?.learReady).toBe(true);

  // Participation decision: approved, a date and a reference, then save.
  await page.getByTestId('gate-input-participation-approved').check();
  await page.getByTestId('gate-input-participation-date').fill('2027-01-15');
  await page.getByTestId('gate-input-participation-ref').fill('KRL-NG484-2027-01');
  await page.getByTestId('gate-input-participation-save').click();
  await expect(page.getByRole('status')).toContainText('Kaydedildi');
  await expect
    .poll(async () => {
      const row = await prisma.internalApproval.findFirst({ where: { opportunityId: OPP } });
      return row ? { approved: row.approvedAt !== null, ref: row.councilDecisionRef } : null;
    })
    .toEqual({ approved: true, ref: 'KRL-NG484-2027-01' });

  // The saved values come back after a reload, and the score is a number.
  await page.reload();
  await expectHydrated(page.getByTestId('gate-checklist'));
  await expect(page.getByTestId('gate-input-euLoginReady')).toHaveValue('yes');
  await expect(page.getByTestId('gate-input-learReady')).toHaveValue('yes');
  await expect(page.getByTestId('gate-input-participation-approved')).toBeChecked();
  await expect(page.getByTestId('gate-input-participation-ref')).toHaveValue('KRL-NG484-2027-01');
  // The decision date is the council date that was typed, and it is what the form shows back.
  await expect(page.getByTestId('gate-input-participation-date')).toHaveValue('2027-01-15');
  const decisionAtOf = async () =>
    (await prisma.internalApproval.findFirst({ where: { opportunityId: OPP } }))?.councilDecisionAt?.toISOString() ?? null;
  expect(await decisionAtOf()).toBe('2027-01-15T00:00:00.000Z');

  // Changing only the reference keeps the stored decision date (it is not reset to the approval date).
  await page.getByTestId('gate-input-participation-ref').fill('KRL-NG484-2027-02');
  await page.getByTestId('gate-input-participation-save').click();
  await expect(page.getByRole('status')).toContainText('Kaydedildi');
  await expect.poll(async () => (await prisma.internalApproval.findFirst({ where: { opportunityId: OPP } }))?.councilDecisionRef).toBe('KRL-NG484-2027-02');
  expect(await decisionAtOf()).toBe('2027-01-15T00:00:00.000Z');
  // Reload so the form shows the stored state before the next change.
  await page.reload();
  await expectHydrated(page.getByTestId('gate-checklist'));

  // Withdrawing the approval does not delete the stored decision date.
  await page.getByTestId('gate-input-participation-approved').uncheck();
  await page.getByTestId('gate-input-participation-save').click();
  await expect.poll(async () => (await prisma.internalApproval.findFirst({ where: { opportunityId: OPP } }))?.approvedAt ?? null).toBeNull();
  expect(await decisionAtOf()).toBe('2027-01-15T00:00:00.000Z');
  await page.reload();
  await expectHydrated(page.getByTestId('gate-checklist'));
  await page.getByTestId('gate-input-participation-approved').check();
  await page.getByTestId('gate-input-participation-save').click();
  await expect.poll(async () => (await prisma.internalApproval.findFirst({ where: { opportunityId: OPP } }))?.approvedAt ?? null).not.toBeNull();
  await page.reload();
  await expectHydrated(page.getByTestId('gate-checklist'));

  const scoreRow = page.locator('[data-testid="gate-checklist"] [data-key="score"]');
  await expect(scoreRow).not.toContainText('Hesaplanamadı');
  await expect(scoreRow).toContainText('/ 100');

  // The two links: PIC on the profile form, the topic success rate for the admin.
  await expect(page.locator('[data-key="pic"]').getByRole('link')).toHaveAttribute('href', `/tr/${SLUG}/settings/profile`);
  await expect(scoreRow.getByRole('link')).toHaveAttribute('href', '/tr/admin/topic-stats');
  await shot(page, 'g0-after');

  // Phone width: the checklist with its inputs stacks and nothing scrolls sideways.
  await page.setViewportSize({ width: 390, height: 844 });
  const overflow = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
  expect(overflow).toBeLessThanOrEqual(0);
  await shot(page, 'g0-after-mobile');
});

test('G0 inputs for a MEMBER: the checklist shows, no input is offered', async ({ page }) => {
  await signInMember(page);
  await page.goto(gateUrl);
  await expect(page.getByTestId('gate-checklist')).toBeVisible();
  await expect(page.getByTestId('gate-input-euLoginReady')).toHaveCount(0);
  await expect(page.getByTestId('gate-input-learReady')).toHaveCount(0);
  await expect(page.getByTestId('gate-input-participation-save')).toHaveCount(0);
  await shot(page, 'g0-member');
});
