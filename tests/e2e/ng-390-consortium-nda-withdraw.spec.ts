import { test, expect, type Page } from '@playwright/test';

import { prisma } from '../../src/lib/db';
import { shotsDir } from './fixtures/shots';
import { signInAs } from './fixtures/session';
import { presentIds, requireId } from '../helpers/teardown-guard';

/**
 * NG-390 (K-589950 = A, K-589952 = A): the consortium screen's two member actions, end to end.
 *
 * - "NDA imzalandı olarak kaydet" on a seated critical member: the NDA button goes away once the NDA
 *   is on file, and the row stores who and when.
 * - "Çekildi olarak işaretle" with a reason: the seat reopens (no member, no NDA), the withdrawal keeps
 *   its reason, and the screen shows the seat open.
 *
 * The rules are the server's (m8 seat-member-records.ts, evaluate.ts G1); this spec only proves the
 * buttons reach them and the screen follows the server's answer.
 */

const SHOTS = shotsDir('NG-390-fe-gnd');
const TENANT = 'demo-tenant';
const WORKSPACE = 'main';
const OPP = 'ng390-e2e-opp';
const SEAT = 'ng390-e2e-seat-research';
const SEAT_ROLE = 'research';
const SEAT_ROW_TESTID = `m8-builder-seat-${SEAT_ROLE}`;
const PIC = 'NG390E2E-PIC-RES';
const PIC_BACKUP = 'NG390E2E-PIC-BACKUP';
const URL = `/tr/${WORKSPACE}/pipeline/${OPP}/consortium`;
const USER = { id: 'demo-user-alice', email: 'alice@fabrika.test', tenantId: TENANT, role: 'PIPELINE_MANAGER' };
const MATCH_BREAKDOWN = { topicExperience: 30, geographicBalance: 25, collabHistory: 20, rivalRisk: 0 };
const REASON = 'NG-390 e2e: left the consortium after the call';

async function seed() {
  await rollback();
  await prisma.moduleState.upsert({
    where: { tenantId_moduleId: { tenantId: TENANT, moduleId: 'M8' } },
    create: { tenantId: TENANT, moduleId: 'M8', status: 'ON' },
    update: { status: 'ON' },
  });
  const workspace = await prisma.workspace.findFirstOrThrow({ where: { tenantId: TENANT, slug: WORKSPACE }, select: { id: true } });
  await prisma.opportunity.create({
    data: { id: OPP, tenantId: TENANT, workspaceId: workspace.id, title: 'NG-390 e2e — NDA and withdrawal', stage: 'G0', status: 'ACTIVE' },
  });
  await prisma.cordisOrganization.createMany({
    data: [
      { organisationId: PIC, name: 'NG390E2E Universitat Research', country: 'ES', activityType: 'HES', sme: false },
      { organisationId: PIC_BACKUP, name: 'NG390E2E Delft Backup Lab', country: 'NL', activityType: 'HES', sme: false },
    ],
  });
  // A critical member with no NDA on file; the screen offers the NDA button for it.
  await prisma.consortiumSeat.create({
    data: { id: SEAT, tenantId: TENANT, opportunityId: OPP, roleKey: SEAT_ROLE, status: 'CONFIRMED', organizationId: PIC },
  });
  await prisma.seatCandidate.createMany({
    data: [
      { tenantId: TENANT, seatId: SEAT, organizationId: PIC, score: 90, rank: 1, breakdown: MATCH_BREAKDOWN },
      { tenantId: TENANT, seatId: SEAT, organizationId: PIC_BACKUP, score: 81, rank: 2, breakdown: MATCH_BREAKDOWN },
    ],
  });
}

async function rollback() {
  await prisma.seatCandidate.deleteMany({ where: { seatId: { in: presentIds([SEAT]) } } });
  await prisma.partnerBudgetShare.deleteMany({ where: { seatId: { in: presentIds([SEAT]) } } });
  await prisma.gateDecision.deleteMany({ where: { opportunityId: { in: presentIds([OPP]) } } });
  await prisma.consortiumSeat.deleteMany({ where: { opportunityId: { in: presentIds([OPP]) } } });
  await prisma.opportunity.deleteMany({ where: { id: { in: presentIds([OPP]) } } });
  await prisma.cordisOrganization.deleteMany({ where: { organisationId: { in: presentIds([PIC, PIC_BACKUP]) } } });
}

async function open(page: Page) {
  requireId(SEAT, 'SEAT');
  await page.addInitScript(() => {
    window.localStorage.setItem('fabrika_cookie_consent', JSON.stringify({ necessary: true, analytics: true, marketing: true }));
  });
  await signInAs(page, USER);
  await page.goto(URL);
  await page.waitForURL(`**${URL}`, { timeout: 30_000 });
}

test.describe('NG-390 consortium: NDA and withdrawal', () => {
  test.beforeAll(async () => {
    await seed();
  });

  test.afterAll(async () => {
    await rollback();
    await prisma.$disconnect();
  });

  test('the NDA is recorded for the seated member, then the button is gone', async ({ page }) => {
    await open(page);
    const row = page.getByTestId(SEAT_ROW_TESTID);
    const recordNda = row.getByTestId('m8-builder-seat-record-nda');
    await expect(recordNda).toBeVisible();
    await page.screenshot({ path: `${SHOTS}/01-nda-before.png`, fullPage: true });

    await recordNda.click();

    await expect(row.getByTestId('m8-builder-seat-record-nda')).toHaveCount(0, { timeout: 15_000 });
    const stored = await prisma.consortiumSeat.findUniqueOrThrow({
      where: { id: SEAT },
      select: { ndaSignedAt: true, ndaSignedById: true, organizationId: true },
    });
    expect(stored.ndaSignedAt).not.toBeNull();
    expect(stored.ndaSignedById).toBe(USER.id);
    expect(stored.organizationId).toBe(PIC);
    await page.screenshot({ path: `${SHOTS}/02-nda-recorded.png`, fullPage: true });
  });

  test('a withdrawal with a reason reopens the seat and keeps the reason', async ({ page }) => {
    await open(page);
    const row = page.getByTestId(SEAT_ROW_TESTID);

    await row.getByTestId('m8-builder-seat-withdraw').click();
    await row.getByTestId('m8-builder-seat-withdraw-reason').fill(REASON);
    await page.screenshot({ path: `${SHOTS}/03-withdraw-form.png`, fullPage: true });
    await row.getByTestId('m8-builder-seat-withdraw-submit').click();

    // The seat has no member any more: the withdraw and confirm buttons leave the row.
    await expect(row.getByTestId('m8-builder-seat-withdraw')).toHaveCount(0, { timeout: 15_000 });
    await expect(row.getByTestId('m8-builder-seat-confirm')).toHaveCount(0);

    const stored = await prisma.consortiumSeat.findUniqueOrThrow({
      where: { id: SEAT },
      select: { status: true, organizationId: true, withdrawalReason: true, withdrawnAt: true, withdrawnOrganizationId: true },
    });
    expect(stored).toMatchObject({ status: 'OPEN', organizationId: null, withdrawalReason: REASON, withdrawnOrganizationId: PIC });
    expect(stored.withdrawnAt).not.toBeNull();
    await page.screenshot({ path: `${SHOTS}/04-withdrawn.png`, fullPage: true });
  });
});
