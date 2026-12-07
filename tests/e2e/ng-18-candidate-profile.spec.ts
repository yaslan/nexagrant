import { test, expect, type Page } from '@playwright/test';

import { prisma } from '../../src/lib/db';
import { recordContactLog } from '../../src/lib/contact-log/records';
import { shotsDir } from './fixtures/shots';
import { cleanupIdentity, seedIdentity, signInAs } from './fixtures/session';
import { presentIds, requireId } from '../helpers/teardown-guard';

/**
 * NG-18 (FE-3.2): the candidate profile and its contact history (spec §17.3, architecture §9.3).
 *
 * - Until the candidate accepts (seat CONFIRMED), its contact details reach only the coordinator who
 *   invites: the opportunity's owner with the invite permission. Any other role sees a notice, and
 *   the details are not in the HTML at all.
 * - The contact history comes from ContactLog (NG-56); written here through its one writer.
 * - The duplicate warning says only "this candidate is in another consortium": no name, no id.
 *
 * The rules are the server's (src/lib/contact-log/candidate-profile.ts); this spec proves that two
 * roles get two different pages and that the other consortium never reaches the browser.
 */

const SHOTS = shotsDir('NG-18-evidence');
const TENANT = 'demo-tenant';
const WORKSPACE = { id: 'ng18-e2e-ws', slug: 'ng18-e2e-ws', name: 'NG-18 e2e' };
const OPP = 'ng18-e2e-opp';
const OTHER_OPP = 'ng18-e2e-other-opp';
const OTHER_TITLE = 'NG18E2E Gizli Komşu Konsorsiyum';
const SEAT = 'ng18-e2e-seat-research';
const OTHER_SEAT = 'ng18-e2e-other-seat';
const PIC = 'NG18E2E-PIC-RES';
// NG-18 (7): a partner candidate has no CORDIS PIC; its row shows the partner name and profile link, and no invite button.
const PARTNER_SEAT = 'ng18-e2e-seat-partner';
const PARTNER_ORG = 'ng18-e2e-partner-org';
const PARTNER_NAME = 'NG18E2E Ortak Kurum';
const ORG_NAME = 'NG18E2E Research Institute';
const LEAD_ORG = 'ng18-e2e-lead-org';
const LEAD_CONTACT = 'ng18-e2e-lead-contact';
// Invented test data, not a person: the reserved .invalid domain and a placeholder number.
const CONTACT_NAME = 'NG18E2E Test Kisisi';
const CONTACT_EMAIL = 'ng18-e2e-contact@example.invalid';
const CONTACT_PHONE = '+90 000 000 00 18';
const SUMMARY = 'NG18E2E ilk tanisma toplantisi yapildi';
const PROFILE_URL = `/tr/${WORKSPACE.slug}/pipeline/${OPP}/consortium/candidates/${SEAT}/${PIC}`;
const CONSORTIUM_URL = `/tr/${WORKSPACE.slug}/pipeline/${OPP}/consortium`;
const MATCH_BREAKDOWN = { topicExperience: 30, geographicBalance: 25, collabHistory: 20, rivalRisk: 0 };

const COORDINATOR = { id: 'ng18-e2e-coord', email: 'ng18-coord@e2e.fabrika.test', tenantId: TENANT, role: 'PIPELINE_MANAGER' } as const;
const OTHER_MANAGER = { id: 'ng18-e2e-manager2', email: 'ng18-manager2@e2e.fabrika.test', tenantId: TENANT, role: 'PIPELINE_MANAGER' } as const;
const MEMBER = { id: 'ng18-e2e-member', email: 'ng18-member@e2e.fabrika.test', tenantId: TENANT, role: 'MEMBER' } as const;
const USERS = [COORDINATOR, OTHER_MANAGER, MEMBER];

async function seed() {
  await rollback();
  for (const u of USERS) {
    await seedIdentity({ userId: u.id, email: u.email, role: u.role, tenantId: TENANT }, WORKSPACE);
  }
  await prisma.moduleState.upsert({
    where: { tenantId_moduleId: { tenantId: TENANT, moduleId: 'M8' } },
    create: { tenantId: TENANT, moduleId: 'M8', status: 'ON' },
    update: { status: 'ON' },
  });
  const ws = await prisma.workspace.findFirstOrThrow({ where: { tenantId: TENANT, slug: WORKSPACE.slug }, select: { id: true } });
  await prisma.opportunity.createMany({
    data: [
      { id: OPP, tenantId: TENANT, workspaceId: ws.id, title: 'NG18E2E Aday profili firsati', stage: 'G0', status: 'ACTIVE', ownerId: COORDINATOR.id },
      { id: OTHER_OPP, tenantId: TENANT, workspaceId: ws.id, title: OTHER_TITLE, stage: 'G0', status: 'ACTIVE' },
    ],
  });
  await prisma.cordisOrganization.create({
    data: { organisationId: PIC, name: ORG_NAME, shortName: 'NG18E2E-RI', country: 'ES', activityType: 'REC', sme: false },
  });
  // Invited here, not yet accepted; invited in another consortium of the same tenant too (duplicate).
  await prisma.consortiumSeat.createMany({
    data: [
      { id: SEAT, tenantId: TENANT, opportunityId: OPP, roleKey: 'research', status: 'INVITED', organizationId: PIC },
      { id: OTHER_SEAT, tenantId: TENANT, opportunityId: OTHER_OPP, roleKey: 'research', status: 'INVITED', organizationId: PIC },
      { id: PARTNER_SEAT, tenantId: TENANT, opportunityId: OPP, roleKey: 'dissemination', status: 'INVITED', organizationId: null },
    ],
  });
  await prisma.partnerOrg.create({ data: { id: PARTNER_ORG, tenantId: TENANT, name: PARTNER_NAME, country: 'TR' } });
  await prisma.seatCandidate.create({
    data: { tenantId: TENANT, seatId: PARTNER_SEAT, organizationId: null, partnerOrgId: PARTNER_ORG, score: 61, rank: 1, breakdown: MATCH_BREAKDOWN },
  });
  await prisma.seatCandidate.create({
    data: { tenantId: TENANT, seatId: SEAT, organizationId: PIC, score: 88, rank: 1, breakdown: MATCH_BREAKDOWN },
  });
  // The person behind the candidate organisation (M18 record, linked by its CORDIS PIC).
  await prisma.leadOrganization.create({ data: { id: LEAD_ORG, tenantId: TENANT, name: ORG_NAME, cordisPic: PIC } });
  await prisma.leadContact.create({
    data: { id: LEAD_CONTACT, tenantId: TENANT, organizationId: LEAD_ORG, fullName: CONTACT_NAME, email: CONTACT_EMAIL, phone: CONTACT_PHONE },
  });
  // NG-56: a row that names a person needs an APPLY decision first; written by its one writer.
  await prisma.decisionLog.create({ data: { tenantId: TENANT, opportunityId: OPP, kind: 'APPLY', reason: 'NG18E2E apply' } });
  const written = await recordContactLog(
    { tenantId: TENANT, userId: COORDINATOR.id, role: COORDINATOR.role },
    { opportunityId: OPP, channel: 'MEETING', leadContactId: LEAD_CONTACT, summary: SUMMARY, contactedAt: new Date('2026-12-01T10:00:00Z') },
  );
  if (!('contactLog' in written)) throw new Error(`seed: contact log refused (${written.refused})`);
}

async function rollback() {
  await prisma.contactLog.deleteMany({ where: { opportunityId: { in: presentIds([OPP, OTHER_OPP]) } } });
  await prisma.decisionLog.deleteMany({ where: { opportunityId: { in: presentIds([OPP, OTHER_OPP]) } } });
  await prisma.seatCandidate.deleteMany({ where: { seatId: { in: presentIds([SEAT, OTHER_SEAT, PARTNER_SEAT]) } } });
  await prisma.partnerOrg.deleteMany({ where: { id: { in: presentIds([PARTNER_ORG]) } } });
  await prisma.outreachStep.deleteMany({ where: { seatId: { in: presentIds([SEAT, OTHER_SEAT]) } } });
  await prisma.consortiumSeat.deleteMany({ where: { opportunityId: { in: presentIds([OPP, OTHER_OPP]) } } });
  await prisma.opportunity.deleteMany({ where: { id: { in: presentIds([OPP, OTHER_OPP]) } } });
  await prisma.leadContact.deleteMany({ where: { id: { in: presentIds([LEAD_CONTACT]) } } });
  await prisma.leadOrganization.deleteMany({ where: { id: { in: presentIds([LEAD_ORG]) } } });
  await prisma.cordisOrganization.deleteMany({ where: { organisationId: { in: presentIds([PIC]) } } });
}

async function open(page: Page, user: (typeof USERS)[number], url = PROFILE_URL) {
  requireId(SEAT, 'SEAT');
  await page.addInitScript(() => {
    window.localStorage.setItem('fabrika_cookie_consent', JSON.stringify({ necessary: true, analytics: true, marketing: true }));
  });
  await signInAs(page, user);
  await page.goto(url);
  await page.waitForURL(`**${url}`, { timeout: 30_000 });
}

/** Nothing of the other consortium, in the visible text or anywhere in the HTML. */
async function expectNoOtherConsortium(page: Page) {
  const html = await page.content();
  expect(html).not.toContain(OTHER_TITLE);
  expect(html).not.toContain(OTHER_OPP);
  expect(html).not.toContain(OTHER_SEAT);
}

test.describe('NG-18 candidate profile and contact history', () => {
  test.beforeAll(async () => {
    await seed();
  });

  test.afterAll(async () => {
    await rollback();
    await cleanupIdentity(USERS.map((u) => u.id));
    await prisma.$disconnect();
  });

  test('the inviting coordinator sees the contact details, the history and a nameless duplicate warning', async ({ page }) => {
    await open(page, COORDINATOR);
    const profile = page.getByTestId('candidate-profile');
    await expect(profile).toBeVisible();
    await expect(page.getByTestId('candidate-profile-name')).toContainText(ORG_NAME);

    const contact = page.getByTestId('candidate-contact-visible');
    await expect(contact).toBeVisible();
    await expect(contact).toContainText(CONTACT_NAME);
    await expect(contact.getByRole('link', { name: CONTACT_EMAIL })).toHaveAttribute('href', `mailto:${CONTACT_EMAIL}`);
    await expect(page.getByTestId('candidate-contact-hidden')).toHaveCount(0);

    const items = page.getByTestId('candidate-history-item');
    await expect(items).toHaveCount(1);
    await expect(items.first()).toContainText(SUMMARY);
    await expect(items.first()).toContainText(CONTACT_NAME);

    await expect(page.getByTestId('candidate-duplicate-warning')).toBeVisible();
    await expectNoOtherConsortium(page);
    await page.screenshot({ path: `${SHOTS}/01-coordinator-view.png`, fullPage: true });
  });

  test('a member sees a notice instead of the contact details, and the details are not in the page', async ({ page }) => {
    await open(page, MEMBER);
    await expect(page.getByTestId('candidate-profile')).toBeVisible();
    await expect(page.getByTestId('candidate-contact-hidden')).toBeVisible();
    await expect(page.getByTestId('candidate-contact-visible')).toHaveCount(0);

    // The history is shown, without the person it names and without the note (K-590908 = A):
    // before acceptance a note may carry a name or a phone number, so only the coordinator reads it.
    const items = page.getByTestId('candidate-history-item');
    await expect(items).toHaveCount(1);
    await expect(items.first().getByTestId('candidate-history-summary-hidden')).toBeVisible();

    const html = await page.content();
    expect(html).not.toContain(SUMMARY);
    for (const secret of [CONTACT_NAME, CONTACT_EMAIL, CONTACT_PHONE, LEAD_CONTACT]) expect(html).not.toContain(secret);

    const warning = page.getByTestId('candidate-duplicate-warning');
    await expect(warning).toBeVisible();
    await expectNoOtherConsortium(page);
    await warning.scrollIntoViewIfNeeded();
    await page.screenshot({ path: `${SHOTS}/02-member-view-duplicate-warning.png`, fullPage: true });
  });

  test('another pipeline manager who is not the inviting coordinator does not see them either', async ({ page }) => {
    await open(page, OTHER_MANAGER);
    await expect(page.getByTestId('candidate-contact-hidden')).toBeVisible();
    const html = await page.content();
    for (const secret of [CONTACT_NAME, CONTACT_EMAIL, CONTACT_PHONE]) expect(html).not.toContain(secret);
  });

  test('on a phone the profile fits the screen, with the warning and the notice in reach', async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    await open(page, MEMBER);
    await expect(page.getByTestId('candidate-duplicate-warning')).toBeVisible();
    await expect(page.getByTestId('candidate-contact-hidden')).toBeVisible();
    const overflow = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
    expect(overflow).toBeLessThanOrEqual(0);
    await page.screenshot({ path: `${SHOTS}/03-member-view-mobile.png`, fullPage: true });
  });

  test('the consortium screen links the seated candidate to its profile', async ({ page }) => {
    await open(page, COORDINATOR, CONSORTIUM_URL);
    const link = page.getByTestId('m8-builder-seat-research').getByTestId('m8-builder-seat-profile');
    await expect(link).toBeVisible();
    await link.click();
    await page.waitForURL(`**${PROFILE_URL}`, { timeout: 30_000 });
    await expect(page.getByTestId('candidate-profile-name')).toContainText(ORG_NAME);
  });

  test('a partner candidate shows its name and profile link, and no invite button', async ({ page }) => {
    await open(page, COORDINATOR, CONSORTIUM_URL);
    const seat = page.getByTestId('m8-builder-seat-dissemination');
    await expect(seat.getByText(PARTNER_NAME)).toBeVisible();
    const link = seat.getByTestId('m8-builder-candidate-profile');
    await expect(link).toHaveAttribute('href', new RegExp(`/candidates/${PARTNER_SEAT}/`));
    await expect(seat.getByRole('button', { name: 'Davet Et' })).toHaveCount(0);
    await link.click();
    await page.waitForURL(`**/candidates/${PARTNER_SEAT}/**`, { timeout: 30_000 });
    await expect(page.getByTestId('candidate-profile-name')).toContainText(PARTNER_NAME);
  });

  test('once the candidate accepts, a member sees the contact details', async ({ page }) => {
    await prisma.consortiumSeat.update({ where: { id: SEAT }, data: { status: 'CONFIRMED' } });
    await open(page, MEMBER);
    const contact = page.getByTestId('candidate-contact-visible');
    await expect(contact).toBeVisible();
    await expect(contact).toContainText(CONTACT_NAME);
    await expect(page.getByTestId('candidate-contact-hidden')).toHaveCount(0);
    // After acceptance everyone who may see the profile reads the note too.
    await expect(page.getByTestId('candidate-history-item').first()).toContainText(SUMMARY);
    await expect(page.getByTestId('candidate-history-summary-hidden')).toHaveCount(0);
  });
});
