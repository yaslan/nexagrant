import { mkdirSync } from 'node:fs';

import { test, expect, type BrowserContext, type Page } from '@playwright/test';
import { encode } from 'next-auth/jwt';
import type { Role } from '@prisma/client';

import { prisma } from '../../src/lib/db';
import { PLAN_E2E, seed, rollback } from '../../scripts/seed-plan-e2e';
import { expectHydrated } from './fixtures/hydration';
import { e2eAuthSecret } from './fixtures/auth-secret';

/**
 * NG-675 step 2 (screen): the M10 document screen, with M10 open and with M10 closed after the page
 * had loaded, by real clicks, in TR and EN, at 390 and 1440 wide.
 *
 *   a. M10 open: a direct signature (AWARD_PACK) and the dual approval of an NDA (submit, finance,
 *      legal) go through on the screen AND in the database row.
 *   b. M10 closed after load: the sign click and the submit-for-approval click are both refused.
 *      The screen says the module is closed (the `moduleUnavailable` copy), not a raw error; the
 *      document row does not change.
 *
 * Screenshots go to NG675_SHOTS_DIR (default: the card's artifacts folder). Fixture rows only; the
 * rollback runs after the file.
 */

const SHOTS = process.env.NG675_SHOTS_DIR ?? '/mnt/d/agentdesk/docs/artifacts/NG-675';
mkdirSync(SHOTS, { recursive: true });

const ULTRA = PLAN_E2E.ultra;
const COOKIE_NAME = 'authjs.session-token';
const SECRET = e2eAuthSecret();

const RUN = Date.now().toString(36);
const ACTOR_A = `NG675 Submitter ${RUN}`;
const ACTOR_B = `NG675 Finance ${RUN}`;

/** The finance approver: a second TENANT_ADMIN of the same tenant, created here. */
const USER_B = { id: 'ng675-m10-user-b', email: 'ng675-m10-b@fabrika.test', role: 'TENANT_ADMIN' as Role };

/** `approve_dual_approval` and `request_dual_approval` are TENANT_OWNER/TENANT_ADMIN rights. */
const APPROVER_ROLE: Role = 'TENANT_ADMIN';

/** Copy the closed-module refusal ends with, per locale (messages/{tr,en}.json, Common.moduleUnavailable). */
const CLOSED_TEXT = {
  tr: /çalışma alanınızda şu an kullanılamıyor/,
  en: /not available in your workspace right now/,
} as const;

const TARGETS = [390, 1440] as const;
const LOCALES = ['tr', 'en'] as const;

async function mintSession(userId: string, name: string, email: string): Promise<string> {
  return encode({
    token: { sub: userId, id: userId, name, email, tenantId: ULTRA.tenantId, role: APPROVER_ROLE },
    secret: SECRET,
    salt: COOKIE_NAME,
    maxAge: 60 * 60,
  });
}

async function setSession(context: BrowserContext, cookie: string, baseURL: string): Promise<void> {
  await context.clearCookies({ name: COOKIE_NAME });
  await context.addCookies([{ name: COOKIE_NAME, value: cookie, url: baseURL }]);
}

/** The consent dialog is a modal overlay; without this it swallows every click. */
async function primeConsent(page: Page): Promise<void> {
  await page.addInitScript(() => {
    window.localStorage.setItem(
      'fabrika_cookie_consent',
      JSON.stringify({ necessary: true, analytics: true, marketing: true, time: new Date(Date.now() - 60_000).toISOString(), version: 'draft-2026-11-18' }),
    );
  });
}

async function newDoc(kind: string): Promise<{ id: string }> {
  return prisma.followupDoc.create({
    data: {
      tenantId: ULTRA.tenantId,
      opportunityId: ULTRA.opportunityId,
      kind,
      version: 1,
      contentUrl: `https://storage.fabrika.app/ng675/${kind.toLowerCase()}-${RUN}.pdf`,
    },
    select: { id: true },
  });
}

async function storedDoc(docId: string) {
  return prisma.followupDoc.findUniqueOrThrow({
    where: { id: docId },
    select: {
      version: true,
      signedAt: true,
      approvalSubmittedAt: true,
      approvalSubmittedByName: true,
      approvalSteps: { select: { department: true, actorName: true }, orderBy: { decidedAt: 'asc' } },
    },
  });
}

async function setM10(status: 'ON' | 'OFF'): Promise<void> {
  await prisma.moduleState.update({
    where: { tenantId_moduleId: { tenantId: ULTRA.tenantId, moduleId: 'M10' } },
    data: { status },
  });
}

function documentsUrl(locale: (typeof LOCALES)[number]): string {
  return `/${locale}/${ULTRA.workspaceSlug}/opportunities/${ULTRA.opportunityId}/documents`;
}

test.describe('NG-675 M10 module gate on the document screen', () => {
  test.describe.configure({ mode: 'serial' });

  test.beforeAll(async () => {
    await seed();
    await setM10('ON');
    await prisma.user.update({ where: { id: ULTRA.userId }, data: { name: ACTOR_A } });
    await prisma.membership.update({
      where: { tenantId_userId: { tenantId: ULTRA.tenantId, userId: ULTRA.userId } },
      data: { role: APPROVER_ROLE },
    });
    await prisma.user.upsert({
      where: { id: USER_B.id },
      update: { email: USER_B.email, name: ACTOR_B },
      create: { id: USER_B.id, email: USER_B.email, name: ACTOR_B, locale: 'tr' },
    });
    await prisma.membership.upsert({
      where: { tenantId_userId: { tenantId: ULTRA.tenantId, userId: USER_B.id } },
      update: { role: USER_B.role, workspaceIds: [ULTRA.workspaceId] },
      create: { userId: USER_B.id, tenantId: ULTRA.tenantId, role: USER_B.role, workspaceIds: [ULTRA.workspaceId] },
    });
  });

  test.afterAll(async () => {
    await setM10('ON');
    await prisma.membership.deleteMany({ where: { userId: USER_B.id } });
    await prisma.user.deleteMany({ where: { id: USER_B.id } });
    await rollback();
    await prisma.$disconnect();
  });

  for (const locale of LOCALES) {
    for (const width of TARGETS) {
      const tag = `${locale} ${width}`;

      test(`[${tag}] M10 open: sign and dual approval go through on screen and in the row`, async ({ page, context, baseURL }) => {
        const award = await newDoc('AWARD_PACK');
        const nda = await newDoc('NDA');
        await page.setViewportSize({ width, height: 900 });
        await primeConsent(page);
        await setSession(context, await mintSession(ULTRA.userId, ACTOR_A, ULTRA.email), baseURL!);
        await page.goto(documentsUrl(locale));
        await expectHydrated(page.getByTestId(`submit-approval-${nda.id}`));

        // a. direct signature (AWARD_PACK is a direct-sign kind)
        await page.getByTestId(`sign-${award.id}`).click();
        await expect(page.getByTestId(`sign-${award.id}`)).toHaveCount(0);
        expect((await storedDoc(award.id)).signedAt).not.toBeNull();

        // a. dual approval of an NDA: A submits, B signs finance, A signs legal
        await page.getByTestId(`submit-approval-${nda.id}`).click();
        const banner = page.getByTestId('dual-approval-banner');
        await expect(banner).toHaveAttribute('data-approval-stage', 'PENDING_FINANCE_APPROVAL');

        await setSession(context, await mintSession(USER_B.id, ACTOR_B, USER_B.email), baseURL!);
        await page.getByTestId('approve-finance').click();
        await expect(banner).toHaveAttribute('data-approval-stage', 'PENDING_LEGAL_APPROVAL');

        await setSession(context, await mintSession(ULTRA.userId, ACTOR_A, ULTRA.email), baseURL!);
        await page.reload();
        await page.getByTestId('approve-legal').click();
        await expect(banner).toHaveAttribute('data-approval-stage', 'APPROVED_AND_SIGNED');
        await expect(page.getByTestId('approval-complete')).toBeVisible();
        await page.screenshot({ path: `${SHOTS}/m10-open-${locale}-${width}.png`, fullPage: true });

        // the rows, not the screen
        const done = await storedDoc(nda.id);
        expect(done.approvalSubmittedByName).toBe(ACTOR_A);
        expect(done.approvalSteps.map((s) => [s.department, s.actorName])).toEqual([
          ['FINANCE', ACTOR_B],
          ['LEGAL', ACTOR_A],
        ]);
        expect(done.signedAt).not.toBeNull();
      });

      test(`[${tag}] M10 closed after load: sign and submit are refused, the screen says so, no row changes`, async ({ page, context, baseURL }) => {
        const award = await newDoc('AWARD_PACK');
        const nda = await newDoc('NDA');
        await page.setViewportSize({ width, height: 900 });
        await primeConsent(page);
        await setSession(context, await mintSession(ULTRA.userId, ACTOR_A, ULTRA.email), baseURL!);
        await page.goto(documentsUrl(locale));
        await expectHydrated(page.getByTestId(`submit-approval-${nda.id}`));

        const awardBefore = await storedDoc(award.id);
        const ndaBefore = await storedDoc(nda.id);

        // Closed AFTER the page loaded: the buttons are still on screen.
        await setM10('OFF');
        try {
          await page.getByTestId(`sign-${award.id}`).click();
          const signError = page.getByTestId(`sign-error-${award.id}`);
          await expect(signError).toBeVisible();
          await expect(signError).toContainText(CLOSED_TEXT[locale]);
          await page.screenshot({ path: `${SHOTS}/m10-closed-sign-${locale}-${width}.png`, fullPage: true });

          await page.getByTestId(`submit-approval-${nda.id}`).click();
          const approvalError = page.getByTestId('approval-error');
          await expect(approvalError).toBeVisible();
          await expect(approvalError).toContainText(CLOSED_TEXT[locale]);
          await page.screenshot({ path: `${SHOTS}/m10-closed-submit-${locale}-${width}.png`, fullPage: true });

          // No raw error, no digest, no crash page.
          await expect(page.locator('body')).not.toContainText('MODULE_ACCESS_DENIED');
          await expect(page.locator('body')).not.toContainText('Application error');
        } finally {
          await setM10('ON');
        }

        // The rows did not move.
        const awardAfter = await storedDoc(award.id);
        const ndaAfter = await storedDoc(nda.id);
        expect(awardAfter.signedAt).toBeNull();
        expect(awardAfter).toEqual(awardBefore);
        expect(ndaAfter.approvalSubmittedAt).toBeNull();
        expect(ndaAfter.approvalSteps).toEqual([]);
        expect(ndaAfter).toEqual(ndaBefore);
      });
    }
  }
});
