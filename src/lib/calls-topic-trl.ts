import { withTenant } from '@/lib/db';
import { logger } from '@/lib/logger';

/**
 * NG-46 — the stored `Topic.trl` of the topics on one live SEDIA page.
 *
 * SEDIA publishes no TRL (src/lib/adapters/sedia.ts), so the calls page reads
 * the hand-entered value from the shared Topic table by identifier. One query,
 * at most one page of identifiers (the route caps a page at 50).
 *
 * Fails soft: a lookup error leaves every TRL unknown (null) and logs a warning.
 * The list is the SEDIA answer; a missing TRL must not turn it into a 500. An
 * unknown TRL is shown as "unknown", never as a number.
 *
 * Bound to the caller's `signal` (the route budget, NG-46 K3-1): when it fires
 * before the read is back (e.g. the pool is full and the transaction waits),
 * the answer is "every TRL unknown" at once instead of a reply held past the
 * budget. The read itself is left to finish or fail on its own.
 */
export async function lookupTopicTrl(
  tenantId: string,
  identifiers: readonly string[],
  signal?: AbortSignal
): Promise<Map<string, number | null>> {
  const wanted = [...new Set(identifiers.filter((id) => id.length > 0))];
  if (wanted.length === 0 || signal?.aborted) return new Map();
  const read = readTopicTrl(tenantId, wanted);
  if (!signal) return read;

  let onAbort: (() => void) | undefined;
  const aborted = new Promise<Map<string, number | null>>((resolve) => {
    onAbort = () => resolve(new Map());
    signal.addEventListener('abort', onAbort, { once: true });
  });
  try {
    return await Promise.race([read, aborted]);
  } finally {
    if (onAbort) signal.removeEventListener('abort', onAbort);
  }
}

async function readTopicTrl(tenantId: string, wanted: string[]): Promise<Map<string, number | null>> {
  const out = new Map<string, number | null>();
  try {
    const rows = await withTenant(tenantId, (tx) =>
      tx.topic.findMany({ where: { identifier: { in: wanted } }, select: { identifier: true, trl: true } })
    );
    for (const row of rows) out.set(row.identifier, row.trl);
  } catch (error) {
    logger.warn('[calls-topic-trl] Topic.trl lookup failed; TRL shown as unknown', {
      error: error instanceof Error ? error.message : String(error),
    });
  }
  return out;
}

/** Each topic with `trl` added: the stored value, or null when none is known. */
export function withTopicTrl<T extends { identifier: string }>(
  topics: readonly T[],
  trlByIdentifier: ReadonlyMap<string, number | null>
): Array<T & { trl: number | null }> {
  return topics.map((topic) => ({ ...topic, trl: trlByIdentifier.get(topic.identifier) ?? null }));
}
