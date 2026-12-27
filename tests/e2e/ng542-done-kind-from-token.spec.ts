import { randomUUID } from 'node:crypto';

import { test, expect } from '@playwright/test';

import { emailOptOutHash, signOptOutToken } from '../../src/lib/email/opt-out';

/**
 * NG-542: the opt-out result page takes its copy from the SIGNED token's kind, not from the
 * unsigned `k` URL parameter.
 *
 *   1. Real path: a decline token opens the confirm page, the button is clicked, the browser lands on
 *      the result page and shows the decline copy ("Ret kaydedildi").
 *   2. Tamper: the same result URL with `k` switched to `u` still shows the decline copy.
 *   3. Tamper the other way: an unsubscribe token with `k=d` shows the unsubscribe copy.
 *
 * The secret is the runner's own (.env: EMAIL_OPTOUT_SECRET, else AUTH_SECRET), the same one the server reads.
 */

const RUN = randomUUID().slice(0, 8);
const TENANT = 'demo-tenant';
const secret = process.env.EMAIL_OPTOUT_SECRET || process.env.AUTH_SECRET || '';

const DECLINE_DONE = 'Ret kaydedildi';
const UNSUB_DONE = 'Abonelikten çıktınız';

function tokenFor(kind: 'decline' | 'unsubscribe', who: string): string {
  const hash = emailOptOutHash(`${who}-${RUN}@alici.example`, secret);
  return signOptOutToken({ kind, hash, source: 'invitation', tenantId: TENANT }, secret);
}

test.beforeAll(() => {
  if (!secret) throw new Error('EMAIL_OPTOUT_SECRET ya da AUTH_SECRET .env içinde olmalı');
});

// The cookie banner is a modal that blocks clicks; accept it up front (same as a11y-aa.spec.ts).
test.beforeEach(async ({ page }) => {
  await page.addInitScript(() => {
    window.localStorage.setItem(
      'fabrika_cookie_consent',
      JSON.stringify({ necessary: true, analytics: true, marketing: true, time: new Date(Date.now() - 60_000).toISOString(), version: 'draft-2026-11-18' }),
    );
  });
});

test('decline: real confirm → button → result page shows the decline copy from the token', async ({ page }) => {
  const t = tokenFor('decline', 'real');
  await page.goto(`/tr/email-opt-out?t=${encodeURIComponent(t)}`);
  const section = page.getByTestId('email-opt-out');
  await expect(section).toBeVisible();

  await page.getByTestId('email-opt-out-confirm').click();
  await page.waitForURL(/status=done/, { timeout: 30_000 });
  await expect(page.getByRole('heading', { name: DECLINE_DONE })).toBeVisible();
  await expect(page).toHaveURL(/k=d/);
});

test('tampered k=u on a decline result page keeps the decline copy', async ({ page }) => {
  const t = tokenFor('decline', 'tamper-u');
  await page.goto(`/tr/email-opt-out?status=done&k=u&t=${encodeURIComponent(t)}`);
  await expect(page.getByRole('heading', { name: DECLINE_DONE })).toBeVisible();
  await expect(page.getByRole('heading', { name: UNSUB_DONE })).toHaveCount(0);
});

test('tampered k=d on an unsubscribe result page keeps the unsubscribe copy', async ({ page }) => {
  const t = tokenFor('unsubscribe', 'tamper-d');
  await page.goto(`/tr/email-opt-out?status=done&k=d&t=${encodeURIComponent(t)}`);
  await expect(page.getByRole('heading', { name: UNSUB_DONE })).toBeVisible();
  await expect(page.getByRole('heading', { name: DECLINE_DONE })).toHaveCount(0);
});
