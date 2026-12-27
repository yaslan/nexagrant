import { randomUUID } from 'node:crypto';

import { test, expect } from '@playwright/test';

import { prisma } from '../../src/lib/db';
import { contactSubjectHash } from '../../src/lib/email/first-contact';
import { presentIds } from '../helpers/teardown-guard';
import { expectHydrated } from './fixtures/hydration';

/**
 * NG-502 B-1 (B) — the public request form, end to end with a real browser, real DB and Mailpit:
 *   1. A blocked address submits the form: the answer is the same page as for any address, and a
 *      mail with a lift link arrives. The link opens the confirmation page; the confirm button lifts
 *      the block (ContactBlock row gone).
 *   2. An unblocked address submits the form: the same answer, and no mail is sent to it.
 *
 * The block is seeded straight into ContactBlock (the state the opt-out writes), keyed by the same
 * HMAC the server uses: CONTACT_SUBJECT_HASH_KEY is shared runner→server by playwright.config.ts.
 * (A) — the link on the opt-out result page — needs an opt-out token from an invitation mail and
 * is covered at route level by tests/email-resubscribe-b1.live.test.ts instead.
 */

const MAILPIT = process.env.E2E_MAILPIT_URL ?? 'http://localhost:8025';
const RUN = randomUUID().slice(0, 8);
const BLOCKED = `ng502b1-blocked-${RUN}@e2e.fabrika.test`;
const CLEAN = `ng502b1-clean-${RUN}@e2e.fabrika.test`;
const KEY = process.env.CONTACT_SUBJECT_HASH_KEY ?? '';

const subjectOf = (email: string) => contactSubjectHash(email, KEY);

async function requestForm(page: import('@playwright/test').Page, email: string) {
  await page.goto('/tr/email-resubscribe-request');
  await expectHydrated(page.getByTestId('email-resubscribe-request-email'));
  await page.getByTestId('email-resubscribe-request-email').fill(email);
  await page.getByTestId('email-resubscribe-request-submit').click();
  await page.waitForURL('**/tr/email-resubscribe-request?status=sent', { timeout: 30_000 });
  await expect(page.getByTestId('email-resubscribe-request-sent')).toBeVisible();
}

async function mailLinkFor(email: string): Promise<string> {
  let link = '';
  await expect
    .poll(
      async () => {
        const res = await fetch(`${MAILPIT}/api/v1/search?query=${encodeURIComponent(`to:${email}`)}`);
        const body = (await res.json()) as { messages?: { ID: string }[] };
        const id = body.messages?.[0]?.ID;
        if (!id) return '';
        const msg = (await (await fetch(`${MAILPIT}/api/v1/message/${id}`)).json()) as { HTML?: string; Text?: string };
        const m = `${msg.Text ?? ''} ${msg.HTML ?? ''}`.match(/email-resubscribe\?t=([A-Za-z0-9_\-.]+)/);
        link = m?.[1] ?? '';
        return link;
      },
      { timeout: 20_000 }
    )
    .not.toBe('');
  return link;
}

test.describe.configure({ mode: 'serial' });

// The cookie-consent dialog covers the page until it is answered (same as a11y-aa.spec.ts).
test.beforeEach(async ({ page }) => {
  await page.addInitScript(() => {
    window.localStorage.setItem(
      'fabrika_cookie_consent',
      JSON.stringify({ necessary: true, analytics: true, marketing: true, time: new Date(Date.now() - 60_000).toISOString(), version: 'draft-2026-11-18' }),
    );
  });
});

test.beforeAll(async () => {
  await prisma.contactBlock.upsert({
    where: { subjectHash: subjectOf(BLOCKED) },
    create: { subjectHash: subjectOf(BLOCKED), source: 'opt-out-link' },
    update: {},
  });
});

test.afterAll(async () => {
  await prisma.contactBlock.deleteMany({ where: { subjectHash: { in: presentIds([subjectOf(BLOCKED), subjectOf(CLEAN)]) } } });
  await prisma.$disconnect();
});

test('a blocked address gets a lift mail; the link confirms and the block is gone', async ({ page }) => {
  await requestForm(page, BLOCKED);
  const token = await mailLinkFor(BLOCKED);

  await page.goto(`/tr/email-resubscribe?t=${encodeURIComponent(token)}`);
  // The GET only shows the confirmation; nothing is lifted until the button is pressed.
  await expect(page.getByTestId('email-resubscribe-confirm')).toBeVisible();
  expect(await prisma.contactBlock.count({ where: { subjectHash: subjectOf(BLOCKED) } })).toBe(1);

  await page.getByTestId('email-resubscribe-confirm').click();
  await page.waitForURL('**/tr/email-resubscribe?status=done', { timeout: 30_000 });
  expect(await prisma.contactBlock.count({ where: { subjectHash: subjectOf(BLOCKED) } })).toBe(0);
});

test('an unblocked address gets the same answer and no lift mail', async ({ page }) => {
  await requestForm(page, CLEAN);
  // The mail is sent in the background, so wait a moment before asserting that none came.
  await page.waitForTimeout(3_000);
  const res = await fetch(`${MAILPIT}/api/v1/search?query=${encodeURIComponent(`to:${CLEAN}`)}`);
  const body = (await res.json()) as { messages?: unknown[] };
  expect(body.messages ?? []).toHaveLength(0);
});
