import { test, expect } from '@playwright/test';
import { mkdirSync } from 'node:fs';
import { signInAs } from './fixtures/session';

/**
 * NG-644 — the calls screen shows a SEDIA deadline in Brussels time: a winter call (1 Dec 2027, CET)
 * and a summer call (15 Sept 2027, CEST) both close at 17:00 Brussels. Live SEDIA, no mocks; headless.
 * Screenshots go to the evidence folder named by NG644_EVIDENCE_DIR (default: the repo's docs).
 */
const SEAT = { id: 'demo-user-superadmin', email: 'admin@example.com', tenantId: 'demo-tenant', role: 'SUPER_ADMIN' };
const EVIDENCE = process.env.NG644_EVIDENCE_DIR ?? 'docs/agent-results/NG-644-evidence';
const CASES = [
  { label: 'winter', id: 'HORIZON-CL5-2027-07-D3-17', expected: '17:00' },
  { label: 'summer', id: 'HORIZON-CL5-2027-05-D2-08', expected: '17:00' },
];

test.describe('NG-644 — Brussels deadline on the calls screen (live SEDIA)', () => {
  for (const c of CASES) {
    test(`${c.label} call ${c.id} shows Brussels 17:00`, async ({ page }) => {
      mkdirSync(EVIDENCE, { recursive: true });
      await signInAs(page, SEAT);
      await page.goto(`/tr/main/calls?q=${encodeURIComponent(c.id)}`);

      const row = page.getByText(c.id, { exact: false }).first();
      await expect(row).toBeVisible({ timeout: 120_000 });
      const card = page.locator('body');
      const brussels = card.getByText('Brüksel saati').first();
      await expect(brussels).toBeVisible({ timeout: 60_000 });

      const text = await brussels.evaluate((el) => (el.parentElement ?? el).textContent ?? '');
      console.log(`[${c.label}] ${c.id}: ${text.trim()}`);
      expect(text).toContain(c.expected);
      await page.screenshot({ path: `${EVIDENCE}/${c.label}-${c.id}.png`, fullPage: false });
    });
  }
});
