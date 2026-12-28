import { mkdirSync } from 'node:fs';
import { errors, test, type Page } from '@playwright/test';

/**
 * Where an e2e run is allowed to write its screenshots.
 *
 * Every spec used to hold its own literal — `const SHOTS =
 * 'docs/agent-results/TASK-…-screenshots'` — pointing straight at a *committed*
 * evidence folder. So `pnpm test:e2e` rewrote the proof frames of tasks that had
 * been closed weeks earlier: one full run left 27 tracked files modified, and
 * two of them were not PNG noise but a different picture entirely
 * (`02-empty-tenant-dashboard-en.png`, 74 927 → 41 503 bytes). Evidence that a
 * later, unrelated run can silently replace is not evidence.
 *
 * The run therefore writes under a git-ignored root by default. Publishing a
 * frame into a card's folder stays possible, but becomes a deliberate act:
 *
 *   npx playwright test tests/e2e/foo.spec.ts                       # → test-artifacts/
 *   E2E_SHOTS_ROOT=docs/agent-results npx playwright test …         # → the card's folder
 *
 * The folder name is passed through unchanged, so a published frame lands on
 * exactly the path it always had and older reports keep resolving.
 *
 * The directory is created here rather than by each caller. `page.screenshot()`
 * makes its own parents, but `writeFileSync` does not — the CSV in
 * `dashboard-outcome-case` only ever worked because the committed folder was
 * already on disk, and would have thrown ENOENT the moment the root moved.
 */

/** Git-ignored (see .gitignore, "Playwright artifacts"). */
export const DEFAULT_SHOTS_ROOT = 'test-artifacts';

export function shotsRoot(): string {
  return process.env.E2E_SHOTS_ROOT?.trim() || DEFAULT_SHOTS_ROOT;
}

/**
 * @param folder the evidence folder name, e.g. `TASK-MTQZMLLZE1I29-screenshots`
 *               — a bare name, never a path.
 */
export function shotsDir(folder: string): string {
  if (folder.includes('/')) {
    throw new Error(
      `shotsDir() takes a folder name, not a path (got "${folder}"). ` +
        'The root is chosen by E2E_SHOTS_ROOT so a run cannot overwrite committed evidence.',
    );
  }
  const dir = `${shotsRoot()}/${folder}`;
  mkdirSync(dir, { recursive: true });
  return dir;
}

/** How long an evidence frame may wait for the browser. A normal one takes 0.1 to 0.8 s. */
const EVIDENCE_SHOT_TIMEOUT_MS = 10_000;

/**
 * A full-page frame that is evidence only: nothing reads it back and no assertion
 * depends on it.
 *
 * NG-645: `page.screenshot()` has no timeout of its own in the test runner. In three gate
 * runs it logged "fonts loaded" and never returned, so a frame nobody checks used up the
 * whole test timeout and the checks after it never ran. Freezing the browser's GPU process
 * gives the same symptom (the page still answers, no frame comes); what stalled the browser
 * in those runs is not known. Here the wait is bounded.
 * A missing frame is reported (annotation + log line) and the test goes on to its
 * assertions. Any other screenshot error still fails the test.
 */
export async function evidenceShot(page: Page, path: string): Promise<void> {
  try {
    await page.screenshot({ path, fullPage: true, timeout: EVIDENCE_SHOT_TIMEOUT_MS });
  } catch (error) {
    if (!(error instanceof errors.TimeoutError)) throw error;
    const description = `${path}: the browser produced no frame in ${EVIDENCE_SHOT_TIMEOUT_MS} ms`;
    test.info().annotations.push({ type: 'evidence-frame-missing', description });
    console.warn(`[evidence] ${description}`);
  }
}
