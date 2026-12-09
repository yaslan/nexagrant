/**
 * Reconciles orphaned AI credit reservations (NG-498). Dry-run by default.
 *
 *   pnpm jobs:ai-reserve-reconcile -- --since 2026-12-01T00:00:00Z
 *   pnpm jobs:ai-reserve-reconcile -- --since 2026-12-01T00:00:00Z --apply
 *
 * --since           REQUIRED. The rollout of the settle marker (settleAiReservation). Debits older than this
 *                   were never marked, so a delivered result from before it would look like an orphan.
 *                   Must not be earlier than SETTLE_MARKER_FLOOR.
 * --before-minutes  Debits younger than this may still be in flight and are skipped (default and minimum 30).
 * --modules         Comma list of reserving modules (default M18). An unknown module is an error, never a
 *                   silent empty scan. M17 is recovered by its own sweeper (m17-stale-runs, FO-317); include
 *                   it here only after checking the candidates.
 * --apply           Write the refunds. Without it the script only lists the candidates.
 *
 * Exit code 1 when a refund failed.
 */
import 'dotenv/config';

import { prisma } from '../src/lib/db';
import { MIN_IN_FLIGHT_MINUTES, assertReconcilable, reconcileAiReservations } from '../src/lib/ai-reservation-reconcile';

/**
 * The earliest `--since` the CLI accepts (NG-498 Ö-4): the commit that introduced the settle marker
 * (fe3df18a, 2026-12-08 10:07:31 UTC). No settle row can exist before that, so a `--since` earlier than
 * it would refund delivered history from before the marker. The real rollout (deploy time of the
 * marker) is later; pass that date, not this floor.
 */
export const SETTLE_MARKER_FLOOR = new Date('2026-12-08T10:07:31Z');

function arg(name: string): string | undefined {
  const i = process.argv.indexOf(`--${name}`);
  return i >= 0 ? process.argv[i + 1] : undefined;
}

function parse(): { since: Date; before: Date; modules: string[]; apply: boolean } {
  const sinceRaw = arg('since');
  if (!sinceRaw) throw new Error('--since <ISO> is required (the settle-marker rollout date).');
  const since = new Date(sinceRaw);
  if (Number.isNaN(since.getTime())) throw new Error(`--since is not a valid date: ${sinceRaw}`);
  if (since < SETTLE_MARKER_FLOOR) {
    throw new Error(`--since ${sinceRaw} is before the settle marker existed (${SETTLE_MARKER_FLOOR.toISOString()}); use the marker's deploy time`);
  }
  const minutesRaw = arg('before-minutes') ?? String(MIN_IN_FLIGHT_MINUTES);
  const minutes = Number(minutesRaw);
  if (!Number.isInteger(minutes) || minutes < MIN_IN_FLIGHT_MINUTES) {
    throw new Error(`--before-minutes must be a whole number >= ${MIN_IN_FLIGHT_MINUTES}, got ${minutesRaw}`);
  }
  const modules = (arg('modules') ?? 'M18').split(',').map((m) => m.trim()).filter(Boolean);
  const before = new Date(Date.now() - minutes * 60_000);
  assertReconcilable({ modules, before });
  if (since >= before) throw new Error('--since must be earlier than now minus --before-minutes');
  return { since, before, modules, apply: process.argv.includes('--apply') };
}

async function main() {
  const options = parse();
  console.log(`[jobs:ai-reserve-reconcile] ${options.apply ? 'APPLY' : 'DRY-RUN'} since=${options.since.toISOString()} before=${options.before.toISOString()} modules=${options.modules.join(',')}`);
  try {
    const result = await reconcileAiReservations(options);
    console.log(JSON.stringify(result, null, 2));
    if (result.failed > 0) process.exitCode = 1;
  } finally {
    await prisma.$disconnect();
  }
}

main().catch((e) => {
  console.error('[jobs:ai-reserve-reconcile] FAILED', e instanceof Error ? e.message : e);
  process.exit(1);
});
