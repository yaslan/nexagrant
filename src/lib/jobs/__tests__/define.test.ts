import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { JobHelpers } from 'graphile-worker';
import type { JobId } from '../schedule';
import type { JobContext } from '../define';

const alerts: Array<Record<string, unknown>> = [];
vi.mock('@/lib/observability/system-alert', () => ({
  recordAlert: vi.fn(async (a: Record<string, unknown>) => {
    alerts.push(a);
  }),
}));

const { defineJob, parseCronTick } = await import('../define');

const ID = 'public-lead-cleanup' as JobId;

function helpersFor(attempts = 1, maxAttempts = 5): JobHelpers {
  const noop = () => {};
  return {
    job: { id: '11', attempts, max_attempts: maxAttempts } as unknown as JobHelpers['job'],
    logger: { info: noop, warn: noop, error: noop, debug: noop } as unknown as JobHelpers['logger'],
  } as unknown as JobHelpers;
}

beforeEach(() => {
  alerts.length = 0;
});

describe('parseCronTick', () => {
  it('reads a valid ISO tick', () => {
    expect(parseCronTick('2026-11-27T03:45:00.000Z')).toEqual(new Date('2026-11-27T03:45:00.000Z'));
  });

  it('a missing tick is null, with no alert needed', () => {
    expect(parseCronTick(undefined)).toBeNull();
    expect(parseCronTick(null)).toBeNull();
  });

  it('an unreadable tick is null, never a throw', () => {
    expect(parseCronTick('garbage')).toBeNull();
    expect(parseCronTick('')).toBeNull();
    expect(parseCronTick(12345)).toBeNull();
  });
});

describe('defineJob with a bad cron tick (NG-375 B-4)', () => {
  it('runs the body with a null tick and writes a bad-tick SystemAlert', async () => {
    const body = vi.fn(async (_ctx: JobContext) => ({ success: true }));
    const task = defineJob(ID, body);
    await task({ _cron: { ts: 'garbage' }, keep: 1 }, helpersFor());
    expect(body).toHaveBeenCalledTimes(1);
    const ctx = body.mock.calls[0]?.[0] as JobContext;
    expect(ctx.tick).toBeNull();
    expect(ctx.payload).toEqual({ keep: 1 });
    expect(alerts).toEqual([
      expect.objectContaining({
        level: 'warn',
        source: 'job-queue',
        dedupeKey: `job-queue:${ID}:bad-tick`,
        meta: expect.objectContaining({ job: ID, rawTick: 'garbage' }),
      }),
    ]);
  });

  it('a valid tick runs the body with that tick and writes no alert', async () => {
    const body = vi.fn(async (_ctx: JobContext) => ({ success: true }));
    await defineJob(ID, body)({ _cron: { ts: '2026-11-27T03:45:00.000Z' } }, helpersFor());
    const ctx = body.mock.calls[0]?.[0] as JobContext;
    expect(ctx.tick?.toISOString()).toBe('2026-11-27T03:45:00.000Z');
    expect(alerts).toEqual([]);
  });

  it('a hand-added run with no tick writes no alert', async () => {
    const body = vi.fn(async (_ctx: JobContext) => ({ success: true }));
    await defineJob(ID, body)({}, helpersFor());
    expect(body).toHaveBeenCalledTimes(1);
    expect(alerts).toEqual([]);
  });

  it('a null tick is a missing tick, not a bad one: no alert (NG-389 R-4)', async () => {
    const body = vi.fn(async (_ctx: JobContext) => ({ success: true }));
    await defineJob(ID, body)({ _cron: { ts: null } }, helpersFor());
    expect(body).toHaveBeenCalledTimes(1);
    expect((body.mock.calls[0]?.[0] as JobContext).tick).toBeNull();
    expect(alerts).toEqual([]);
  });
});

describe('defineJob with tickRequired (NG-389)', () => {
  const OPTS = { tickRequired: true };

  it('a bad tick is not retried: the body is skipped, the run ends without a throw, and the alert says so', async () => {
    const body = vi.fn(async (_ctx: JobContext) => ({ success: true }));
    const task = defineJob(ID, body, OPTS);
    await expect(task({ _cron: { ts: 'garbage' } }, helpersFor(1, 5))).resolves.toBeUndefined();
    expect(body).not.toHaveBeenCalled();
    expect(alerts).toEqual([
      expect.objectContaining({
        level: 'error',
        dedupeKey: `job-queue:${ID}:bad-tick`,
        message: expect.stringContaining('is not retried'),
      }),
    ]);
    expect(alerts[0]?.message).not.toContain('the run is retried');
  });

  it('a bad tick on the last attempt writes only the bad-tick alert, never the exhausted one', async () => {
    const body = vi.fn(async (_ctx: JobContext) => ({ success: true }));
    await expect(defineJob(ID, body, OPTS)({ _cron: { ts: 'garbage' } }, helpersFor(5, 5))).resolves.toBeUndefined();
    expect(body).not.toHaveBeenCalled();
    expect(alerts.map((a) => a.dedupeKey)).toEqual([`job-queue:${ID}:bad-tick`]);
  });

  it('a valid tick runs the body normally', async () => {
    const body = vi.fn(async (_ctx: JobContext) => ({ success: true }));
    await defineJob(ID, body, OPTS)({ _cron: { ts: '2026-11-27T03:45:00.000Z' } }, helpersFor());
    expect(body).toHaveBeenCalledTimes(1);
    expect(alerts).toEqual([]);
  });

  it('a hand-added run with no tick still runs the body (manual path kept), no alert', async () => {
    const body = vi.fn(async (_ctx: JobContext) => ({ success: true }));
    await defineJob(ID, body, OPTS)({ period: '2026-10' }, helpersFor());
    expect(body).toHaveBeenCalledTimes(1);
    expect((body.mock.calls[0]?.[0] as JobContext).tick).toBeNull();
    expect(alerts).toEqual([]);
  });

  it('a null tick is a missing tick: runs the body, no alert (NG-389 R-4)', async () => {
    const body = vi.fn(async (_ctx: JobContext) => ({ success: true }));
    await defineJob(ID, body, OPTS)({ _cron: { ts: null } }, helpersFor());
    expect(body).toHaveBeenCalledTimes(1);
    expect(alerts).toEqual([]);
  });

  it('without the option, a bad tick still runs the body (purge jobs keep working)', async () => {
    const body = vi.fn(async (_ctx: JobContext) => ({ success: true }));
    await defineJob(ID, body)({ _cron: { ts: 'garbage' } }, helpersFor());
    expect(body).toHaveBeenCalledTimes(1);
    expect(alerts).toHaveLength(1);
    expect(alerts[0]?.message).toContain('it ran without one');
  });
});
