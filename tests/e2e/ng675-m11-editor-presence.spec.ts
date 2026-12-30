import { mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';

import { expect, test, type BrowserContext, type Page } from '@playwright/test';
import { encode } from 'next-auth/jwt';
import type { Role } from '@prisma/client';

import { prisma } from '../../src/lib/db';
import { requireId } from '../helpers/teardown-guard';
import { PLAN_E2E, seed, rollback } from '../../scripts/seed-plan-e2e';
import { expectHydrated } from './fixtures/hydration';
import { e2eAuthSecret } from './fixtures/auth-secret';

/**
 * NG-675 review 5 (B-1, B-2): the M11 editor with the module closed, then reopened, on a real
 * database in a headless browser. Every step is an assertion; the JSON in NG675_E2E_OUT is only a copy
 * of the numbers the run measured.
 *
 *   A. Lock by a real click: "Release Lock" appears, and the stored lock belongs to the editor's user.
 *   B. Module closed while the page is open: "Release Lock" is refused (an alert), and the stored lock
 *      still belongs to the same user.
 *   C. Heartbeat: the first refusal shows the status notice. From then on, no new heartbeat POST is sent
 *      for 50 s. The release click's POST is not counted: it was sent before its alert appeared.
 *   D. Module reopened without a reload: the notice clears on the next successful beat, and the beat
 *      keeps running (a new POST arrives within 25 s).
 */

const ULTRA = PLAN_E2E.ultra;
const COOKIE_NAME = 'authjs.session-token';
const SECRET = e2eAuthSecret();
const OUT = process.env.NG675_E2E_OUT ?? path.join(process.cwd(), 'ng675-m11-presence.json');
const APPROVER_ROLE: Role = 'TENANT_ADMIN';
const REFUSAL = /not available in your workspace right now/;
/** Heartbeat watch after the first refusal. Fixed on purpose: a "nothing arrives" check cannot be a condition. */
const WATCH_MS = 50_000;

type Result = Record<string, unknown>;
const result: Result = {};

interface StoredLock {
  key: string;
  lockedBy: string | null;
}

async function setM11(status: 'ON' | 'OFF'): Promise<void> {
  await prisma.moduleState.upsert({
    where: { tenantId_moduleId: { tenantId: ULTRA.tenantId, moduleId: 'M11' } },
    update: { status },
    create: { tenantId: ULTRA.tenantId, moduleId: 'M11', status, changedBy: 'ng675 e2e' },
  });
}

async function storedLocks(partId: string): Promise<StoredLock[]> {
  const row = await prisma.applicationPart.findUnique({ where: { id: partId }, select: { content: true } });
  const sections = (row?.content as { sections?: { key: string; lockedBy?: string | null }[] } | null)?.sections ?? [];
  return sections.map((s) => ({ key: s.key, lockedBy: s.lockedBy ?? null }));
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

test.describe('NG-675 review 5: M11 editor, release and heartbeat with the module closed, then reopened', () => {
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
    writeFileSync(OUT, JSON.stringify(result, null, 2));
    await rollback();
    await prisma.$disconnect();
  });

  test('lock, refused release and heartbeat while closed, then reopen clears the notice', async ({ page, context, baseURL }) => {
    test.setTimeout(300_000);
    await primeConsent(page);
    await setSession(context, await mintSession(), baseURL!);

    const posts: number[] = [];
    page.on('request', (req) => {
      if (req.method() === 'POST' && req.headers()['next-action'] !== undefined) posts.push(Date.now());
    });

    // The editor takes its identity from /api/auth/session. Hold every such response (the page asks more
    // than once) until the disabled state has been asserted: the lock button must be disabled while the
    // identity is unknown, so no lock can be stored under an empty id (NG-675 lock-identity fix).
    let releaseSession = (): void => undefined;
    const sessionGate = new Promise<void>((resolve) => {
      releaseSession = resolve;
    });
    await page.route('**/api/auth/session', async (route) => {
      await sessionGate;
      await route.continue();
    });
    await page.goto(`/en/${ULTRA.workspaceSlug}/opportunities/${ULTRA.opportunityId}/application`);
    const lockButton = page.getByRole('button', { name: 'Lock Section' }).first();
    await expectHydrated(lockButton);
    await expect(lockButton, 'lock button is disabled until the identity is known').toBeDisabled();
    releaseSession();

    // A. Lock by a real click. Playwright's click waits for the button to enable once the identity arrives.
    await lockButton.click();
    const release = page.getByRole('button', { name: 'Release Lock' }).first();
    await expect(release).toBeVisible({ timeout: 10_000 });
    const locksNow = await storedLocks(partId);
    expect(locksNow.filter((s) => s.lockedBy === ''), 'no lock is stored under an empty user id').toEqual([]);
    const lockedNow = locksNow.find((s) => s.lockedBy === ULTRA.userId);
    expect(lockedNow, 'the stored lock belongs to the editor').toBeDefined();
    const lockedKey = lockedNow!.key;
    result.A_releaseVisibleAfterLock = true;
    result.A_lockedKey = lockedKey;

    // B. Module closed while the page is open: release is refused and the lock stays with the same user.
    await setM11('OFF');
    await release.click();
    const releaseRefusal = page.getByRole('alert').filter({ hasText: REFUSAL });
    await expect(releaseRefusal).toBeVisible({ timeout: 10_000 });
    const releaseAlertAt = Date.now();
    const lockAfterRelease = (await storedLocks(partId)).find((s) => s.key === lockedKey);
    expect(lockAfterRelease?.lockedBy).toBe(ULTRA.userId);
    result.B_releaseRefusedShown = true;
    result.B_lockedByAfterRelease = lockAfterRelease?.lockedBy ?? null;

    // C. Heartbeat: the first refusal shows the status notice; no further heartbeat POST for 50 s.
    const heartbeatNotice = page.getByRole('status').filter({ hasText: REFUSAL });
    await expect(heartbeatNotice).toBeVisible({ timeout: 30_000 });
    const noticeAt = Date.now();
    const watchFrom = Math.max(noticeAt, releaseAlertAt);
    await page.waitForTimeout(WATCH_MS);
    const postsAfterNotice = posts.filter((t) => t > watchFrom).map((t) => Math.round((t - noticeAt) / 1000));
    result.C_heartbeatPostsAfterNoticeSeconds = postsAfterNotice;
    expect(postsAfterNotice, 'heartbeat POSTs after the first refusal, within 50 s').toEqual([]);

    // C2. The first beat after the refusal comes after the 50 s quiet window, near the 60 s poll.
    // Measured from the notice itself: the gap must be past 50 s and within a 10 s margin of 60 s.
    await expect
      .poll(() => posts.some((t) => t > watchFrom), { timeout: 30_000, intervals: [500] })
      .toBe(true);
    const firstBeatAfterNotice = Math.min(...posts.filter((t) => t > watchFrom));
    const firstBeatGapMs = firstBeatAfterNotice - noticeAt;
    result.C2_firstBeatAfterNoticeSeconds = Math.round(firstBeatGapMs / 1000);
    expect(firstBeatGapMs, 'first heartbeat POST after the refusal, measured from the notice').toBeGreaterThan(50_000);
    expect(firstBeatGapMs, 'first heartbeat POST after the refusal, measured from the notice').toBeLessThanOrEqual(70_000);

    // D. Module reopened, same page: the notice clears on the next successful beat (60 s poll), and the beat resumes.
    await setM11('ON');
    await expect(heartbeatNotice).toHaveCount(0, { timeout: 75_000 });
    result.D_noticeClearedAfterSeconds = Math.round((Date.now() - noticeAt) / 1000);
    // The wait itself is the check: waitForRequest rejects after 25 s if no beat resumes.
    await page.waitForRequest(
      (req) => req.method() === 'POST' && req.headers()['next-action'] !== undefined,
      { timeout: 25_000 },
    );
  });
});
