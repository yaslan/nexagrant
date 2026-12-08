/**
 * Reconciles orphaned AI credit reservations (NG-498). Dry-run by default.
 *
 *   pnpm jobs:ai-reserve-reconcile -- --since 2026-12-01T00:00:00Z
 *   pnpm jobs:ai-reserve-reconcile -- --since 2026-12-01T00:00:00Z --apply
 *
 * --since           REQUIRED. The rollout of the settle marker (settleAiReservation). Debits older than this
 *                   were never marked, so a delivered result from before it would look like an orphan.
 * --before-minutes  Debits younger than this may still be in flight and are skipped (default 30).
 * --modules         Comma list of reserving modules (default M18). M17 is recovered by its own sweeper
 *                   (m17-stale-runs, FO-317); include it here only after checking the candidates.
 * --apply           Write the refunds. Without it the script only lists the candidates.
 *
 * Exit code 1 when a refund failed.
 */
import 'dotenv/config';

import { prisma } from '../src/lib/db';
import { reconcileAiReservations } from '../src/lib/ai-reservation-reconcile';

function arg(name: string): string | undefined {
  const i = process.argv.indexOf(`--${name}`);
  return i >= 0 ? process.argv[i + 1] : undefined;
}

function parse(): { since: Date; before: Date; modules: string[]; apply: boolean } {
  const sinceRaw = arg('since');
  if (!sinceRaw) throw new Error('--since <ISO> is required (the settle-marker rollout date).');
  const since = new Date(sinceRaw);
  if (Number.isNaN(since.getTime())) throw new Error(`--since is not a valid date: ${sinceRaw}`);
  const minutesRaw = arg('before-minutes') ?? '30';
  const minutes = Number(minutesRaw);
  if (!Number.isInteger(minutes) || minutes < 0) throw new Error(`--before-minutes must be a whole number >= 0, got ${minutesRaw}`);
  const modules = (arg('modules') ?? 'M18').split(',').map((m) => m.trim()).filter(Boolean);
  if (modules.length === 0) throw new Error('--modules is empty');
  const before = new Date(Date.now() - minutes * 60_000);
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
