import { test, expect, type Page } from '@playwright/test';

import trMessages from '../../messages/tr.json';
import { prisma } from '../../src/lib/db';
import { AGENCY_REPORT_EVENT, buildAgencyReport } from '../../src/lib/agency/report';
import { cleanupIdentity, seedIdentity, signInAs } from './fixtures/session';

/**
 * NG-440 — the agency panel (`/ajans`), its region report download
 * (`/api/agency/reports/[id]`) and the invite-code list are behind `agency_read`
 * (MEMBER and up). Before the fix a GUEST_PARTNER of the agency tenant got the
 * panel (200), the report (200) and the code list. Each role signs in with a real
 * session; a refused role gets the 403 screen / 403 JSON and none of the agency's
 * seeded text.
 */

const FORBIDDEN_TITLE = trMessages.Forbidden.title;

const AGENCY = 'ng440-agency-role-gate-e2e';
const PERIOD = '2026-11';
const REPORT_ID = 'ng440-agency-report-e2e';
const SEATS = {
  GUEST_PARTNER: { id: 'ng440-guest', email: 'ng440-guest@ng440.e2e.test' },
  MEMBER: { id: 'ng440-member', email: 'ng440-member@ng440.e2e.test' },
} as const;

test.describe.serial('NG-440 agency panel and report behind agency_read', () => {
  test.beforeAll(async () => {
    await prisma.tenant.upsert({
      where: { id: AGENCY },
      create: { id: AGENCY, name: 'NG440 agency (e2e)', slug: AGENCY, country: 'TR', orgType: 'SME', kind: 'AGENCY' },
      update: { kind: 'AGENCY', deletedAt: null, name: 'NG440 agency (e2e)' },
    });
    await seedIdentity({ userId: SEATS.GUEST_PARTNER.id, email: SEATS.GUEST_PARTNER.email, role: 'GUEST_PARTNER', tenantId: AGENCY });
    await seedIdentity({ userId: SEATS.MEMBER.id, email: SEATS.MEMBER.email, role: 'MEMBER', tenantId: AGENCY });
    // One stored region report: the same snapshot shape the monthly job writes.
    const snapshot = buildAgencyReport(new Map(), PERIOD, new Date('2026-12-01T06:00:00Z'));
    await prisma.auditEvent.upsert({
      where: { id: REPORT_ID },
      create: { id: REPORT_ID, tenantId: AGENCY, type: AGENCY_REPORT_EVENT, target: PERIOD, data: snapshot },
      update: { data: snapshot, target: PERIOD },
    });
  });

  test.afterAll(async () => {
    await prisma.auditEvent.deleteMany({ where: { id: REPORT_ID } });
    await cleanupIdentity([SEATS.GUEST_PARTNER.id, SEATS.MEMBER.id]);
  });

  async function as(page: Page, role: keyof typeof SEATS) {
    const seat = SEATS[role];
    await signInAs(page, { id: seat.id, email: seat.email, tenantId: AGENCY, role });
  }

  test('GUEST_PARTNER: the panel answers 403 and the report download answers 403', async ({ page }) => {
    await as(page, 'GUEST_PARTNER');
    const panel = await page.goto('/tr/ajans');
    const panelStatus = panel?.status();
    console.log(`[NG-440] GUEST_PARTNER GET /tr/ajans -> ${panelStatus}`);
    await page.screenshot({ path: 'test-results/ng440-guest-ajans.png', fullPage: true });

    const report = await page.request.get(`/api/agency/reports/${REPORT_ID}?format=csv`);
    const body = await report.text();
    console.log(`[NG-440] GUEST_PARTNER GET /api/agency/reports/${REPORT_ID}?format=csv -> ${report.status()} ${body.slice(0, 120).replace(/\n/g, ' ')}`);

    // Every probe is logged before any assertion, so one red line never hides the others.
    expect(panelStatus).toBe(403);
    await expect(page.getByRole('heading', { name: FORBIDDEN_TITLE })).toBeVisible();
    expect(report.status()).toBe(403);
    expect(body).toContain('FORBIDDEN_ROLE');
    expect(body).not.toContain(PERIOD);
  });

  test('MEMBER: the panel and the report download stay open', async ({ page }) => {
    await as(page, 'MEMBER');
    const panel = await page.goto('/tr/ajans');
    console.log(`[NG-440] MEMBER GET /tr/ajans -> ${panel?.status()}`);
    expect(panel?.status()).toBe(200);
    await expect(page.getByRole('heading', { name: trMessages.agency.title })).toBeVisible();

    const report = await page.request.get(`/api/agency/reports/${REPORT_ID}?format=csv`);
    console.log(`[NG-440] MEMBER GET /api/agency/reports/${REPORT_ID} -> ${report.status()}`);
    expect(report.status()).toBe(200);
  });
});
