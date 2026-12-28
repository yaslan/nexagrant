/**
 * Retry for the K1 source fetches (NG-639). One slow or failing answer at 02:00 used to cost the
 * whole day's calls of that source and leave an alert open; the nightly job now tries again,
 * waiting longer each time, before it reports the source as failed.
 *
 * Interactive callers (the calls page) do not pass `attempts` and keep their single, short try.
 */
import { logger } from '../logger';
import { errorMessage } from './schemas/common';

export interface FetchRetryOptions {
  /** Tries in total, the first one included. Default 1: no retry. */
  attempts?: number;
  /** Wait before try 2, 3, …; the last value repeats. */
  backoffMs?: readonly number[];
  /** Longest one try may take, body included. */
  timeoutMs?: number;
}

/** What the nightly K1 job and `pnpm jobs:k1` fetch with. */
export const K1_FETCH_RETRY = {
  attempts: 3,
  backoffMs: [5_000, 20_000],
  timeoutMs: 30_000,
} as const satisfies FetchRetryOptions;

/** Longest one K1 page may take when the caller names no timeout. */
export const SOURCE_FETCH_TIMEOUT_MS = 30_000;

/** The source answered, but not with a 2xx. */
export class UpstreamHttpError extends Error {
  constructor(
    readonly status: number,
    statusText: string
  ) {
    super(`HTTP ${status}: ${statusText}`);
    this.name = 'UpstreamHttpError';
  }
}

/**
 * A 4xx is our request being refused and will be refused again; 408 and 429 ask for another try.
 * A network or timeout error (not an HTTP answer) is retryable.
 */
export function isRetryableFetchError(error: unknown): boolean {
  if (!(error instanceof UpstreamHttpError)) return true;
  return error.status >= 500 || error.status === 408 || error.status === 429;
}

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/** Runs `run` until it succeeds or the tries are used up, then throws the last error. */
export async function withFetchRetry<T>(
  label: string,
  run: () => Promise<T>,
  { attempts = 1, backoffMs = [] }: FetchRetryOptions = {},
  signal?: AbortSignal
): Promise<T> {
  for (let attempt = 1; ; attempt++) {
    try {
      return await run();
    } catch (error) {
      if (attempt >= attempts || signal?.aborted || !isRetryableFetchError(error)) throw error;
      const wait = backoffMs[Math.min(attempt, backoffMs.length) - 1] ?? 0;
      logger.warn(`[${label}] try ${attempt}/${attempts} failed, next in ${wait} ms: ${errorMessage(error)}`);
      await sleep(wait);
    }
  }
}
