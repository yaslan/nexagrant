import { test, expect } from '@playwright/test';

import trMessages from '../../messages/tr.json';
import enMessages from '../../messages/en.json';

/**
 * NG-587 — where a refused registration lands when Google did not verify the address
 * (src/lib/oauth-registration.ts, signupEmailUnverified). The refusal itself runs against the real
 * Auth.js callback in tests/oauth-registration.live.test.ts; this is what the person sees.
 */
for (const [locale, messages] of [
  ['tr', trMessages],
  ['en', enMessages],
] as const) {
  test(`${locale}: the sign-up page says the address is not verified, not that an account exists`, async ({ page }) => {
    await page.goto(`/${locale}/kayit?error=signup_email_unverified`);
    await expect(page.getByText(messages.Auth.signInError.signup_email_unverified)).toBeVisible();
    await expect(page.getByText(messages.Auth.signInError.email_unverified)).toHaveCount(0);
  });
}
