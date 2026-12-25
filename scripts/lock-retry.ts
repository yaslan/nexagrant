/** NG-617: measurement attempts before a persistent lock timeout is reported as a red failure. */
export const LOCK_RETRY_ATTEMPTS = 10;
/** NG-620: pause between attempts. No lock is held or waited for in it, so a DDL and its queue drain. */
export const LOCK_RETRY_PAUSE_MS = 2_000;
const LOCK_NOT_AVAILABLE = '55P03';

export const isLockTimeout = (e: unknown): boolean => (e as { code?: string } | null)?.code === LOCK_NOT_AVAILABLE;

/**
 * NG-617: runs one shared-snapshot measurement of check-rls-live.ts. Every query of the attempt, the
 * owner's counts included, must sit inside the attempt's try, so that its finally rolls both
 * connections back; a helper that turns errors into text must rethrow a lock timeout. Only a lock
 * timeout (55P03) is retried: the attempt is rolled back by its own finally, the partial results it
 * added are dropped, and the measurement starts again from a fresh snapshot. Every other error, and
 * every isolation failure, is never retried; a failure found by an attempt that completes stays in
 * the result. If every attempt times out the probe is red with that reason: no silent pass, no hidden
 * violation. Here, outside the script, so tests/lock-retry.test.ts can hold each rule (NG-620).
 */
export async function retryLockTimeouts(
  label: string,
  out: { failures: string[]; checks: string[] },
  attempt: () => Promise<void>,
  lockTimeout: string,
  pause: (ms: number) => Promise<unknown> = (ms) => new Promise((r) => setTimeout(r, ms))
): Promise<void> {
  for (let n = 1; ; n += 1) {
    const failuresBefore = out.failures.length;
    const checksBefore = out.checks.length;
    try {
      await attempt();
      return;
    } catch (e) {
      if (!isLockTimeout(e)) throw e;
      out.failures.length = failuresBefore;
      out.checks.length = checksBefore;
      if (n >= LOCK_RETRY_ATTEMPTS) {
        out.failures.push(
          `${label}: ${LOCK_RETRY_ATTEMPTS} denemenin hepsinde kilit bekleme zaman aşımı (${lockTimeout}, eşzamanlı DDL) — ölçüm tamamlanamadı, izolasyon KANITLANMADI.`
        );
        return;
      }
      console.log(`   ⚠ ${label}: kilit bekleme zaman aşımı (deneme ${n}/${LOCK_RETRY_ATTEMPTS}) — snapshot kapatıldı, ölçüm baştan alınıyor`);
      await pause(LOCK_RETRY_PAUSE_MS);
    }
  }
}
