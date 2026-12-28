import { NextRequest, NextResponse } from 'next/server';
import { z } from 'zod';
import { internalError } from '@/lib/api-error';
import {
  SediaAdapter,
  type SediaSearchOptions,
  type SediaSearchResult,
  type SediaTopic,
} from '@/lib/adapters/sedia';
import { parseTopicCode } from '@/lib/calls/resolve-topic';
import { pinExactFirst } from '@/lib/calls-relevance';
import { translateTopicsBatch } from '@/lib/translation';
import { requireTenantApi } from '@/lib/tenant';
import { ngGateResponse } from '@/lib/billing/nexagrant/route-gate';
import { logger } from '@/lib/logger';
import { UserWindowLimiter } from '@/lib/user-rate-limit';
import { SEDIA_PAGE_SIZE, SEDIA_RESULT_WINDOW, clampSearchText } from '@/lib/calls-paging';
import { cagrilarCache, cagrilarWalkCache, searchCacheKey, shareInFlight } from '@/lib/cagrilar-cache';
import type { TopicStatusCode } from '@/lib/call-display';
import { filterByEffectiveStatus, sediaStatusCodesFor, totalIsUpperBound } from '@/lib/calls-status-filter';
import { buildFullCallList, expectedPageRows, pageSlice, sediaReadIsWhole } from '@/lib/calls-full-list';
import { lookupTopicTrl, withTopicTrl } from '@/lib/calls-topic-trl';
import { acquireSediaWalkSlot } from '@/lib/sedia-walk-gate';
import type { TtlCache } from '@/lib/ttl-cache';

/**
 * Pages of one whole-list walk read at a time (NG-641 B1). Eleven pages one after another took about
 * 21 s live, past the 20 s budget; four at a time finish inside it, and the first page still goes first.
 */
const SEDIA_WALK_CONCURRENCY = 4;

/**
 * The largest page this route asks SEDIA for. Every title on the page is
 * translated, so an uncapped `limit` multiplied into thousands of outbound
 * calls per request (TASK-MUN66T2HM4A4E O-1).
 */
const CAGRILAR_MAX_PAGE_SIZE = 50;

/**
 * SEDIA pages a whole-list walk may read: the full result window, so a walk
 * never reads past what SEDIA will answer at all (NG-641).
 */
const SEDIA_WALK_MAX_PAGES = SEDIA_RESULT_WINDOW / SEDIA_PAGE_SIZE;

/**
 * The highest page number a caller may ask for (FO-42). One request reads one
 * SEDIA page, so this only bounds how deep a loop can walk, not how much work
 * a single request does.
 */
const CAGRILAR_MAX_PAGE_NUMBER = 1000;

/**
 * Plain digits only, no leading zero. `z.coerce.number()` would also take
 * " 2 ", "2.0", "1e1" and "0x2", so the same page could be asked for under
 * several spellings.
 */
const PageParamSchema = z
  .string()
  .regex(/^[1-9]\d{0,3}$/)
  .transform(Number)
  .pipe(z.number().max(CAGRILAR_MAX_PAGE_NUMBER));

/**
 * The call with this exact topic code, from SEDIA, or null when SEDIA has no such topic or did not
 * answer. Read only: it does not store the call (the nightly K1 job writes Topic, and this route
 * never does).
 */
async function exactTopicFor(code: string, signal: AbortSignal): Promise<SediaTopic | null> {
  const lookup = await new SediaAdapter().findTopicByIdentifier(code, { signal });
  return lookup.status === 'found' ? lookup.topic : null;
}

/**
 * Total time one search may take, SEDIA and translation together
 * (TASK-MUS7OVUMOJZP3). SEDIA had no timeout and translation queues behind a
 * process-wide limit, so the calls page could stay on "loading" for good. What
 * is left of the budget after SEDIA goes to translation; once it runs out the
 * topics go back in English with `translated: false` and `translationPartial: true`.
 */
export const CAGRILAR_BUDGET_MS = 20_000;

/**
 * Searches one user may run per minute (İNCELEME-75 D-3). The calls page asks
 * once per filter change, so a person does not come near it; a loop does.
 */
export const CAGRILAR_PER_USER_PER_MINUTE = 30;
const limiter = new UserWindowLimiter(CAGRILAR_PER_USER_PER_MINUTE);

/**
 * One SEDIA call, remembered when it came back whole. A page cut short by the
 * budget or carrying a SEDIA error is not stored: the next visitor would be
 * served the gap for ten minutes.
 *
 * "Whole" is the one rule sediaReadIsWhole (NG-641 I2): a read that stopped at an empty page, a bad
 * envelope or a failed page is served as partial and never stored.
 *
 * The shared call is bound to the budget only, never to the first caller's
 * request signal: a visitor who closes the page must not turn the call into a
 * 503 for the others waiting on it (FO-204 A-1).
 */
async function searchSediaAndRemember(
  cache: TtlCache<SediaSearchResult>,
  cacheKey: string,
  options: SediaSearchOptions,
  expectedRows: (read: SediaSearchResult) => number
) {
  const result = await new SediaAdapter().searchSedia(options);
  const aborted = options.signal?.aborted ?? false;
  if (!aborted && sediaReadIsWhole(result, expectedRows(result))) cache.set(cacheKey, result);
  return result;
}

/**
 * The whole walk for one filter, read a few pages at a time, and only while a walk slot is free
 * (NG-641 I3). A walk that cannot start before the budget ends answers with no pages, which the
 * caller turns into the 503 it gives for any SEDIA outage.
 */
async function walkSediaWhole(walkKey: string, options: SediaSearchOptions, budgetSignal: AbortSignal) {
  const slot = await acquireSediaWalkSlot(budgetSignal);
  if (!slot) {
    return {
      totalResults: 0,
      pageNumber: 1,
      pageSize: options.pageSize ?? SEDIA_PAGE_SIZE,
      topics: [],
      schemaDrift: [],
      errors: ['Walk not started: the request budget ran out while waiting for a SEDIA slot'],
      rowsRead: 0,
      duplicatesDropped: 0,
    } satisfies SediaSearchResult;
  }
  try {
    return await searchSediaAndRemember(
      cagrilarWalkCache,
      walkKey,
      { ...options, concurrency: SEDIA_WALK_CONCURRENCY },
      (read) => read.totalResults
    );
  } finally {
    slot.release();
  }
}

/** 503 for "not one SEDIA page came back" — a 200 with no topics would read as "no calls match". */
function sediaUnavailable() {
  logger.warn('[API /api/cagrilar] SEDIA returned no page');
  return internalError(
    {
      success: false,
      error: 'sedia_unavailable',
      message: 'The EU funding portal (SEDIA) did not answer in time. Please try again shortly.',
    },
    { status: 503, headers: { 'Retry-After': '30' } }
  );
}

export async function GET(request: NextRequest) {
  // Signed-in members only: the one consumer is the (app) calls page, and an
  // anonymous caller could otherwise spend SEDIA and translation quota at will.
  const tenant = await requireTenantApi();
  if (!tenant.ok) return tenant.response;

  // NG-250: the NexaGrant plan gate, before SEDIA or translation is spent.
  const ngRefused = await ngGateResponse(tenant.scope, 'search_calls', 'call_search');
  if (ngRefused) return ngRefused;

  const retryAfter = limiter.take(tenant.scope.userId);
  if (retryAfter !== null) {
    return NextResponse.json(
      { success: false, error: 'rate_limited' },
      { status: 429, headers: { 'Retry-After': String(retryAfter) } }
    );
  }

  // The budget and the client's own disconnect both cancel the outbound work.
  const budget = new AbortController();
  const budgetTimer = setTimeout(
    () => budget.abort(new DOMException('cagrilar budget exhausted', 'TimeoutError')),
    CAGRILAR_BUDGET_MS
  );
  const signal = AbortSignal.any([budget.signal, request.signal]);

  try {
    const { searchParams } = new URL(request.url);
    const text = clampSearchText(searchParams.get('q') || searchParams.get('text') || '***');
    const rawPage = searchParams.get('page');
    const pageParsed = rawPage === null ? { success: true as const, data: 1 } : PageParamSchema.safeParse(rawPage);
    if (!pageParsed.success) {
      return NextResponse.json({ success: false, error: 'invalid_page' }, { status: 400 });
    }
    const page = pageParsed.data;

    const rawPageSize = Number.parseInt(searchParams.get('limit') || searchParams.get('pageSize') || '20', 10);
    if (!Number.isFinite(rawPageSize)) {
      return NextResponse.json({ success: false, error: 'invalid_limit' }, { status: 400 });
    }
    const pageSize = Math.min(CAGRILAR_MAX_PAGE_SIZE, Math.max(1, rawPageSize));
    // A page past SEDIA's window is a 400, not a 200 the calls page would show as "0 results".
    if (page * pageSize > SEDIA_RESULT_WINDOW) {
      return NextResponse.json({ success: false, error: 'page_out_of_window' }, { status: 400 });
    }
    const lang = (searchParams.get('lang') || searchParams.get('locale') || 'tr').toLowerCase();

    // Status filter: 'OPEN', 'FORTHCOMING', 'CLOSED' or numeric codes ('31094501', '31094502', '31094503').
    // The requested statuses are the effective ones (a passed deadline is CLOSED); SEDIA is asked
    // for the codes that can produce them, and the rows are filtered below (NG-404 K2-2).
    const statusParam = searchParams.get('status');
    let requestedStatuses: TopicStatusCode[] = ['FORTHCOMING', 'OPEN']; // Default: Forthcoming and Open

    if (statusParam) {
      const mapped = new Set<TopicStatusCode>();
      for (const p of statusParam.split(',').map((s) => s.trim().toUpperCase())) {
        if (p === 'FORTHCOMING' || p === '31094501') mapped.add('FORTHCOMING');
        if (p === 'OPEN' || p === '31094502') mapped.add('OPEN');
        if (p === 'CLOSED' || p === '31094503') mapped.add('CLOSED');
      }
      if (mapped.size > 0) requestedStatuses = [...mapped];
    }
    const statuses = sediaStatusCodesFor(requestedStatuses);

    // Framework Programme filter
    const frameworkParam = searchParams.get('framework');
    let frameworkProgrammes: string[] = [];
    if (frameworkParam && frameworkParam !== 'ALL') {
      frameworkProgrammes = frameworkParam.split(',').map(f => f.trim());
    }

    // Type: '1' (grants), '2' (tenders)
    const typeParam = searchParams.get('type') || '1';
    const types = typeParam.split(',').map(t => t.trim());

    // A full topic code in the search text is looked up on its own, so the call shows on page 1
    // (NG-462 K-2). The exact lookup is one SEDIA call that is not cached.
    const exactCode = page === 1 ? parseTopicCode(text) : null;

    // The English SEDIA answer is what gets remembered; translation runs on every request below,
    // so a quota outage never leaves the list stuck in English.
    let rows: Array<SediaTopic & { status: TopicStatusCode }>;
    let totalResults: number;
    let totalIsUpper: boolean;
    let partial: boolean;
    let pageNumberOut: number;
    let pageSizeOut: number;

    if (!requestedStatuses.includes('CLOSED')) {
      // NG-641: the visitor sees every matching call, so the list is the whole SEDIA walk for this
      // filter, read once, deduplicated, filtered by effective status and only then cut into pages.
      // The total is the real count. A page change reuses the walk (cagrilarWalkCache).
      const walkKey = searchCacheKey({ text, page: 0, pageSize: 0, lang, statuses, frameworkProgrammes, types });
      const walk =
        cagrilarWalkCache.get(walkKey) ??
        (await shareInFlight(walkKey, () =>
          walkSediaWhole(
            walkKey,
            {
              text,
              pageSize: SEDIA_PAGE_SIZE,
              startPage: 1,
              maxPages: SEDIA_WALK_MAX_PAGES,
              statuses,
              frameworkProgrammes,
              types,
              languages: [lang, 'en'],
              signal: budget.signal,
            },
            budget.signal
          )
        ));

      if (walk.topics.length === 0 && walk.errors.length > 0) return sediaUnavailable();

      // A walk is whole only when it holds every row SEDIA counted and no page failed (NG-641 I1, I2).
      // A partial walk is served with partial=true and is never remembered: its count is not exact,
      // and the calls page says the list is incomplete.
      partial = !sediaReadIsWhole(walk, walk.totalResults);
      let list = buildFullCallList(walk.topics, requestedStatuses, new Date());

      if (exactCode) {
        const exact = await exactTopicFor(exactCode, signal);
        const exactInStatus = exact ? filterByEffectiveStatus([exact], requestedStatuses, new Date())[0] ?? null : null;
        list = pinExactFirst(list, exactInStatus, Number.POSITIVE_INFINITY);
      }

      rows = pageSlice(list, page, pageSize);
      totalResults = list.length;
      totalIsUpper = partial;
      pageNumberOut = page;
      pageSizeOut = pageSize;
    } else {
      // CLOSED lists more than SEDIA's window allows to be walked, so they keep the one-page
      // SEDIA call the calls page has always used, with the status filter applied to that page.
      const cacheKey = searchCacheKey({ text, page, pageSize, lang, statuses, frameworkProgrammes, types });
      const result =
        cagrilarCache.get(cacheKey) ??
        (await shareInFlight(cacheKey, () =>
          searchSediaAndRemember(
            cagrilarCache,
            cacheKey,
            {
              text,
              pageSize,
              startPage: page,
              maxPages: 1, // One SEDIA call per request: the page the caller asked for
              statuses,
              frameworkProgrammes,
              types,
              languages: [lang, 'en'],
              signal: budget.signal,
            },
            (read) => expectedPageRows(read.totalResults, page, pageSize)
          )
        ));

      if (result.topics.length === 0 && result.errors.length > 0) return sediaUnavailable();

      // Keep only the rows whose effective status (a passed deadline reads CLOSED) was asked for.
      // The total stays SEDIA's count, which is an upper bound whenever a row can be dropped.
      rows = filterByEffectiveStatus(result.topics, requestedStatuses, new Date());
      if (exactCode) {
        const exact = await exactTopicFor(exactCode, signal);
        const exactInStatus = exact ? filterByEffectiveStatus([exact], requestedStatuses, new Date())[0] ?? null : null;
        rows = pinExactFirst(rows, exactInStatus, CAGRILAR_MAX_PAGE_SIZE);
      }

      // The same rule as the walk: a page that came back short or with drift is partial (NG-641 I2).
      partial = !sediaReadIsWhole(result, expectedPageRows(result.totalResults, page, pageSize));
      totalResults = result.totalResults;
      totalIsUpper = totalIsUpperBound(requestedStatuses);
      pageNumberOut = result.pageNumber;
      pageSizeOut = result.pageSize;
    }

    let processedTopics = rows;
    let translated = false;
    let translationPartial = false;

    // If requested language is Turkish, translate titles & descriptions to Turkish,
    // within what is left of the budget. A text the service could not translate, or
    // one kept English by a cost cap, stays in its original English; the texts that
    // did translate are kept (NG-486 B3). `translationPartial` tells the page to show
    // the "devamı İngilizce" note. A cancelled batch is not applied at all.
    // Texts that were translated before come from translation.ts's cache.
    if (lang === 'tr' && processedTopics.length > 0) {
      // Until a batch answers, the list is not known to be Turkish, so the note is shown.
      translationPartial = true;
      if (!signal.aborted) {
        const batch = await translateTopicsBatch(processedTopics, 'tr', signal);
        if (!signal.aborted) {
          const cutByCap = batch.overBudget > 0;
          processedTopics = batch.items;
          translated = batch.untranslated === 0 && !cutByCap;
          translationPartial = !translated;
        }
      }
    }

    // No database write here. This route used to upsert the first ten topics
    // into the shared Topic table on every request, so any anonymous caller
    // could make the platform write (TASK-MUN66T2HM4A4E O-1). Topic rows are the
    // nightly k1-daily-calls job's job (src/lib/jobs/tasks/k1-daily-calls.ts,
    // cron 02:00); a live search only reads SEDIA.

    // NG-46: the hand-entered `Topic.trl` beside each SEDIA topic (null = not
    // known, shown as "unknown" on the calls page). A read, never a write;
    // bound to the budget (an abort answers "unknown" at once).
    const trlByIdentifier = await lookupTopicTrl(
      tenant.scope.tenantId,
      processedTopics.map((t) => t.identifier),
      signal
    );

    return NextResponse.json({
      success: true,
      totalResults,
      totalIsUpperBound: totalIsUpper,
      partial,
      pageNumber: pageNumberOut,
      pageSize: pageSizeOut,
      topics: withTopicTrl(processedTopics, trlByIdentifier),
      translated,
      translationPartial,
    });
  } catch (error) {
    // If the client aborted the request (closed page, cancelled, etc), the signal fires and
    // any pending work (e.g., SEDIA fetch or translation) throws AbortError. This is expected,
    // not a server error — return gracefully instead of logging as "internal error".
    if (error instanceof DOMException && error.name === 'AbortError') {
      // The client is already gone; 503 won't reach them, but do not leave unhandled exceptions.
      return internalError(
        { success: false, error: 'client_aborted' },
        { status: 503 }
      );
    }
    // Other errors are unexpected.
    logger.error('[API /api/cagrilar] Internal error:', error);
    return internalError({ success: false, error: 'internal_error' });
  } finally {
    clearTimeout(budgetTimer);
  }
}
