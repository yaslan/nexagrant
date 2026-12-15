import { z } from 'zod';
import { prisma } from '@/lib/db';
import { logger } from '@/lib/logger';
import { SediaAdapter, SEDIA_SOURCE, type SediaExactLookup, type SediaTopic } from '@/lib/adapters/sedia';
import { adapterOk, type AdapterResult, type BaseTopic } from '@/lib/adapters/schemas/common';
import { errorMessage } from '@/lib/errors';
import { findTopicByRef } from './topic-ref';

/**
 * NG-454 — resolve a call by its portal code: the stored `Topic` first, then SEDIA by **exact**
 * identifier, and store what SEDIA returns so the next visit (and the opportunity's G0 score, which
 * reads `Topic`) finds it.
 *
 * Before this, the call detail page asked SEDIA for the code as free text (`pageSize: 5`) and got
 * five CREA-* topics back, so a call the nightly K1 run had not stored answered 404, and the
 * "Proje Fırsatına Dönüştür" link that pointed there was dead.
 */

/** A portal topic code: two or more alphanumeric tokens joined by `-`, `_` or `.`. */
export const TOPIC_CODE_PATTERN = /^[A-Za-z0-9]+(?:[-_.][A-Za-z0-9]+)+$/;

/** URL/search-param input for a topic code (Zod, CLAUDE.md: validate every input). */
export const TopicCodeSchema = z.string().trim().min(3).max(200).regex(TOPIC_CODE_PATTERN);

/** The trimmed code, or null for anything that is not one (arrays, numbers, free text, paths). */
export function parseTopicCode(raw: unknown): string | null {
  const parsed = TopicCodeSchema.safeParse(raw);
  return parsed.success ? parsed.data : null;
}

export type TopicResolution =
  /** The topic is in `Topic` under this identifier (it was there, or was just stored). */
  | { kind: 'stored'; identifier: string }
  /** SEDIA has it but it could not be stored: shown from the live record. */
  | { kind: 'live'; topic: SediaTopic }
  | { kind: 'not_found' }
  /** SEDIA did not answer: the call may exist, so this is never reported as "not found". */
  | { kind: 'unavailable' };

export interface ResolveTopicDeps {
  /** The stored topic's identifier for this code (any case), or null. */
  findStored(code: string): Promise<string | null>;
  fetchExact(code: string): Promise<SediaExactLookup>;
  /** Idempotent upsert into Topic; false when the write failed. */
  store(topic: SediaTopic): Promise<boolean>;
}

/**
 * The production wiring. `store` goes through `syncK1Topics`, the one K1 writer (RawFetch, Programme,
 * Call, Topic upsert on `identifier`, change log): a second Topic writer would drift from it.
 * Imported lazily so the job module is not pulled into every importer of this file.
 */
export const defaultResolveTopicDeps: ResolveTopicDeps = {
  async findStored(code) {
    const topic = await findTopicByRef(prisma, code, { identifier: true });
    return topic?.identifier ?? null;
  },
  fetchExact(code) {
    return new SediaAdapter().findTopicByIdentifier(code);
  },
  async store(topic) {
    try {
      const { syncK1Topics } = await import('@/lib/jobs/tasks/k1-daily-calls');
      // Same widening as the K1 job (`k1DailyCallsTask`): a SEDIA topic's nullable typeOfAction is
      // stored as-is by the writer.
      const out = await syncK1Topics([adapterOk(SEDIA_SOURCE, [topic])] as AdapterResult<BaseTopic>[]);
      // The caller reads the row back; this only says whether the writer reported a failure.
      const failed = out.errors?.find((e) => e.identifier === topic.identifier);
      if (failed) logger.warn(`[resolveTopicByCode] could not store ${topic.identifier}: ${failed.message}`);
      return !failed;
    } catch (e) {
      logger.warn(`[resolveTopicByCode] could not store ${topic.identifier}: ${errorMessage(e)}`);
      return false;
    }
  },
};

export async function resolveTopicByCode(
  raw: string,
  deps: ResolveTopicDeps = defaultResolveTopicDeps,
): Promise<TopicResolution> {
  const code = parseTopicCode(raw);
  if (!code) return { kind: 'not_found' };

  const stored = await deps.findStored(code);
  if (stored) return { kind: 'stored', identifier: stored };

  const live = await deps.fetchExact(code);
  if (live.status === 'unavailable') return { kind: 'unavailable' };
  if (live.status === 'not_found') return { kind: 'not_found' };

  if (await deps.store(live.topic)) {
    const identifier = await deps.findStored(live.topic.identifier);
    if (identifier) return { kind: 'stored', identifier };
  }
  return { kind: 'live', topic: live.topic };
}
