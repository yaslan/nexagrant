/**
 * NG-641 N3 — a partial SEDIA night keeps its SystemAlert open; the next whole night closes it.
 * Real SEDIA adapter, fake HTTP; the alert calls are recorded, not written.
 */
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';

const alertCalls = vi.hoisted(() => ({
  recordAlert: vi.fn(async (_a: unknown) => ({ status: 'recorded' })),
  resolveAlerts: vi.fn(async (_a: unknown) => ({ resolved: 0 })),
}));

vi.mock('@/lib/observability/system-alert', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/observability/system-alert')>();
  return { ...actual, recordAlert: alertCalls.recordAlert, resolveAlerts: alertCalls.resolveAlerts };
});

// The job writes topics; the DB is stubbed as in k1-sync-topics.test.ts. Nothing here is read back.
vi.mock('@/lib/db', () => ({
  prisma: {
    $executeRaw: vi.fn(async () => 1),
    $transaction: vi.fn(async (ops: Array<Promise<unknown>>) => Promise.all(ops)),
    systemAlert: { create: vi.fn(async (args: unknown) => args), updateMany: vi.fn(async () => ({ count: 0 })) },
    rawFetch: { findFirst: vi.fn(async () => null), create: vi.fn(async (args: unknown) => args) },
    programme: { upsert: vi.fn(async ({ create }: { create: unknown }) => create) },
    call: { upsert: vi.fn(async ({ create }: { create: { id?: string } }) => ({ id: 'call-x', ...create })) },
    topic: {
      findUnique: vi.fn(async () => null),
      create: vi.fn(async ({ data }: { data: object }) => ({ id: 'topic-x', ...data })),
      update: vi.fn(async ({ data }: { data: object }) => ({ id: 'topic-x', ...data })),
    },
  },
}));
vi.mock('@/lib/logger', () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() } }));
vi.mock('@/lib/calls/call-changes', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/calls/call-changes')>();
  return { ...actual, carryCallChanges: vi.fn(async () => null) };
});

const { SediaAdapter } = await import('@/lib/adapters/sedia');
const { syncK1Topics } = await import('@/lib/jobs/tasks/k1-daily-calls');
const { ALERT_DEDUPE_KEY_KEY } = await import('@/lib/observability/system-alert');

type SourceResult = Parameters<typeof syncK1Topics>[0][number];
const asSource = (r: unknown) => r as SourceResult;

const SEDIA_KEY = 'k1:source-failed:sedia';
const TOTAL = 12;
const PAGE = 5;

function pageBody(n: number) {
  const first = (n - 1) * PAGE + 1;
  const rows = Array.from({ length: PAGE }, (_, i) => first + i)
    .filter((k) => k <= TOTAL)
    .map((k) => ({
      metadata: { identifier: [`HORIZON-T-${k}`], title: [`Topic ${k}`], status: ['31094502'] },
    }));
  return { totalResults: TOTAL, results: rows };
}

/** SEDIA where page `failPage` answers 500; with no `failPage` every page answers. */
function sedia(failPage?: number) {
  vi.stubGlobal(
    'fetch',
    vi.fn((url: string) => {
      const n = Number(new URL(url).searchParams.get('pageNumber'));
      return Promise.resolve(
        n === failPage ? new Response('boom', { status: 500 }) : Response.json(pageBody(n))
      );
    })
  );
}

const ONE_TRY = { attempts: 1, backoffMs: [0], pageSize: PAGE, maxPages: 3 } as const;

/** The alert resolutions the job made for SEDIA's failure key (the job's own and the adapter's). */
function sediaResolutions() {
  return alertCalls.resolveAlerts.mock.calls.filter(([a]) => {
    const key = (a as { meta?: Record<string, unknown> }).meta?.[ALERT_DEDUPE_KEY_KEY];
    return key === SEDIA_KEY || key === 'sedia:fetch-failed';
  });
}

beforeEach(() => {
  alertCalls.recordAlert.mockClear();
  alertCalls.resolveAlerts.mockClear();
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('K1 SEDIA partial night (NG-641 N3)', () => {
  test('a partial night keeps the SEDIA failure alert open and resolves nothing', async () => {
    sedia(2);
    const result = await new SediaAdapter().fetchSediaTopics(ONE_TRY);
    expect(result.status).toBe('error');
    expect(result.topics.length).toBe(PAGE); // page 1 is kept, the job writes it

    await syncK1Topics([asSource(result)]);

    expect(alertCalls.recordAlert).toHaveBeenCalledWith(
      expect.objectContaining({ source: 'k1_daily_calls', dedupeKey: SEDIA_KEY })
    );
    expect(sediaResolutions()).toEqual([]);
  });

  test('the next whole night resolves the same alert', async () => {
    sedia(2);
    await syncK1Topics([asSource(await new SediaAdapter().fetchSediaTopics(ONE_TRY))]);
    expect(sediaResolutions()).toEqual([]);

    sedia();
    const whole = await new SediaAdapter().fetchSediaTopics(ONE_TRY);
    expect(whole.status).toBe('ok');
    await syncK1Topics([asSource(whole)]);

    expect(sediaResolutions().length).toBeGreaterThan(0);
  });
});
