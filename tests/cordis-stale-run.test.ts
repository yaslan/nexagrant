/**
 * NG-45 (b): a CORDIS import killed mid-run (the 4 GB heap OOM) never reaches
 * its catch block, so its CordisImportRun row stayed RUNNING and no SystemAlert
 * was written. `sweepStaleCordisRuns` closes such orphans and alerts.
 */
import { describe, it, expect, beforeEach, vi } from 'vitest';

interface RunRow {
  runId: string;
  dataset: string;
  status: string;
  startedAt: Date;
  finishedAt?: Date;
  error?: string;
}

const runs: RunRow[] = [];
const alerts: Array<Record<string, unknown>> = [];

vi.mock('../src/lib/db', () => ({
  prisma: {
    cordisImportRun: {
      findMany: vi.fn(async ({ where }: { where: { status: string; startedAt: { lt: Date } } }) =>
        runs
          .filter((r) => r.status === where.status && r.startedAt < where.startedAt.lt)
          .map((r) => ({ runId: r.runId, dataset: r.dataset, startedAt: r.startedAt }))
      ),
      updateMany: vi.fn(
        async ({
          where,
          data,
        }: {
          where: { runId: string | { in: string[] }; status: string };
          data: Partial<RunRow>;
        }) => {
          let count = 0;
          const ids = typeof where.runId === 'string' ? [where.runId] : where.runId.in;
          for (const r of runs) {
            if (ids.includes(r.runId) && r.status === where.status) {
              Object.assign(r, data);
              count++;
            }
          }
          return { count };
        }
      ),
    },
  },
}));

vi.mock('../src/lib/observability/system-alert', () => ({
  recordAlert: vi.fn(async (alert: Record<string, unknown>) => {
    alerts.push(alert);
  }),
}));

const { sweepStaleCordisRuns, STALE_RUN_MS } = await import('../src/lib/k2-cordis/importer');

const NOW = new Date('2026-11-29T12:00:00.000Z');
const hoursAgo = (h: number) => new Date(NOW.getTime() - h * 60 * 60 * 1000);

beforeEach(() => {
  runs.length = 0;
  alerts.length = 0;
});

describe('sweepStaleCordisRuns (NG-45 b)', () => {
  it('closes a RUNNING run older than the limit as FAILED and raises one SystemAlert', async () => {
    runs.push(
      { runId: 'orphan', dataset: 'HORIZON', status: 'RUNNING', startedAt: hoursAgo(3) },
      { runId: 'fresh', dataset: 'HORIZON', status: 'RUNNING', startedAt: hoursAgo(0.1) },
      { runId: 'done', dataset: 'HORIZON', status: 'SUCCESS', startedAt: hoursAgo(5) }
    );

    const closed = await sweepStaleCordisRuns(NOW);

    expect(closed).toBe(1);
    const orphan = runs.find((r) => r.runId === 'orphan')!;
    expect(orphan.status).toBe('FAILED');
    expect(orphan.finishedAt).toEqual(NOW);
    expect(orphan.error).toMatch(/Stale RUNNING/);
    expect(runs.find((r) => r.runId === 'fresh')!.status).toBe('RUNNING');
    expect(runs.find((r) => r.runId === 'done')!.status).toBe('SUCCESS');

    expect(alerts).toHaveLength(1);
    expect(alerts[0]).toMatchObject({
      level: 'error',
      source: 'k2_cordis_import',
      dedupeKey: 'k2:cordis-import-stale:HORIZON',
      meta: { runId: 'orphan', dataset: 'HORIZON' },
    });
  });

  it('does nothing when no RUNNING run is past the limit', async () => {
    runs.push({ runId: 'fresh', dataset: 'HORIZON', status: 'RUNNING', startedAt: hoursAgo(0.5) });

    expect(await sweepStaleCordisRuns(NOW)).toBe(0);
    expect(runs[0]!.status).toBe('RUNNING');
    expect(alerts).toHaveLength(0);
  });

  it('is idempotent: a second sweep finds nothing and alerts nothing again', async () => {
    runs.push({ runId: 'orphan', dataset: 'H2020', status: 'RUNNING', startedAt: hoursAgo(4) });

    expect(await sweepStaleCordisRuns(NOW)).toBe(1);
    expect(await sweepStaleCordisRuns(NOW)).toBe(0);
    expect(alerts).toHaveLength(1);
  });

  it('uses a limit well above a real full HORIZON import (about 4 minutes)', () => {
    expect(STALE_RUN_MS).toBeGreaterThanOrEqual(60 * 60 * 1000);
  });
});
