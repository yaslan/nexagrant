import { mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';

import { test, type BrowserContext, type Page } from '@playwright/test';
import { encode } from 'next-auth/jwt';
import type { Role } from '@prisma/client';

import { prisma } from '../../src/lib/db';
import { requireId } from '../helpers/teardown-guard';
import { PLAN_E2E, seed, rollback } from '../../scripts/seed-plan-e2e';
import { expectHydrated } from './fixtures/hydration';
import { e2eAuthSecret } from './fixtures/auth-secret';

/**
 * NG-675 review 4 (bulgu 2 and bulgu 5), measured by a headless browser on a real database.
 *
 *   A. Lock (bulgu 5): "Lock Section" by a real click; does "Release Lock" show, and how long does it take?
 *   B. Closed while open (bulgu 5): M11 is switched off with the page open; "Release Lock" is clicked. The
 *      refusal is shown, and the stored lock is read after the 60 s lock TTL.
 *   C. Heartbeat (bulgu 2): with M11 off and the page open, the server-action POSTs are counted over 50 s.
 *      Expected after the fix: no POST after the first refusal.
 *
 * Results go to NG675_E2E_OUT (a JSON file). The spec asserts nothing about the measurements: the
 * numbers are the evidence, and the run is repeated on the branch and on origin/dev.
 */

const ULTRA = PLAN_E2E.ultra;
const COOKIE_NAME = 'authjs.session-token';
const SECRET = e2eAuthSecret();
const OUT = process.env.NG675_E2E_OUT ?? path.join(process.cwd(), 'ng675-m11-presence.json');
const APPROVER_ROLE: Role = 'TENANT_ADMIN';
const REFUSAL = /not available in your workspace right now/;
const LOCK_TTL_MS = 60_000;
const WATCH_MS = 50_000;

type Result = Record<string, unknown>;
const result: Result = {};

async function setM11(status: 'ON' | 'OFF'): Promise<void> {
  await prisma.moduleState.upsert({
    where: { tenantId_moduleId: { tenantId: ULTRA.tenantId, moduleId: 'M11' } },
    update: { status },
    create: { tenantId: ULTRA.tenantId, moduleId: 'M11', status, changedBy: 'ng675 e2e' },
  });
}

async function mintSession(): Promise<string> {
  return encode({
    token: { sub: ULTRA.userId, id: ULTRA.userId, name: 'NG675 Editor', email: 'ng675-editor@fabrika.test', tenantId: ULTRA.tenantId, role: APPROVER_ROLE },
    secret: SECRET,
    salt: COOKIE_NAME,
    maxAge: 60 * 60,
  });
}

async function setSession(context: BrowserContext, cookie: string, baseURL: string): Promise<void> {
  await context.clearCookies({ name: COOKIE_NAME });
  await context.addCookies([{ name: COOKIE_NAME, value: cookie, url: baseURL }]);
}

async function primeConsent(page: Page): Promise<void> {
  await page.addInitScript(() => {
    window.localStorage.setItem(
      'fabrika_cookie_consent',
      JSON.stringify({ necessary: true, analytics: true, marketing: true, time: new Date(Date.now() - 60_000).toISOString(), version: 'draft-2026-11-18' }),
    );
  });
}

test.describe('NG-675 review 4: M11 editor, lock release and heartbeat with the module closed', () => {
  test.describe.configure({ mode: 'serial' });
  let partId = '';
  let createdPart = false;

  test.beforeAll(async () => {
    mkdirSync(path.dirname(OUT), { recursive: true });
    await seed();
    await setM11('ON');
    await prisma.membership.update({
      where: { tenantId_userId: { tenantId: ULTRA.tenantId, userId: ULTRA.userId } },
      data: { role: APPROVER_ROLE },
    });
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
  });

  test.afterAll(async () => {
    await setM11('ON');
    if (createdPart && partId) {
      await prisma.applicationPart.deleteMany({
        where: { id: requireId(partId, 'partId'), tenantId: requireId(ULTRA.tenantId, 'tenantId') },
      });
    }
    await writeFileSync(OUT, JSON.stringify(result, null, 2));
    await rollback();
    await prisma.$disconnect();
  });

  test('lock, closed-while-open release, and the heartbeat count', async ({ page, context, baseURL }) => {
    test.setTimeout(240_000);
    await primeConsent(page);
    await setSession(context, await mintSession(), baseURL!);
    const posts: number[] = [];
    let counting = false;
    page.on('request', (req) => {
      if (counting && req.method() === 'POST' && req.headers()['next-action']) posts.push(Date.now());
    });

    await page.goto(`/en/${ULTRA.workspaceSlug}/opportunities/${ULTRA.opportunityId}/application`);
    await expectHydrated(page.getByRole('button', { name: 'Lock Section' }).first());

    // Identity the editor sees (drives lockedBy): what the browser gets from /api/auth/session.
    result.identitySeenByBrowser = await page.evaluate(async () => {
      const res = await fetch('/api/auth/session');
      const body = (await res.json()) as { user?: { id?: string; email?: string } };
      return { status: res.status, id: body.user?.id ?? null, email: body.user?.email ? 'set' : null };
    });

    // A. Lock by a real click; the release button should follow.
    await page.getByRole('button', { name: 'Lock Section' }).first().click();
    const t0 = Date.now();
    const releaseVisible = await page
      .getByRole('button', { name: 'Release Lock' })
      .first()
      .waitFor({ state: 'visible', timeout: 5000 })
      .then(() => true)
      .catch(() => false);
    result.A_releaseVisibleAfterLock = releaseVisible;
    result.A_msToReleaseButton = releaseVisible ? Date.now() - t0 : null;
    const dbLockedAfterLock = await prisma.applicationPart.findUnique({ where: { id: partId }, select: { content: true } });
    result.A_dbLockedByAfterLock = JSON.stringify(
      ((dbLockedAfterLock?.content as { sections?: { key: string; lockedBy?: string }[] } | null)?.sections ?? []).map((s) => [s.key, s.lockedBy ?? null]),
    );

    // B. Module closed while the page is open; release is clicked.
    await setM11('OFF');
    counting = true;
    const closedAt = Date.now();
    const release = page.getByRole('button', { name: 'Release Lock' }).first();
    const canRelease = await release.isVisible().catch(() => false);
    result.B_releaseButtonVisibleWhileClosed = canRelease;
    if (canRelease) {
      await release.click();
      const refusal = await page.getByText(REFUSAL).first().waitFor({ state: 'visible', timeout: 5000 }).then(() => true).catch(() => false);
      result.B_refusalShownOnRelease = refusal;
    }

    // C. Heartbeat: count the server-action POSTs over 50 s with the module closed.
    await page.waitForTimeout(WATCH_MS);
    result.C_postsWhileClosed = posts.length;
    result.C_postsSecondsAfterClosing = posts.map((ts) => Math.round((ts - closedAt) / 1000));
    result.C_refusalShownByHeartbeat = await page.getByText(REFUSAL).count();

    // B (continued): the lock row after the 60 s TTL, module still closed.
    const sinceClose = Date.now() - closedAt;
    if (sinceClose < LOCK_TTL_MS) await page.waitForTimeout(LOCK_TTL_MS - sinceClose + 1000);
    const dbAfter = await prisma.applicationPart.findUnique({ where: { id: partId }, select: { content: true } });
    result.B_dbLockedByAfterTtl = JSON.stringify(
      ((dbAfter?.content as { sections?: { key: string; lockedBy?: string | null; lockedAt?: string | null }[] } | null)?.sections ?? []).map((s) => [s.key, s.lockedBy ?? null, s.lockedAt ?? null]),
    );
    await page.screenshot({ path: path.join(path.dirname(OUT), 'm11-closed-editor.png'), fullPage: false });
  });
});
