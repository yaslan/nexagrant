import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

/**
 * NG-510 — the total limit of one generateCompletion call. Every reserved call is cut at LLM_CALL_TOTAL_MS from
 * its start, across all attempts, backoffs and the body read. A call cut by the limit gives its reservation back
 * (refund), and writes no settle marker and no usage row, so the reconciler and the tenant agree.
 *
 * Harness: the same mocks as llm.refund.test.ts. The provider is a fetch double; the slow one honours the request
 * signal the way fetch does, so the body read is aborted too.
 */

const mockPrisma = vi.hoisted(() => ({
  aiUsageLog: { create: vi.fn() },
  creditLedger: { aggregate: vi.fn(), create: vi.fn(), findFirst: vi.fn() },
  withTenant: vi.fn(),
}));
vi.mock('@/lib/billing/nexagrant/usage', () => ({ assertNgAiQuota: async () => undefined }));
vi.mock('@/lib/db', () => ({ withTenant: mockPrisma.withTenant }));

const mockAlert = vi.hoisted(() => ({ recordAlert: vi.fn() }));
vi.mock('@/lib/observability/system-alert', () => ({ recordAlert: mockAlert.recordAlert }));

const mockEnv = vi.hoisted(() => ({
  ANTHROPIC_API_KEY: 'sk-ant-test' as string | undefined,
  OPENAI_API_KEY: 'sk-openai-test' as string | undefined,
}));
vi.mock('@/lib/env', () => ({ env: mockEnv }));

import { generateCompletion, lockTenantCredits } from './llm';
import { LLM_CALL_TOTAL_MS, LLM_RETRY_OVERSHOOT_MS, SETTLE_LOCK_WAIT_MS, callDeadlineAt } from './llm-limits';

/** A fetch that answers 500 after `delayMs`; like the real fetch, it rejects at once when the signal already fired. */
function failingFetch(delayMs: number) {
  return vi.fn(async (_url: string, init: RequestInit) => {
    const signal = init.signal as AbortSignal;
    if (signal.aborted) throw signal.reason;
    return new Promise<Response>((resolve, reject) => {
      const timer = setTimeout(() => resolve(new Response('upstream 500', { status: 500 })), delayMs);
      signal.addEventListener('abort', () => {
        clearTimeout(timer);
        reject(signal.reason);
      });
    });
  });
}

/**
 * Stands in for AbortSignal.timeout with a timer that the fake clock drives. The real one runs on Node's
 * internal timers, which vi.useFakeTimers does not move, so a 10-minute limit could not be reached in a test.
 */
function fakeClockTimeoutSignal() {
  return vi.spyOn(AbortSignal, 'timeout').mockImplementation((ms: number) => {
    const controller = new AbortController();
    setTimeout(() => controller.abort(new DOMException('The operation timed out.', 'TimeoutError')), ms);
    return controller.signal;
  });
}

const baseOptions = {
  tenantId: 'tenant_1',
  userId: 'user_1',
  module: 'M2',
  purpose: 'concept_note_draft',
  prompt: 'Draft the impact section.',
  system: 'You are an expert EU Horizon Europe proposal writer.',
};

function ledgerWrites(prefix: string) {
  return mockPrisma.creditLedger.create.mock.calls
    .map((c) => c[0]?.data as { reason: string; refId: string; delta: number })
    .filter((d) => String(d?.reason).startsWith(prefix));
}

/** The AiUsageLog rows written for a call cut by the limit (NG-523). */
function cutUsageRows() {
  return mockPrisma.aiUsageLog.create.mock.calls.map((c) => c[0]?.data as {
    credits: number;
    refId: string | null;
    inputTokens: number;
    outputTokens: number;
    module: string;
  });
}

function stubCompleteAnswer() {
  vi.stubGlobal(
    'fetch',
    vi.fn().mockResolvedValue({
      ok: true,
      json: async () => ({
        stop_reason: 'end_turn',
        content: [{ type: 'text', text: 'answer' }],
        usage: { input_tokens: 10, output_tokens: 5 },
      }),
    }),
  );
}

/**
 * A provider whose answer never finishes: one byte every `everyMs`, the body never closes. Like fetch, it fails
 * the body read with the signal's reason once the signal fires, so a limit that reaches the body is observed.
 */
function trickleFetch(everyMs: number) {
  return vi.fn(async (_url: string, init: RequestInit) => {
    const signal = init.signal as AbortSignal;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        if (signal.aborted) {
          controller.error(signal.reason);
          return;
        }
        signal.addEventListener('abort', () => {
          clearTimeout(timer);
          controller.error(signal.reason);
        });
        const drip = () => {
          controller.enqueue(new TextEncoder().encode(' '));
          timer = setTimeout(drip, everyMs);
        };
        drip();
      },
      cancel() {
        clearTimeout(timer);
      },
    });
    return new Response(body, { status: 200 });
  });
}

beforeEach(() => {
  vi.clearAllMocks();
  mockEnv.ANTHROPIC_API_KEY = 'sk-ant-test';
  mockPrisma.creditLedger.aggregate.mockResolvedValue({ _sum: { delta: 500 } });
  mockPrisma.aiUsageLog.create.mockResolvedValue({ id: 'log_1' });
  mockPrisma.creditLedger.create.mockResolvedValue({ id: 'ledger_1' });
  mockPrisma.creditLedger.findFirst.mockImplementation(async (args: { where: { delta?: unknown } }) =>
    args.where.delta ? { delta: -1 } : null,
  );
  mockPrisma.withTenant.mockImplementation(async (_t: string, cb: (tx: unknown) => Promise<unknown>) =>
    cb({ aiUsageLog: mockPrisma.aiUsageLog, creditLedger: mockPrisma.creditLedger, $executeRaw: async () => 0 }),
  );
  mockAlert.recordAlert.mockResolvedValue({ status: 'recorded', id: 'alert_1' });
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('callDeadlineAt (NG-510, pure)', () => {
  const start = 1_000_000;

  it('with no caller deadline, the call is limited to LLM_CALL_TOTAL_MS from its start', () => {
    expect(callDeadlineAt(undefined, start)).toBe(start + LLM_CALL_TOTAL_MS);
  });

  it('a caller deadline earlier than the limit shortens it (M17 run deadline stays as it was)', () => {
    expect(callDeadlineAt(start + 5_000, start)).toBe(start + 5_000);
  });

  it('a caller deadline later than the limit cannot lengthen it', () => {
    expect(callDeadlineAt(start + 3 * LLM_CALL_TOTAL_MS, start)).toBe(start + LLM_CALL_TOTAL_MS);
  });
});

describe('the total limit is armed on every reserved call (NG-510)', () => {
  it('a generic call with no caller deadline builds its request signal from LLM_CALL_TOTAL_MS', async () => {
    const timeout = vi.spyOn(AbortSignal, 'timeout');
    stubCompleteAnswer();

    const result = await generateCompletion(baseOptions);

    expect(result.text).toBe('answer');
    const limits = timeout.mock.calls.map((c) => c[0] as number);
    // The limit is counted from the call's start, so the armed value is at most the full limit and only a few
    // milliseconds below it.
    expect(limits.some((ms) => ms <= LLM_CALL_TOTAL_MS && ms > LLM_CALL_TOTAL_MS - 5_000)).toBe(true);
  });

  it('a caller that reserved already (creditsReserved, M18 style) is limited the same way', async () => {
    const timeout = vi.spyOn(AbortSignal, 'timeout');
    stubCompleteAnswer();

    await generateCompletion({ ...baseOptions, creditsReserved: true, reservationRefId: 'M2:concept_note_draft:ref-1' });

    const limits = timeout.mock.calls.map((c) => c[0] as number);
    expect(limits.some((ms) => ms <= LLM_CALL_TOTAL_MS && ms > LLM_CALL_TOTAL_MS - 5_000)).toBe(true);
  });
});

describe('a slow answer is cut at the limit and its reservation is given back (NG-510)', () => {
  it('a trickling body is aborted at the deadline: one refund of the same reservation, no settle, no usage row', async () => {
    vi.stubGlobal('fetch', trickleFetch(20));
    // Monotonic: the limit runs on a Node timer. Date.now() follows the wall clock, which the host steps while a gate
    // runs (NG-633: +2.9 s about every 35 s on WSL, read here as 3334 ms).
    const started = performance.now();

    const error = await generateCompletion({ ...baseOptions, deadlineAt: Date.now() + 400 }).catch((e: unknown) => e);
    const elapsedMs = performance.now() - started;

    expect(error).toBeInstanceOf(Error);
    // Cut at about the deadline, not after the provider finished (which never happens here).
    expect(elapsedMs).toBeLessThan(3000);

    const debits = ledgerWrites('usage:');
    const refunds = ledgerWrites('refund:');
    const settles = ledgerWrites('settle:');
    expect(debits).toHaveLength(1);
    expect(refunds).toHaveLength(1);
    expect(refunds[0]!.refId).toBe(debits[0]!.refId);
    expect(settles).toHaveLength(0);
    // NG-523: a cut call writes no usage row (it would count against the monthly allowance) and leaves a trace alert.
    expect(cutUsageRows()).toHaveLength(0);
    expect(mockAlert.recordAlert).toHaveBeenCalledTimes(1);
    expect(mockAlert.recordAlert).toHaveBeenCalledWith(expect.objectContaining({ source: 'llm-call-cut', level: 'warn' }));
  });
});

describe('the cut trace is deduplicated per module, purpose and UTC hour (NG-534)', () => {
  it('the llm-call-cut alert carries dedupeKey llm-call-cut:<module>:<purpose>:<UTC hour> and no tenant id', async () => {
    // Only Date is faked, so the 400 ms limit still runs on real timers; the clock is pinned, so the hour is one value.
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-12-11T14:30:00Z'));
    try {
      vi.stubGlobal('fetch', trickleFetch(20));

      await generateCompletion({ ...baseOptions, deadlineAt: Date.now() + 400 }).catch(() => undefined);

      const call = mockAlert.recordAlert.mock.calls.find((c) => c[0]?.source === 'llm-call-cut');
      expect(call).toBeDefined();
      expect(call![0].dedupeKey).toBe('llm-call-cut:M2:concept_note_draft:2026-12-11T14');
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('behaviour on the fake clock: no caller deadline, the limit still applies (NG-510 Ö-5)', () => {
  it('a call with no deadline and a trickling answer is cut at LLM_CALL_TOTAL_MS (about 10 min), one refund, no settle', async () => {
    vi.useFakeTimers();
    try {
      fakeClockTimeoutSignal();
      vi.stubGlobal('fetch', trickleFetch(1000));
      const started = Date.now();

      // The time of the cut is read where the error lands, not after the clock is advanced.
      const pending = generateCompletion(baseOptions).then(
        () => null,
        (e: unknown) => ({ error: e, at: Date.now() }),
      );
      await vi.advanceTimersByTimeAsync(LLM_CALL_TOTAL_MS + 60_000);
      const { error, at } = (await pending) as { error: unknown; at: number };
      const elapsedMs = at - started;

      expect(error).toBeInstanceOf(Error);
      expect(elapsedMs).toBeGreaterThanOrEqual(LLM_CALL_TOTAL_MS);
      expect(elapsedMs).toBeLessThan(LLM_CALL_TOTAL_MS + 5_000);
      expect(ledgerWrites('refund:')).toHaveLength(1);
      expect(ledgerWrites('settle:')).toHaveLength(0);
      expect(cutUsageRows()).toHaveLength(0);
      expect(mockAlert.recordAlert).toHaveBeenCalledWith(expect.objectContaining({ source: 'llm-call-cut' }));
    } finally {
      vi.useRealTimers();
    }
  });

  it('a cut call whose trace alert fails: the refund still happens and the caller gets the provider error (NG-523)', async () => {
    mockAlert.recordAlert.mockRejectedValue(new Error('alert store down'));
    vi.stubGlobal('fetch', trickleFetch(20));

    const error = await generateCompletion({ ...baseOptions, deadlineAt: Date.now() + 400 }).catch((e: unknown) => e);

    expect(error).toBeInstanceOf(Error);
    expect((error as Error).message).not.toMatch(/alert/);
    expect(ledgerWrites('refund:')).toHaveLength(1);
    expect(cutUsageRows()).toHaveLength(0);
  });

  it('a retry that wakes after the limit ends at most LLM_RETRY_OVERSHOOT_MS late: no third attempt, one refund', async () => {
    vi.useFakeTimers();
    try {
      fakeClockTimeoutSignal();
      // Attempt 1 fails 100 ms before the limit; the 1 s backoff then wakes after it.
      const fetchMock = failingFetch(LLM_CALL_TOTAL_MS - 100);
      vi.stubGlobal('fetch', fetchMock);
      const started = Date.now();

      const pending = generateCompletion(baseOptions).then(
        () => null,
        (e: unknown) => ({ error: e, at: Date.now() }),
      );
      await vi.advanceTimersByTimeAsync(LLM_CALL_TOTAL_MS + LLM_RETRY_OVERSHOOT_MS + 60_000);
      const { error, at } = (await pending) as { error: unknown; at: number };
      const elapsedMs = at - started;

      expect(error).toBeInstanceOf(Error);
      expect(elapsedMs).toBeLessThanOrEqual(LLM_CALL_TOTAL_MS + LLM_RETRY_OVERSHOOT_MS);
      // The second attempt is made once the backoff ends; the signal has fired, so nothing after it.
      expect(fetchMock).toHaveBeenCalledTimes(2);
      expect(ledgerWrites('refund:')).toHaveLength(1);
      expect(ledgerWrites('settle:')).toHaveLength(0);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('the settle transaction bounds its lock wait before it takes the tenant lock (NG-510 Ö-1)', () => {
  it('lock_timeout is set to SETTLE_LOCK_WAIT_MS inside the settle transaction, ahead of the advisory lock', async () => {
    stubCompleteAnswer();
    const statements: string[] = [];
    mockPrisma.withTenant.mockImplementation(async (_t: string, cb: (tx: unknown) => Promise<unknown>) =>
      cb({
        aiUsageLog: mockPrisma.aiUsageLog,
        creditLedger: mockPrisma.creditLedger,
        $executeRaw: async (strings: TemplateStringsArray, ...values: unknown[]) => {
          statements.push(`${strings.join('?')} :: ${values.map(String).join(',')}`);
          return 0;
        },
      }),
    );

    await generateCompletion(baseOptions);

    const bound = statements.findIndex((s) => s.includes('lock_timeout') && s.includes(`${SETTLE_LOCK_WAIT_MS}ms`));
    expect(bound).toBeGreaterThanOrEqual(0);
    expect(statements[bound + 1]).toContain('pg_advisory_xact_lock');
  });

  it('the lock-wait limit is 4 min: below the 5 min tail the reconciler leaves for its writes', () => {
    expect(SETTLE_LOCK_WAIT_MS).toBe(4 * 60_000);
  });

  it('lockTenantCredits itself bounds the wait for every caller (M17/M18 included), ahead of the advisory lock', async () => {
    const statements: string[] = [];
    const tx = {
      $executeRaw: async (strings: TemplateStringsArray, ...values: unknown[]) => {
        statements.push(`${strings.join('?')} :: ${values.map(String).join(',')}`);
        return 0;
      },
    };

    await lockTenantCredits(tx as never, 't1');

    expect(statements).toHaveLength(2);
    expect(statements[0]).toContain('lock_timeout');
    expect(statements[0]).toContain(`${SETTLE_LOCK_WAIT_MS}ms`);
    expect(statements[1]).toContain('pg_advisory_xact_lock');
  });
});
