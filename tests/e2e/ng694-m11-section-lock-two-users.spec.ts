import { expect, test, type BrowserContext, type Page } from '@playwright/test';
import { encode } from 'next-auth/jwt';
import type { Role } from '@prisma/client';

import { prisma } from '../../src/lib/db';
import { freshDefaultPartBSections } from '../../src/modules/m11/types';
import { requireId } from '../helpers/teardown-guard';
import { PLAN_E2E, seed, rollback } from '../../scripts/seed-plan-e2e';
import { expectHydrated } from './fixtures/hydration';
import { e2eAuthSecret } from './fixtures/auth-secret';

/**
 * NG-694 (B3): two editors, two browser contexts, one section, a real database.
 *
 *   A. A clicks "Lock Section": the stored lock belongs to A.
 *   B. B sees A's lock ("… Is Editing") and cannot save: the refusal names A, B's text stays in the
 *      editor, and the row is unchanged (content, lock owner).
 *   C. A saves on its own lock, then releases it: the row shows A's text and no lock.
 *   D. B takes the lock and saves: the row shows B's text, B as the lock owner and last editor.
 *
 * Each step reads the database row. Two users are needed because the lock owner is the session
 * user; the browser cannot name anyone else.
 */

const ULTRA = PLAN_E2E.ultra;
const COOKIE_NAME = 'authjs.session-token';
const SECRET = e2eAuthSecret();
const APPROVER_ROLE: Role = 'TENANT_ADMIN';
const SECTION_KEY = freshDefaultPartBSections()[0]!.key;

const A = { id: 'ng694-e2e-editor-a', name: 'NG694 Editor A', email: 'ng694-editor-a@fabrika.test' };
const B = { id: 'ng694-e2e-editor-b', name: 'NG694 Editor B', email: 'ng694-editor-b@fabrika.test' };
const TEXT_A1 = 'A ilk metin';
const TEXT_B = 'B denemesi';
const TEXT_B2 = 'B son metin';


type Section = { key: string; content?: string; lockedBy?: string | null; lastModifiedBy?: string | null };

async function sectionRow(partId: string, label: string): Promise<Section | undefined> {
  const row = await prisma.applicationPart.findUnique({ where: { id: partId }, select: { content: true } });
  const sections = (row?.content as { sections?: Section[] } | null)?.sections ?? [];
  const s = sections.find((x) => x.key === SECTION_KEY);
  console.log(
    'NG694E2E_ROW ' +
      JSON.stringify({ label, lockedBy: s?.lockedBy ?? null, lastModifiedBy: s?.lastModifiedBy ?? null, content: s?.content ?? null })
  );
  return s;
}

async function mintSession(user: { id: string; name: string; email: string }): Promise<string> {
  return encode({
    token: { sub: user.id, id: user.id, name: user.name, email: user.email, tenantId: ULTRA.tenantId, role: APPROVER_ROLE },
    secret: SECRET,
    salt: COOKIE_NAME,
    maxAge: 60 * 60,
  });
}

async function openEditor(context: BrowserContext, user: { id: string; name: string; email: string }, baseURL: string): Promise<Page> {
  await context.clearCookies({ name: COOKIE_NAME });
  await context.addCookies([{ name: COOKIE_NAME, value: await mintSession(user), url: baseURL }]);
  const page = await context.newPage();
  await page.addInitScript(() => {
    window.localStorage.setItem(
      'fabrika_cookie_consent',
      JSON.stringify({ necessary: true, analytics: true, marketing: true, time: new Date(Date.now() - 60_000).toISOString(), version: 'draft-2026-11-18' }),
    );
  });
  await page.goto(`/en/${ULTRA.workspaceSlug}/opportunities/${ULTRA.opportunityId}/application`);
  return page;
}

test.describe('NG-694: two editors on one section, two browser contexts', () => {
  test.describe.configure({ mode: 'serial' });
  let partId = '';
  let createdPart = false;

  test.beforeAll(async () => {
    await seed();
    await prisma.moduleState.upsert({
      where: { tenantId_moduleId: { tenantId: ULTRA.tenantId, moduleId: 'M11' } },
      update: { status: 'ON' },
      create: { tenantId: ULTRA.tenantId, moduleId: 'M11', status: 'ON', changedBy: 'ng694 e2e' },
    });
    for (const u of [A, B]) {
      await prisma.user.upsert({
        where: { id: u.id },
        update: { name: u.name },
        create: { id: u.id, email: u.email, name: u.name },
      });
      await prisma.membership.upsert({
        where: { tenantId_userId: { tenantId: ULTRA.tenantId, userId: u.id } },
        update: { role: APPROVER_ROLE },
        create: { tenantId: ULTRA.tenantId, userId: u.id, role: APPROVER_ROLE },
      });
    }
    const existing = await prisma.applicationPart.findFirst({
      where: { tenantId: ULTRA.tenantId, opportunityId: ULTRA.opportunityId, part: 'PART_B' },
      select: { id: true },
    });
    if (existing) {
      partId = existing.id;
    } else {
      const created = await prisma.applicationPart.create({
        data: { tenantId: ULTRA.tenantId, opportunityId: ULTRA.opportunityId, part: 'PART_B', content: {} },
        select: { id: true },
      });
      partId = created.id;
      createdPart = true;
    }
    await prisma.applicationPart.update({
      where: { id: requireId(partId, 'partId') },
      data: { content: { sections: [], revisions: [], comments: [], presence: [] } },
    });
  });

  test.afterAll(async () => {
    if (createdPart && partId) {
      await prisma.applicationPart.deleteMany({
        where: { id: requireId(partId, 'partId'), tenantId: requireId(ULTRA.tenantId, 'tenantId') },
      });
    }
    await prisma.membership.deleteMany({ where: { tenantId: requireId(ULTRA.tenantId, 'tenantId'), userId: { in: [A.id, B.id] } } });
    await prisma.user.deleteMany({ where: { id: { in: [A.id, B.id] } } });
    await rollback();
    await prisma.$disconnect();
  });

  test('A locks, B is refused and keeps its text, A saves and releases, B takes the lock and saves', async ({ browser, baseURL }) => {
    test.setTimeout(240_000);
    const ctxA = await browser.newContext();
    const ctxB = await browser.newContext();
    try {
      const pageA = await openEditor(ctxA, A, baseURL!);
      const pageB = await openEditor(ctxB, B, baseURL!);

      // A. A takes the lock by a real click.
      const lockA = pageA.getByRole('button', { name: 'Lock Section' }).first();
      await expectHydrated(lockA);
      await expect(lockA).toBeEnabled({ timeout: 15_000 });
      await lockA.click();
      await expect(pageA.getByRole('button', { name: 'Release Lock' }).first()).toBeVisible({ timeout: 10_000 });
      const afterA = await sectionRow(partId, 'A kilitledi');
      expect(afterA?.lockedBy).toBe(A.id);

      // B. B's page was opened before A's lock; the editor reads the lock state on load, so B reloads
      // to see it. B sees A's lock, types, and tries to save: refused, text kept, row unchanged.
      await pageB.reload();
      await expect(pageB.getByText(/NG694 .*Is Editing/).first()).toBeVisible({ timeout: 30_000 });
      await pageB.locator('textarea').first().fill(TEXT_B);
      await pageB.getByRole('button', { name: 'Save', exact: true }).first().click();
      await expect(pageB.getByText(/locked by NG694 Editor A; nothing was changed/).first()).toBeVisible({ timeout: 10_000 });
      await expect(pageB.locator('textarea').first()).toHaveValue(TEXT_B);
      const refusedB = await sectionRow(partId, 'B kaydetmeyi denedi (A kilitliyken)');
      expect(refusedB).toEqual(afterA);
      expect(refusedB?.content).not.toBe(TEXT_B);

      // C. A saves on its own lock, then releases it.
      await pageA.locator('textarea').first().fill(TEXT_A1);
      await pageA.getByRole('button', { name: 'Save', exact: true }).first().click();
      await expect.poll(async () => (await sectionRow(partId, 'A kaydetti'))?.content, { timeout: 10_000 }).toBe(TEXT_A1);
      await pageA.getByRole('button', { name: 'Release Lock' }).first().click();
      await expect.poll(async () => (await sectionRow(partId, 'A bıraktı'))?.lockedBy ?? null, { timeout: 10_000 }).toBeNull();

      // Autosave of B's refused text must not be retried in a loop: B's row stays as A left it.
      expect((await sectionRow(partId, 'B otomatik kaydı sonrası'))?.content).toBe(TEXT_A1);

      // D. B reloads to see the freed section, takes the lock and saves.
      await pageB.reload();
      const lockB = pageB.getByRole('button', { name: 'Lock Section' }).first();
      await expect(lockB).toBeEnabled({ timeout: 30_000 });
      await lockB.click();
      await expect.poll(async () => (await sectionRow(partId, 'B kilitledi'))?.lockedBy ?? null, { timeout: 10_000 }).toBe(B.id);
      await pageB.locator('textarea').first().fill(TEXT_B2);
      await pageB.getByRole('button', { name: 'Save', exact: true }).first().click();
      await expect.poll(async () => (await sectionRow(partId, 'B kaydetti'))?.content, { timeout: 10_000 }).toBe(TEXT_B2);
      const finalRow = await sectionRow(partId, 'son durum');
      expect(finalRow?.lockedBy).toBe(B.id);
      expect(finalRow?.lastModifiedBy).toBe(B.name);
    } finally {
      await ctxA.close();
      await ctxB.close();
    }
  });
});
