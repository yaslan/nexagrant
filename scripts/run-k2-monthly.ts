/**
 * Manual trigger for the K2 monthly CORDIS run (`pnpm jobs:k2`).
 *
 * It drives `runK2MonthlyCordisImport`, the function the scheduled job
 * (`k2MonthlyCordisTask`, src/lib/jobs/tasks/k2-monthly-cordis.ts) runs at
 * 04:00 UTC on the 1st. The HORIZON dump is loaded in-process by the TypeScript
 * importer; the Python worker is not called.
 *
 *   pnpm jobs:k2                          current month
 *   pnpm jobs:k2 -- --month 2026-09
 *
 * A malformed `--month` exits 2 before anything runs. A run the importer reports
 * as failed exits 1: that is a real failure to report, not a success line. The
 * importer writes its own `SystemAlert` for failures it finds.
 */
import 'dotenv/config';

import { runK2MonthlyCordisImport } from '../src/lib/jobs/tasks/k2-monthly-cordis';
import type { K2MonthlyCordisOutput } from '../src/lib/jobs/events';
import { isYearMonth } from '../src/lib/jobs/year-month';

export interface ManualRunOutcome {
  exitCode: 0 | 1 | 2;
  /** Set when the month was refused; the importer was not called. */
  error?: string;
  result?: K2MonthlyCordisOutput;
}

function currentUtcMonth(): string {
  return new Date().toISOString().slice(0, 7);
}

/**
 * Validates `month` (or defaults to the current UTC month) and runs the HORIZON
 * import once. The importer is injectable so the tests can check that a bad month
 * never reaches it and a good one does.
 */
export async function runManualK2(
  month: string | undefined,
  runImport: (options: { month: string }) => Promise<K2MonthlyCordisOutput> = runK2MonthlyCordisImport
): Promise<ManualRunOutcome> {
  if (month !== undefined && !isYearMonth(month)) {
    return {
      exitCode: 2,
      error: `--month must look like YYYY-MM, got "${month}"`,
    };
  }
  const result = await runImport({ month: month ?? currentUtcMonth() });
  return { exitCode: result.success ? 0 : 1, result };
}

function flagValue(name: string): string | undefined {
  const idx = process.argv.indexOf(`--${name}`);
  return idx >= 0 ? process.argv[idx + 1] : undefined;
}

async function main() {
  const month = flagValue('month');
  const target = month ?? currentUtcMonth();
  console.log(`[jobs:k2] start ${new Date().toISOString()} month=${target}`);

  const started = Date.now();
  const outcome = await runManualK2(month);
  if (outcome.error) {
    console.error(`[jobs:k2] ${outcome.error}`);
    process.exit(outcome.exitCode);
  }
  console.log(`[jobs:k2] ${JSON.stringify(outcome.result, null, 2)}`);
  console.log(`[jobs:k2] finished in ${Date.now() - started}ms`);

  if (outcome.exitCode !== 0) {
    console.error(
      '[jobs:k2] FAILED — the HORIZON import did not finish. Check /[locale]/admin/alerts ' +
        '(source=k2_monthly_cordis) and the importer run record.'
    );
    process.exit(1);
  }
}

// Executed directly via CLI; importing this module (the tests) runs nothing.
if (require.main === module) {
  main().catch((e) => {
    console.error('[jobs:k2] FAILED', e);
    process.exit(1);
  });
}
