import { logger } from '../logger';
import { dedupeDeadlineStages, pickNextDeadline } from '../call-deadline-stages';
import { brusselsDeadlineToIso } from '../call-deadline-time';
import { SEDIA_PAGE_SIZE } from '../calls-paging';
import { createAdapterAlert, reportSchemaDrift } from './alerts';
import {
  isRetryableFetchError,
  UpstreamHttpError,
  withFetchRetry,
  type FetchRetryOptions,
} from './fetch-retry';
import {
  type AdapterResult,
  adapterError,
  adapterOk,
  computeAgeInDays,
  type Deadline,
  detectLumpSum,
  detectMultipleCutOff,
  detectTwoStage,
  type Eligibility,
  errorMessage,
  inferEligibilityFromText,
  OPEN_ELIGIBILITY,
  parseMinimumConsortium,
  stripHtml,
} from './schemas/common';
import {
  mapSediaStatus,
  SEDIA_STATUS_CODES,
  SediaBudgetOverviewSchema,
  SediaRawResultSchema,
  SediaSearchEnvelopeSchema,
  SediaTopicSchema,
  type SediaTopic,
} from './schemas/sedia';

export { createAdapterAlert, reportSchemaDrift };
export {
  SediaTopicSchema,
  SediaRawResultSchema,
  SediaSearchEnvelopeSchema,
  SEDIA_STATUS_CODES,
  mapSediaStatus,
};
export type { SediaTopic };

export const SEDIA_SOURCE = 'sedia';

/**
 * Longest one search page may take, body included. The search fetch had no
 * timeout, so one stalled page held its caller (the calls page, the nightly
 * job) for as long as the socket stayed open (TASK-MUS7OVUMOJZP3).
 */
export const SEDIA_TIMEOUT_MS = 10_000;

/**
 * Pages the nightly K1 run reads: 1 300 topics (bugün ~1 065). A larger SEDIA total is reported as
 * an incomplete list, never cut silently (NG-641).
 */
export const K1_SEDIA_MAX_PAGES = 13;

/** Longest the K1 SEDIA walk may take, retries included (NG-641 §6). */
export const K1_SEDIA_TOTAL_BUDGET_MS = 15 * 60_000;

/**
 * Sort sent with every search. Without one SEDIA answers the same query in a
 * different order from one request to the next, so page 2 of one request and
 * page 3 of the next could repeat or skip topics (FO-42). `identifier` is a
 * field SEDIA honours (checked live: ASC gave the same 1012 rows in the same
 * order on two full walks; `reference` and unsorted did not). It is not unique:
 * one topic can appear twice, so a tie of two rows is still possible.
 */
export const SEDIA_STABLE_SORT = { field: 'identifier', order: 'ASC' } as const;

/** Identifier of one raw SEDIA row (`metadata.identifier[0]`), or null when SEDIA sends none. */
function rawIdentifier(item: unknown): string | null {
  const meta = rawMetadata(item);
  const value = meta?.identifier;
  const first = Array.isArray(value) ? value[0] : value;
  return typeof first === 'string' && first !== '' ? first : null;
}

/** `metadata` of one raw SEDIA row, when it is an object. */
function rawMetadata(item: unknown): Record<string, unknown> | null {
  if (typeof item !== 'object' || item === null) return null;
  const meta = (item as { metadata?: unknown }).metadata;
  return typeof meta === 'object' && meta !== null ? (meta as Record<string, unknown>) : null;
}

/**
 * SEDIA's `esDA_IngestDate` of one raw row as epoch ms, or null. SEDIA writes the offset without a
 * colon (`+0200`), which `Date.parse` may not read, so it is turned into `+02:00` first.
 */
function rawIngestedAt(item: unknown): number | null {
  const value = rawMetadata(item)?.esDA_IngestDate;
  const first = Array.isArray(value) ? value[0] : value;
  if (typeof first !== 'string') return null;
  const t = Date.parse(first.replace(/([+-]\d{2})(\d{2})$/, '$1:$2'));
  return Number.isNaN(t) ? null : t;
}

/**
 * One raw row per identifier (NG-647). SEDIA can hold two copies of one topic: a 2022 copy and the
 * copy the portal shows, ingested later. The copy ingested last wins, wherever the copies sit in the
 * walk (`searchSedia` calls this once over all pages). A dated copy beats an undated one; two copies
 * with the same date, or two undated ones, keep the later row (the order the walk read them in, which
 * is page order). Rows without an identifier and the order of the kept rows are left as they were.
 */
export function pickFreshestRows(items: readonly unknown[]): unknown[] {
  const winner = new Map<string, number>();
  items.forEach((item, index) => {
    const id = rawIdentifier(item);
    if (id === null) return;
    const prev = winner.get(id);
    if (prev === undefined) {
      winner.set(id, index);
      return;
    }
    const before = rawIngestedAt(items[prev]);
    const after = rawIngestedAt(item);
    const takeNew = before === null ? true : after !== null && after >= before;
    if (takeNew) winner.set(id, index);
  });
  const keep = new Set(winner.values());
  return items.filter((item, index) => rawIdentifier(item) === null || keep.has(index));
}

/** `attempts` and `backoffMs` apply to each page; without them a page is tried once. */
export interface SediaSearchOptions extends Pick<FetchRetryOptions, 'attempts' | 'backoffMs'> {
  text?: string;
  pageSize?: number;
  maxPages?: number;
  /** First SEDIA page to read; the pages run from here for `maxPages`. Defaults to 1. */
  startPage?: number;
  statuses?: string[];
  /**
   * Exact topic identifiers (`terms` on `identifier`; case-sensitive on SEDIA's side). A code sent as
   * free `text` is split into tokens and matches unrelated topics (NG-454), so a lookup by code goes
   * through here, via {@link SediaAdapter.findTopicByIdentifier}.
   */
  identifiers?: string[];
  frameworkProgrammes?: string[];
  types?: string[];
  languages?: string[];
  /**
   * Fetch `topicDetails/<id>.json` for topics whose description is missing from
   * the search payload. Off by default: the search response already carries
   * `descriptionByte` and `topicConditions`, so enrichment would add one blocking
   * HTTP round-trip per topic (≈1000 per daily run) for almost no extra data.
   */
  enrichFromTopicDetails?: boolean;
  /** Hard cap on enrichment round-trips, even when enabled. */
  maxDetailFetches?: number;
  /** Per-page timeout; defaults to {@link SEDIA_TIMEOUT_MS}. */
  timeoutMs?: number;
  /**
   * Pages after the first read at most this many at a time (NG-641 B1). The first page still goes
   * first, since its total sets how many pages there are. The default 1 reads one page after another.
   */
  concurrency?: number;
  /**
   * The caller's own deadline or cancellation. Once it fires, the page in
   * flight is abandoned and no further page is asked for.
   */
  signal?: AbortSignal;
}

/**
 * Outcome of {@link SediaAdapter.findTopicByIdentifier}. `unavailable` (SEDIA did not answer) is kept
 * apart from `not_found` (SEDIA answered, no such topic), so a caller never tells a user that a call
 * does not exist because the portal was down.
 */
export type SediaExactLookup =
  | { status: 'found'; topic: SediaTopic }
  | { status: 'not_found' }
  | { status: 'unavailable'; reason: string };

/**
 * How long an exact-code answer (`found` or `not_found`) is reused. A call page is opened many times
 * a day and every visit used to send SEDIA the same request (NG-454 bulgu 2). `unavailable` is never
 * kept: the next visit must be able to get the answer.
 */
export const SEDIA_EXACT_CACHE_TTL_MS = 10 * 60_000;

/** Upper bound on remembered codes; the oldest entry goes first. */
const SEDIA_EXACT_CACHE_MAX = 500;

interface CachedExactLookup {
  expiresAt: number;
  answer: Promise<SediaExactLookup>;
}

/** Keyed by the upper-case code: SEDIA's answer does not depend on the case the caller typed. */
const exactLookupCache = new Map<string, CachedExactLookup>();

/** Forgets every remembered exact-code answer. Tests use it to start from an empty cache. */
export function resetSediaExactLookupCache(): void {
  exactLookupCache.clear();
}

export interface SediaSearchResult {
  totalResults: number;
  pageNumber: number;
  pageSize: number;
  topics: SediaTopic[];
  /** Upstream shape problems seen while parsing — empty means the API matched. */
  schemaDrift: string[];
  /** Transport/parse errors that stopped pagination early. */
  errors: string[];
  /**
   * Raw rows read across the pages, before a duplicate identifier is settled (NG-647 B-1). A read is
   * whole when this holds every row SEDIA counted, so one topic listed twice is not a gap.
   */
  rowsRead: number;
  /** Duplicate copies left out because a fresher copy of the same identifier was read (NG-647 B-3). */
  duplicatesDropped: number;
}

function firstOf(value: unknown): string | undefined {
  if (Array.isArray(value)) {
    const v = value[0];
    return typeof v === 'string' ? v : v === undefined || v === null ? undefined : String(v);
  }
  if (typeof value === 'string') return value;
  return undefined;
}

function toArray(value: unknown): string[] {
  if (Array.isArray(value)) return value.filter((v): v is string => typeof v === 'string');
  if (typeof value === 'string') return [value];
  return [];
}

function toIsoDate(raw: string | undefined | null): string | null {
  if (!raw) return null;
  const d = new Date(raw);
  return Number.isNaN(d.getTime()) ? null : d.toISOString();
}

export class SediaAdapter {
  private baseUrl = 'https://api.tech.ec.europa.eu/search-api/prod/rest/search';
  private apiKey = 'SEDIA';

  /**
   * Optional per-topic enrichment. Kept for topics the search payload leaves
   * empty; callers must opt in via `enrichFromTopicDetails`.
   */
  private async fetchTopicDetails(
    identifier: string
  ): Promise<{ description?: string; eligibility?: Eligibility } | null> {
    try {
      const url = `https://ec.europa.eu/info/funding-tenders/opportunities/data/topicDetails/${identifier.toLowerCase()}.json`;
      const response = await fetch(url, { signal: AbortSignal.timeout(5000) });
      if (!response.ok) return null;

      const data = (await response.json()) as Record<string, unknown>;
      const details: { description?: string; eligibility?: Eligibility } = {};

      if (typeof data.description === 'string') {
        details.description = stripHtml(data.description);
      }
      if (data.eligibility) {
        const eligText = stripHtml(String(data.eligibility));
        details.eligibility = inferEligibilityFromText(eligText) ?? {
          ...OPEN_ELIGIBILITY,
          notes: eligText,
        };
      }

      return details;
    } catch {
      return null;
    }
  }

  /**
   * Normalize one raw search result. Pure — no I/O — so it is unit-testable
   * against a captured payload.
   */
  normalizeResult(item: Record<string, unknown>, now: Date = new Date()): SediaTopic {
    const meta = (item.metadata ?? {}) as Record<string, unknown>;

    const identifier =
      firstOf(meta.identifier) ??
      firstOf(meta.REFERENCE) ??
      (typeof item.reference === 'string' ? item.reference : undefined) ??
      'UNKNOWN-ID';
    const title =
      firstOf(meta.title) ??
      (typeof item.summary === 'string' ? item.summary : undefined) ??
      'Untitled Topic';

    const status = mapSediaStatus(firstOf(meta.status));
    // A field the payload does not publish stays null: the screen says "unknown", never a default (K1-2).
    const typeOfAction = firstOf(meta.typesOfAction) ?? null;
    const frameworkProgramme =
      firstOf(meta.frameworkProgramme) ?? firstOf(meta.programmeDivision) ?? null;
    const callIdentifier =
      firstOf(meta.callIdentifier) ?? identifier.split('-').slice(0, 3).join('-');
    const callTitle = firstOf(meta.callTitle) ?? '';
    const destination = firstOf(meta.destination);
    const sourceUrl =
      firstOf(meta.url) ??
      `https://ec.europa.eu/info/funding-tenders/opportunities/portal/screen/opportunities/topic-details/${identifier}`;

    const deadlines: Deadline[] = [];
    let plannedOpeningDate = toIsoDate(firstOf(meta.plannedOpeningDate) ?? firstOf(meta.startDate));
    let budgetPerProjectCents: number | undefined;
    let isTwoStage = detectTwoStage(firstOf(meta.deadlineModel));
    let isMultipleCutOff = detectMultipleCutOff(firstOf(meta.deadlineModel));

    // budgetOverview carries the authoritative deadline dates (17:00 Brussels),
    // the deadline model and the per-year budget.
    const budgetRaw = firstOf(meta.budgetOverview);
    if (budgetRaw) {
      try {
        const parsed = SediaBudgetOverviewSchema.safeParse(JSON.parse(budgetRaw));
        if (parsed.success) {
          for (const actions of Object.values(parsed.data.budgetTopicActionMap ?? {})) {
            for (const act of actions) {
              if (detectTwoStage(act.deadlineModel)) isTwoStage = true;
              if (detectMultipleCutOff(act.deadlineModel)) isMultipleCutOff = true;
              if (act.plannedOpeningDate && !plannedOpeningDate) {
                plannedOpeningDate = toIsoDate(act.plannedOpeningDate);
              }
              for (const [idx, dStr] of (act.deadlineDates ?? []).entries()) {
                const at = brusselsDeadlineToIso(dStr);
                if (at) deadlines.push({ stage: idx + 1, at, tz: 'Europe/Brussels' });
              }
              const budgets = Object.values(act.budgetYearMap ?? {}).map(
                (v) => parseFloat(String(v)) || 0
              );
              const maxBudget = budgets.length > 0 ? Math.max(...budgets) : 0;
              if (maxBudget > 0) budgetPerProjectCents = Math.round(maxBudget * 100);
            }
          }
        }
      } catch {
        // A malformed budgetOverview must not drop the whole topic.
      }
    }

    if (deadlines.length === 0) {
      for (const [idx, dStr] of toArray(meta.deadlineDate).entries()) {
        const at = brusselsDeadlineToIso(dStr);
        if (at) deadlines.push({ stage: idx + 1, at, tz: 'Europe/Brussels' });
      }
    }

    // SEDIA repeats the same date once per budget action; one date is one stage row.
    // The two-stage flag comes only from the deadline model, never from the number of rows.
    const stages = dedupeDeadlineStages(deadlines);
    // NG-641: a multiple cut-off call stays open until its next round is past (pickNextDeadline).
    const nextDeadlineAt = pickNextDeadline(stages, isMultipleCutOff, now);

    // The search payload already ships the topic description and the eligibility
    // conditions as HTML — no per-topic round-trip needed.
    const description =
      stripHtml(firstOf(meta.descriptionByte)) ||
      (typeof item.summary === 'string' ? item.summary : '') ||
      undefined;
    const conditions = stripHtml(firstOf(meta.topicConditions));

    const isLumpSum = detectLumpSum(title, typeOfAction, firstOf(meta.typeOfMGAs), conditions);

    const eligibility: Eligibility = {
      ...(inferEligibilityFromText(`${title} ${typeOfAction ?? ''} ${conditions} ${description ?? ''}`) ??
        OPEN_ELIGIBILITY),
      // NG-52: the call's minimum consortium, read from the conditions text only.
      ...parseMinimumConsortium(conditions),
    };

    const raw = {
      identifier,
      title,
      status,
      typeOfAction,
      frameworkProgramme,
      callIdentifier,
      callTitle,
      isLumpSum,
      isTwoStage,
      budgetPerProjectCents,
      deadlines: stages,
      nextDeadlineAt,
      plannedOpeningDate,
      ageInDays: computeAgeInDays(plannedOpeningDate, now),
      eligibility,
      destination,
      keywords: toArray(meta.keywords),
      description,
      sourceUrl,
    };

    const parsed = SediaTopicSchema.safeParse(raw);
    return parsed.success ? parsed.data : (raw as SediaTopic);
  }

  async searchSedia(options: SediaSearchOptions = {}): Promise<SediaSearchResult> {
    const {
      text = '***',
      pageSize = 100,
      maxPages = 10,
      startPage = 1,
      statuses = [SEDIA_STATUS_CODES.FORTHCOMING, SEDIA_STATUS_CODES.OPEN],
      identifiers = [],
      frameworkProgrammes = [],
      types = ['1'],
      languages = ['en'],
      enrichFromTopicDetails = false,
      maxDetailFetches = 25,
      timeoutMs = SEDIA_TIMEOUT_MS,
      concurrency = 1,
      attempts,
      backoffMs,
      signal,
    } = options;

    const queryText = text.trim() || '***';
    const mustConditions: Record<string, unknown>[] = [];

    if (types.length > 0) mustConditions.push({ terms: { type: types } });
    if (statuses.length > 0) mustConditions.push({ terms: { status: statuses } });
    if (identifiers.length > 0) mustConditions.push({ terms: { identifier: identifiers } });
    if (frameworkProgrammes.length > 0) {
      mustConditions.push({ terms: { frameworkProgramme: frameworkProgrammes } });
    }

    const queryObj = { bool: { must: mustConditions } };
    const encodedText = encodeURIComponent(queryText);

    const topics: SediaTopic[] = [];
    const schemaDrift: string[] = [];
    const errors: string[] = [];
    const now = new Date();
    let totalResults = 0;
    let detailFetches = 0;
    let duplicatesDropped = 0;

    interface PageRead {
      rawResults: unknown[];
      /** Undefined when the envelope did not match: the total is then unknown. */
      totalResults?: number;
      drift: string[];
    }
    /** `retryable` is false for a permanent 4xx: asking the same page again gets the same refusal (NG-644). */
    type Outcome = { ok: true; read: PageRead } | { ok: false; message: string; retryable: boolean };

    // One SEDIA page over HTTP, with retries and the envelope check. Throws on a transport or parse failure.
    const fetchPage = async (pageNumber: number, pageSignal: AbortSignal | undefined): Promise<PageRead> => {
      const searchUrl = `${this.baseUrl}?apiKey=${this.apiKey}&text=${encodedText}&pageSize=${pageSize}&pageNumber=${pageNumber}`;
      const formData = new FormData();
      formData.append(
        'query',
        new Blob([JSON.stringify(queryObj)], { type: 'application/json' }),
        'query.json'
      );
      formData.append(
        'sort',
        new Blob([JSON.stringify(SEDIA_STABLE_SORT)], { type: 'application/json' }),
        'sort.json'
      );
      formData.append(
        'languages',
        new Blob([JSON.stringify(languages)], { type: 'application/json' }),
        'languages.json'
      );

      // A timeout ends up in the caller's catch like any other transport error: the pages already
      // read are kept. The timeout is per try, so a retried page gets its full time again.
      const data = await withFetchRetry(
        `SediaAdapter page ${pageNumber}`,
        async (): Promise<unknown> => {
          const pageTimeout = AbortSignal.timeout(timeoutMs);
          const response = await fetch(searchUrl, {
            method: 'POST',
            body: formData,
            signal: pageSignal ? AbortSignal.any([pageTimeout, pageSignal]) : pageTimeout,
          });
          if (!response.ok) throw new UpstreamHttpError(response.status, response.statusText);
          return response.json();
        },
        { attempts, backoffMs },
        pageSignal
      );

      // Envelope check — a failure here is a real API contract change.
      const envelope = SediaSearchEnvelopeSchema.safeParse(data);
      const drift: string[] = [];
      if (!envelope.success) {
        drift.push(
          `search envelope changed on page ${pageNumber}: ${envelope.error.issues
            .slice(0, 3)
            .map((i) => `${i.path.join('.') || '(root)'} ${i.message}`)
            .join('; ')}`
        );
      }

      const rawResults: unknown[] = envelope.success
        ? envelope.data.results
        : Array.isArray((data as { results?: unknown })?.results)
          ? ((data as { results: unknown[] }).results)
          : [];

      return {
        rawResults,
        totalResults: envelope.success ? envelope.data.totalResults : undefined,
        drift,
      };
    };

    // One page, never throws: a failure comes back as the message the caller records.
    const readOne = async (pageNumber: number, pageSignal: AbortSignal | undefined): Promise<Outcome> => {
      if (pageSignal?.aborted) {
        return {
          ok: false,
          message: `Page ${pageNumber} not fetched: ${errorMessage(pageSignal.reason)}`,
          retryable: false,
        };
      }
      logger.info(`[SediaAdapter] Fetching page ${pageNumber}/${maxPages}, size=${pageSize}`);
      try {
        return { ok: true, read: await fetchPage(pageNumber, pageSignal) };
      } catch (e) {
        logger.error(`[SediaAdapter] Error on page ${pageNumber}:`, e);
        return {
          ok: false,
          message: `Page ${pageNumber} fetch error: ${errorMessage(e)}`,
          retryable: isRetryableFetchError(e),
        };
      }
    };

    // Raw rows of the walk, in page order. They are turned into topics only after the last page, so a
    // duplicate identifier is settled across all pages, not within one (NG-647).
    const collected: unknown[] = [];

    // Takes one page's rows in page order. Returns false when the walk stops here (an empty page).
    const takePage = (pageNumber: number, read: PageRead): boolean => {
      schemaDrift.push(...read.drift);
      // The total is the same on every page, so the first page read supplies it.
      // With a startPage above 1 that is not page 1 (FO-42).
      if (pageNumber === startPage && read.totalResults !== undefined) {
        totalResults = read.totalResults;
      }

      if (read.rawResults.length === 0) {
        logger.info(`[SediaAdapter] No results on page ${pageNumber}, stopping pagination`);
        return false;
      }
      collected.push(...read.rawResults);
      return true;
    };

    // One settled raw row → one topic. Normalize errors are recorded, not thrown. A row that fails the
    // shape check never gets here: it was recorded as drift before the duplicates were settled.
    const takeRow = async (item: unknown): Promise<void> => {
      const shape = SediaRawResultSchema.safeParse(item);
      if (!shape.success) return;

      try {
        const topic = this.normalizeResult(shape.data as Record<string, unknown>, now);

        if (enrichFromTopicDetails && !topic.description && detailFetches < maxDetailFetches) {
          detailFetches++;
          const details = await this.fetchTopicDetails(topic.identifier);
          if (details?.description) topic.description = details.description;
          if (details?.eligibility?.restricted && !topic.eligibility.restricted) {
            topic.eligibility = details.eligibility;
          }
        }

        topics.push(topic);
      } catch (itemErr) {
        errors.push(`Topic normalize error: ${errorMessage(itemErr)}`);
      }
    };

    const first = await readOne(startPage, signal);
    if (!first.ok) {
      errors.push(first.message);
    } else if (takePage(startPage, first.read) && maxPages > 1) {
      if (concurrency <= 1) {
        // Sequential (K1): one page after another until an empty page, an error or maxPages.
        for (let pageNumber = startPage + 1; pageNumber < startPage + maxPages; pageNumber++) {
          const outcome = await readOne(pageNumber, signal);
          if (!outcome.ok) {
            errors.push(outcome.message);
            break;
          }
          if (!takePage(pageNumber, outcome.read)) break;
        }
      } else {
        // Parallel (the calls route's whole walk, NG-641 B1, B3). The first page's total says how many pages
        // exist, so the rest are asked for `concurrency` at a time. Results are still taken in page order,
        // so a topic listed twice keeps the same winner as the sequential walk.
        // A failed page is asked once more while the caller's signal (the request budget) allows it. A page
        // that still fails is recorded under its own number and skipped; the readable pages around it are
        // kept. Nothing in flight is cancelled by a failure: only the caller's signal stops a request.
        const knownPages =
          first.read.totalResults === undefined ? 0 : Math.ceil(first.read.totalResults / pageSize);
        const lastPage = Math.min(startPage + maxPages - 1, startPage + knownPages - 1);
        const pages: number[] = [];
        for (let pageNumber = startPage + 1; pageNumber <= lastPage; pageNumber++) pages.push(pageNumber);

        const outcomes = new Map<number, Outcome>();
        let next = 0;
        const worker = async (): Promise<void> => {
          while (next < pages.length) {
            const pageNumber = pages[next++]!;
            let outcome = await readOne(pageNumber, signal);
            // A permanent 4xx is not asked again (NG-644); 408, 429 and 5xx / network errors are.
            if (!outcome.ok && outcome.retryable && !signal?.aborted) {
              outcome = await readOne(pageNumber, signal);
            }
            outcomes.set(pageNumber, outcome);
          }
        };
        await Promise.all(Array.from({ length: Math.min(concurrency, pages.length) }, worker));

        for (const pageNumber of pages) {
          const outcome = outcomes.get(pageNumber);
          if (!outcome) {
            errors.push(`Page ${pageNumber} not fetched`);
            continue;
          }
          if (!outcome.ok) {
            errors.push(outcome.message);
            continue;
          }
          // An empty page is the end of the results: nothing after it is taken.
          if (!takePage(pageNumber, outcome.read)) break;
        }
      }
    }

    // A row that fails the shape check is recorded as drift and left out BEFORE a duplicate is settled,
    // so a broken newest copy cannot hide an older valid copy of the same topic (NG-647 B-2).
    const valid: unknown[] = [];
    for (const item of collected) {
      const shape = SediaRawResultSchema.safeParse(item);
      if (!shape.success) {
        schemaDrift.push(
          `result missing required metadata: ${shape.error.issues
            .slice(0, 2)
            .map((i) => i.path.join('.'))
            .join(', ')}`
        );
        continue;
      }
      valid.push(item);
    }

    // Settled once, over every page: a topic that SEDIA sent twice keeps its freshest valid copy (NG-647).
    const settled = pickFreshestRows(valid);
    duplicatesDropped = valid.length - settled.length;
    for (const item of settled) {
      await takeRow(item);
    }

    if (errors.length > 0) {
      logger.warn(`[SediaAdapter] ${errors.length} errors during fetch`, {
        firstErrors: errors.slice(0, 3),
      });
    }

    logger.info(
      `[SediaAdapter] Total fetched: ${topics.length} topics from start page ${startPage}; ` +
        `${duplicatesDropped} duplicate copie(s) dropped in favour of the freshest copy`
    );

    return {
      totalResults,
      pageNumber: startPage,
      pageSize,
      topics,
      schemaDrift,
      errors,
      rowsRead: collected.length,
      duplicatesDropped,
    };
  }

  /**
   * One topic by its portal code, exact match (NG-454).
   *
   * The call detail page used to send the code as free text with `pageSize: 5`. SEDIA tokenises it,
   * and with the stable `identifier ASC` sort the first five of 892 hits were CREA-* topics, so the
   * topic itself was never among them (measured live 2026-12-06 for HORIZON-CL2-2027-01-HERITAGE-03;
   * a `terms.identifier` query returned exactly that one topic). No status filter: a closed call
   * still resolves. SEDIA's terms match is case-sensitive, so the portal's upper-case spelling is
   * sent alongside the code as given. Never throws.
   */
  async findTopicByIdentifier(
    identifier: string,
    options: Pick<SediaSearchOptions, 'timeoutMs' | 'signal'> = {}
  ): Promise<SediaExactLookup> {
    const code = identifier.trim();
    if (!code) return { status: 'not_found' };
    // A caller that brings its own signal may abort its lookup; that abort must not reach other
    // visits through a shared answer, so such a lookup is never cached or shared.
    if (options.signal) return this.lookupExactIdentifier(code, options);

    const key = code.toUpperCase();
    const now = Date.now();
    const remembered = exactLookupCache.get(key);
    if (remembered && remembered.expiresAt > now) return remembered.answer;

    // Set before the first await, so visits that arrive while SEDIA is still answering share it.
    const answer = this.lookupExactIdentifier(code, options);
    if (!remembered && exactLookupCache.size >= SEDIA_EXACT_CACHE_MAX) {
      const oldest = exactLookupCache.keys().next().value;
      if (oldest !== undefined) exactLookupCache.delete(oldest);
    }
    exactLookupCache.set(key, { expiresAt: now + SEDIA_EXACT_CACHE_TTL_MS, answer });
    void answer.then((outcome) => {
      if (outcome.status === 'unavailable' && exactLookupCache.get(key)?.answer === answer) {
        exactLookupCache.delete(key);
      }
    });
    return answer;
  }

  private async lookupExactIdentifier(
    code: string,
    options: Pick<SediaSearchOptions, 'timeoutMs' | 'signal'>
  ): Promise<SediaExactLookup> {
    const spellings = [...new Set([code, code.toUpperCase()])];
    try {
      const result = await this.searchSedia({
        ...options,
        text: `"${code}"`,
        identifiers: spellings,
        statuses: [],
        pageSize: 5,
        maxPages: 1,
      });
      await reportSchemaDrift(SEDIA_SOURCE, result.schemaDrift);
      const wanted = code.toUpperCase();
      const topic = result.topics.find((t) => t.identifier.toUpperCase() === wanted);
      if (topic) return { status: 'found', topic };
      if (result.errors.length > 0) {
        return { status: 'unavailable', reason: result.errors[0] ?? 'SEDIA error' };
      }
      return { status: 'not_found' };
    } catch (e) {
      return { status: 'unavailable', reason: errorMessage(e) };
    }
  }

  /** Back-compatible plain list. Never throws; an empty array means "nothing usable". */
  async fetchTopics(options: SediaSearchOptions = {}): Promise<SediaTopic[]> {
    const result = await this.fetchSediaTopics(options);
    return result.topics;
  }

  /**
   * Primary K1 entry point. Reports status, drift and a reason instead of throwing,
   * so a dead SEDIA never takes the daily job down with it.
   */
  async fetchSediaTopics(options: SediaSearchOptions = {}): Promise<AdapterResult<SediaTopic>> {
    const pageSize = options.pageSize ?? SEDIA_PAGE_SIZE;
    const maxPages = options.maxPages ?? K1_SEDIA_MAX_PAGES;
    try {
      // The whole walk, retries included, has one deadline (NG-641); a caller's own signal still applies.
      const walkSignal = AbortSignal.timeout(K1_SEDIA_TOTAL_BUDGET_MS);
      const result = await this.searchSedia({
        ...options,
        pageSize,
        maxPages,
        signal: options.signal ? AbortSignal.any([walkSignal, options.signal]) : walkSignal,
      });

      await reportSchemaDrift(SEDIA_SOURCE, result.schemaDrift);

      // NG-641: a list that is not whole is never reported as ok. A page that failed, the walk's
      // deadline, or more topics than the pages read all make it incomplete.
      const readLimit = pageSize * maxPages;
      const incomplete =
        result.errors[0] ??
        (result.totalResults > readLimit
          ? `SEDIA lists ${result.totalResults} topics; only ${readLimit} were read`
          : null);

      // Nothing came back and the walk failed → a source failure, as before.
      if (incomplete !== null && result.topics.length === 0) {
        return adapterError<SediaTopic>(SEDIA_SOURCE, incomplete, result.schemaDrift);
      }

      // Topics read before the cut are kept (the job writes what came back), but the source is
      // `error`: its alert stays open and resolveAlerts does not run for it (NG-641).
      if (incomplete !== null) {
        return {
          status: 'error',
          source: SEDIA_SOURCE,
          topics: result.topics,
          topicsProcessed: result.topics.length,
          reason: `SEDIA list incomplete: ${incomplete}`,
          schemaDrift: result.schemaDrift,
        };
      }

      return adapterOk(SEDIA_SOURCE, result.topics, result.schemaDrift);
    } catch (e) {
      const reason = errorMessage(e);
      logger.error('[SediaAdapter] fetchSediaTopics failed:', e);
      // The fetch-failure text changes between attempts against the same dead
      // endpoint; that the fetch is failing does not.
      await createAdapterAlert(
        SEDIA_SOURCE,
        'error',
        `SEDIA fetch failed: ${reason}`,
        undefined,
        `${SEDIA_SOURCE}:fetch-failed`
      );
      return adapterError<SediaTopic>(SEDIA_SOURCE, reason);
    }
  }
}
