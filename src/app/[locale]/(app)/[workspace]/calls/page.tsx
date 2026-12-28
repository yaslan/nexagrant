'use client';

import React, { useState, useEffect, useMemo, useRef } from 'react';
import Link from 'next/link';
import { usePathname, useSearchParams } from 'next/navigation';
import { useTranslations } from 'next-intl';
import { ngRefusalCodeOf, type NgRefusalCode } from '@/lib/billing/nexagrant/codes';
import { useActionErrorText } from '@/lib/hooks/use-action-error-text';
import { SEDIA_RESULT_WINDOW, CALLS_SEARCH_MAX_LENGTH, clampSearchText, hasNextPage, lastReachablePage } from '@/lib/calls-paging';
import { budgetDisplay, effectiveTopicStatus } from '@/lib/call-display';
import { sortByRelevance } from '@/lib/calls-relevance';
import { isEmptyPageWithMoreAhead } from '@/lib/calls-status-filter';
import { deadlineDisplay } from '@/lib/deadline-display';
import { dedupeDeadlineStages } from '@/lib/call-deadline-stages';
import { getWorkspaceRoute } from '@/lib/routes';

interface SediaTopic {
  identifier: string;
  title: string;
  status: 'FORTHCOMING' | 'OPEN' | 'CLOSED';
  /** null when the source does not publish it: shown as "unknown", never a default (NG-13 K1-2). */
  typeOfAction?: string | null;
  frameworkProgramme?: string | null;
  callIdentifier?: string;
  callTitle?: string;
  isLumpSum?: boolean;
  isTwoStage?: boolean;
  /** NG-46: stored `Topic.trl` (1..9); null/absent = not known. */
  trl?: number | null;
  budgetPerProjectCents?: number;
  numProjects?: number;
  deadlines?: Array<{ stage: number; at: string; tz: string }>;
  nextDeadlineAt?: string | null;
  plannedOpeningDate?: string | null;
  eligibility?: {
    restricted?: string | null;
    countriesExcluded?: string[];
    notes?: string;
  };
  keywords?: string[];
  description?: string;
  sourceUrl?: string;
}

const FRAMEWORK_PROGRAMMES = [
  { id: 'ALL', labelKey: 'all' },
  { id: '43108390', labelKey: 'horizon' },
  { id: '43152860', labelKey: 'digitalEurope' },
  { id: '43353764', labelKey: 'erasmusPlus' },
  { id: '43252434', labelKey: 'life' },
  { id: '43353744', labelKey: 'edf' },
  { id: '43353724', labelKey: 'cef' },
] as const;

const DEFAULT_STATUSES = ['OPEN', 'FORTHCOMING'];
const STATUS_VALUES = ['OPEN', 'FORTHCOMING', 'CLOSED'];

/** Rows per request. The route's default `limit` is 20 too, so the pager and the window agree. */
const CALLS_PAGE_SIZE = 20;
/** The last page a request can ask for: one more would be past SEDIA's window (route `page_out_of_window`). */
const MAX_CALLS_PAGE = Math.floor(SEDIA_RESULT_WINDOW / CALLS_PAGE_SIZE);
/** The route's own page rule (`PageParamSchema`): plain digits, no leading zero. */
const PAGE_PARAM = /^[1-9]\d{0,3}$/;

/**
 * Filter state lives in the URL (NG-12): `q`, `framework`, `status`, `type`, `page`. A param that
 * is missing or not a known value falls back to the default, so a hand-edited URL cannot break
 * the page. An empty status list (`status=`, or only unknown codes) means the default statuses,
 * because the list cannot be sent with no status at all (the last box cannot be unticked).
 */
function parseFilters(params: URLSearchParams) {
  const frameworkRaw = params.get('framework');
  const statusRaw = params.get('status') ?? '';
  const statusValues = [
    ...new Set(
      statusRaw
        .split(',')
        .map((s) => s.trim().toUpperCase())
        .filter((s) => STATUS_VALUES.includes(s)),
    ),
  ];
  const pageRaw = params.get('page') ?? '';
  return {
    search: clampSearchText(params.get('q') ?? ''),
    framework: FRAMEWORK_PROGRAMMES.some((p) => p.id === frameworkRaw) ? (frameworkRaw as string) : 'ALL',
    statuses: statusValues.length > 0 ? statusValues : DEFAULT_STATUSES,
    callType: (params.get('type') === '2' ? '2' : '1') as '1' | '2',
    page: PAGE_PARAM.test(pageRaw) && Number(pageRaw) <= MAX_CALLS_PAGE ? Number(pageRaw) : 1,
  };
}

/**
 * Longest the list waits for `/api/cagrilar`. The route gives up on its own after
 * CAGRILAR_BUDGET_MS (20 s); this is the backstop for a server that never answers.
 */
const CALLS_CLIENT_TIMEOUT_MS = 30_000;

/**
 * Why the last `/api/cagrilar` request returned no list. Each kind has its own sentence:
 * a 429 is "you searched too often" and a 400 is "the request was malformed", not "the EU portal did not answer",
 * which is what the single `loadFailed` text used to say for all of them (TASK-MUSBZX8ROL52A).
 */
type LoadFailure =
  | { kind: 'sediaUnavailable' } // 503: SEDIA did not answer within the route's budget
  | { kind: 'rateLimited'; seconds: number } // 429: the per-user search limit, with Retry-After
  | { kind: 'badRequest' } // 400: the route rejected a parameter (invalid_limit)
  | { kind: 'pageOutOfWindow' } // 400 page_out_of_window: the page is past SEDIA's first 10 000 hits
  | { kind: 'network' } // fetch threw: offline, or no answer within CALLS_CLIENT_TIMEOUT_MS
  | { kind: 'ngGate'; code: NgRefusalCode } // 403 from the NexaGrant plan gate (NG-250)
  | { kind: 'unexpected' }; // any other status, or a 200 that is not a list

/** Seconds from a Retry-After header; the limiter's one-minute window when it is missing. */
function retryAfterSeconds(header: string | null): number {
  const seconds = Number.parseInt(header ?? '', 10);
  return Number.isFinite(seconds) && seconds > 0 ? seconds : 60;
}

function failureFromResponse(res: Response, error: unknown, body: unknown = null): LoadFailure {
  switch (res.status) {
    case 503:
      return { kind: 'sediaUnavailable' };
    case 429:
      return { kind: 'rateLimited', seconds: retryAfterSeconds(res.headers.get('Retry-After')) };
    case 400:
      // Not a bad filter: the filters are fine, only the page is too deep to read.
      return error === 'page_out_of_window' ? { kind: 'pageOutOfWindow' } : { kind: 'badRequest' };
    case 403: {
      const code = ngRefusalCodeOf(body);
      return code ? { kind: 'ngGate', code } : { kind: 'unexpected' };
    }
    default:
      return { kind: 'unexpected' };
  }
}

export default function CallsPage({
  params,
}: {
  params?: Promise<{ locale?: string; workspace?: string }>;
}) {
  const resolvedParams = params ? React.use(params) : { locale: 'tr', workspace: 'default' };
  const locale = resolvedParams.locale || 'tr';
  const workspace = resolvedParams.workspace || 'default';
  const isTr = locale === 'tr';
  const t = useTranslations('callsPage');
  const tNg = useTranslations('ngGate');
  // The "unknown" label lives with the call detail strings (callDetails.unknownValue).
  const tDetails = useTranslations('callDetails');

  // Initial filters come from the URL once; after that the state is the source and the URL follows it.
  const searchParams = useSearchParams();
  const pathname = usePathname();
  const [initial] = useState(() => parseFilters(new URLSearchParams(searchParams.toString())));

  const [search, setSearch] = useState(initial.search);
  const [debouncedSearch, setDebouncedSearch] = useState(initial.search);
  const [framework, setFramework] = useState(initial.framework);
  const [statuses, setStatuses] = useState<string[]>(initial.statuses);
  const [callType, setCallType] = useState<'1' | '2'>(initial.callType); // 1 = Grant, 2 = Tender
  const [page, setPage] = useState(initial.page);
  const [limit, setLimit] = useState(CALLS_PAGE_SIZE);

  const [topics, setTopics] = useState<SediaTopic[]>([]);
  const [totalResults, setTotalResults] = useState(0);
  // True when `totalResults` is SEDIA's count and some of its rows may be dropped by the deadline
  // filter, so it is a ceiling, not the number of calls shown (NG-404 K2-2).
  const [totalIsUpperBound, setTotalIsUpperBound] = useState(false);
  // NG-641 B2: the list is missing SEDIA pages (the route's `partial`). Its count is then only what was
  // read, so the page says the list is incomplete instead of "at most N" or an exact total.
  const [listPartial, setListPartial] = useState(false);
  // NG-486 B1: some texts of the list stayed English (quota, length limit, timeout), so the
  // page shows the "devamı İngilizce" note. Set with the rows, like the list itself.
  const [translationPartial, setTranslationPartial] = useState(false);
  // Set with the rows, after the await: why the list for `loadedQuery` could not be fetched,
  // or null when it was. It also drives the SEDIA badge, so the badge reports the last real
  // request instead of being green by default; no separate health probe is made.
  const [loadFailure, setLoadFailure] = useState<LoadFailure | null>(null);
  const loadFailed = loadFailure !== null;
  // The badge speaks for SEDIA, so only a failure to reach it turns the badge red (NG-639). A plan,
  // role or module refusal and our own 4xx never asked SEDIA; they get a neutral badge.
  const sediaState = !loadFailure
    ? 'live'
    : loadFailure.kind === 'sediaUnavailable' || loadFailure.kind === 'network'
      ? 'failed'
      : loadFailure.kind === 'ngGate'
        ? 'refused'
        : 'notShown';
  const [savingSearch, setSavingSearch] = useState(false);
  const [savedSearchMessage, setSavedSearchMessage] = useState<string | null>(null);
  const [savedSearchError, setSavedSearchError] = useState<string | null>(null);
  const errorText = useActionErrorText();
  const [selectedTopic, setSelectedTopic] = useState<SediaTopic | null>(null);

  interface SavedSearchEntry {
    id: string;
    name: string;
    notify: boolean;
    createdAt: string;
  }
  const [savedSearches, setSavedSearches] = useState<SavedSearchEntry[]>([]);
  const [savedSearchesLoaded, setSavedSearchesLoaded] = useState(false);

  type SortField = 'status' | 'title' | 'action' | 'budget' | 'deadline' | 'relevance';
  type SortOrder = 'asc' | 'desc';

  const [sortField, setSortField] = useState<SortField>('deadline');
  const [sortOrder, setSortOrder] = useState<SortOrder>('asc');
  // False until the user picks a column or relevance. While it is false and a search text is set,
  // the rows are ranked by relevance (NG-462); a picked sort stays until "relevance" is chosen again.
  const [sortTouched, setSortTouched] = useState(false);
  const activeSort: SortField = !sortTouched && debouncedSearch.trim() !== '' ? 'relevance' : sortField;

  const handleSort = (field: SortField) => {
    if (field === 'relevance') {
      // Back to relevance: the same as a fresh search, so the default rule applies again.
      setSortTouched(false);
      return;
    }
    setSortTouched(true);
    if (sortField === field) {
      setSortOrder((prev) => (prev === 'asc' ? 'desc' : 'asc'));
    } else {
      setSortField(field);
      setSortOrder(field === 'budget' ? 'desc' : 'asc');
    }
  };

  // A passed deadline reads as closed even when the stored status still says OPEN (NG-404).
  // Defined before `sortedTopics`, which calls it during render.
  const statusOf = (call: SediaTopic) =>
    effectiveTopicStatus(
      { status: call.status, nextDeadlineAt: call.nextDeadlineAt ? new Date(call.nextDeadlineAt) : null },
      new Date(),
    );

  const sortedTopics = React.useMemo(() => {
    if (activeSort === 'relevance') {
      return sortByRelevance(topics, debouncedSearch, (call) => ({
        identifier: call.identifier,
        callIdentifier: call.callIdentifier,
        title: call.title,
        description: call.description,
      }));
    }
    return [...topics].sort((a, b) => {
      let comparison = 0;

      if (sortField === 'deadline') {
        const getTime = (d?: string | null) => {
          if (!d) return Infinity;
          const t = new Date(d).getTime();
          return isNaN(t) ? Infinity : t;
        };
        comparison = getTime(a.nextDeadlineAt) - getTime(b.nextDeadlineAt);
      } else if (sortField === 'title') {
        comparison = (a.title || '').localeCompare(b.title || '');
      } else if (sortField === 'status') {
        const statusMap: Record<string, number> = { OPEN: 1, FORTHCOMING: 2, CLOSED: 3 };
        // The status the row shows (a passed deadline is CLOSED), not the stored one (NG-404 K2-2).
        comparison = (statusMap[statusOf(a)] || 4) - (statusMap[statusOf(b)] || 4);
      } else if (sortField === 'action') {
        comparison = (a.typeOfAction || '').localeCompare(b.typeOfAction || '');
      } else if (sortField === 'budget') {
        comparison = (a.budgetPerProjectCents || 0) - (b.budgetPerProjectCents || 0);
      }

      return sortOrder === 'asc' ? comparison : -comparison;
    });
  }, [topics, sortField, sortOrder, activeSort, debouncedSearch]);

  const renderSortIcon = (field: SortField) => {
    if (sortField !== field) {
      return <span className="text-muted/40 text-[10px] ml-1">↕</span>;
    }
    return (
      <span className="text-accent text-xs font-bold ml-1">
        {sortOrder === 'asc' ? '↑' : '↓'}
      </span>
    );
  };

  // Debounce search input. A new search goes back to page 1; the value the page started with
  // from the URL does not, so a `?page=` link keeps its page.
  const lastSearchRef = useRef(initial.search);
  useEffect(() => {
    const handler = setTimeout(() => {
      const text = clampSearchText(search);
      setDebouncedSearch(text);
      if (text.trim() !== lastSearchRef.current.trim()) setPage(1);
      lastSearchRef.current = text;
    }, 400);
    return () => clearTimeout(handler);
  }, [search]);

  // Mirror the filters into the URL, so a reload or a shared link shows the same list.
  // replaceState, not router.push: a filter change must not add history entries or re-render the route.
  useEffect(() => {
    const params = new URLSearchParams();
    if (debouncedSearch.trim()) params.set('q', debouncedSearch.trim());
    if (framework !== 'ALL') params.set('framework', framework);
    if (statuses.join(',') !== DEFAULT_STATUSES.join(',')) params.set('status', statuses.join(','));
    if (callType !== '1') params.set('type', callType);
    if (page > 1) params.set('page', String(page));
    const qs = params.toString();
    window.history.replaceState(window.history.state, '', qs ? `${pathname}?${qs}` : pathname);
  }, [debouncedSearch, framework, statuses, callType, page, pathname]);

  // The query string doubles as the identity of the request the list is currently showing.
  const query = useMemo(() => {
    const queryParams = new URLSearchParams();
    if (debouncedSearch.trim()) queryParams.set('q', debouncedSearch.trim());
    if (framework !== 'ALL') queryParams.set('framework', framework);
    if (statuses.length > 0) queryParams.set('status', statuses.join(','));
    queryParams.set('type', callType);
    queryParams.set('lang', locale);
    queryParams.set('page', page.toString());
    queryParams.set('limit', limit.toString());
    return queryParams.toString();
  }, [debouncedSearch, framework, statuses, callType, locale, page, limit]);

  const [loadedQuery, setLoadedQuery] = useState<string | null>(null);

  // Derived, not stored: whatever is on screen was fetched for `loadedQuery`, so the list is
  // stale exactly while that differs from the query the current filters describe. The old
  // `loading` flag had to be raised synchronously inside the effect to say the same thing,
  // which is the cascading render React 19 flags.
  const loading = loadedQuery !== query;

  // Fetch calls from live SEDIA API route. Nothing here is server-rendered, so the request
  // has to start from an effect — but every setState happens after an await, and a response
  // that lands after the filters moved on is dropped instead of overwriting a newer list.
  //
  // A superseded request is aborted, so the server stops spending SEDIA and translation
  // quota on it. The route answers within its own budget (CAGRILAR_BUDGET_MS); the
  // client timeout only covers a server that never answers at all, so "loading" always
  // ends — in rows, "no results" or an error (TASK-MUS7OVUMOJZP3).
  useEffect(() => {
    let cancelled = false;
    const controller = new AbortController();
    const timeoutId = setTimeout(() => controller.abort(), CALLS_CLIENT_TIMEOUT_MS);

    void (async () => {
      try {
        const res = await fetch(`/api/cagrilar?${query}`, { signal: controller.signal });
        // The status decides the failure, not the body: a proxy's HTML 502 has no JSON to read.
        // A 400 is ours, and its error code tells a bad filter from a page past the window.
        const data =
          res.ok || res.status === 400 || res.status === 403 ? await res.json().catch(() => null) : null;
        if (cancelled) return;

        if (res.ok && data?.success) {
          setTopics(data.topics || []);
          setTotalResults(data.totalResults || 0);
          setTotalIsUpperBound(data.totalIsUpperBound === true);
          setListPartial(data.partial === true);
          setTranslationPartial(data.translationPartial === true);
          setLoadFailure(null);
          // A page past the last one that has rows (a filter that shrank the list, or a `?page=`
          // that is inside the window but past the total) moves to the last page. The query for
          // this answer is still current (a superseded one returned above), so `page` is its page.
          const lastPage = lastReachablePage(data.totalResults || 0, CALLS_PAGE_SIZE);
          setPage((p) => Math.min(p, lastPage));
        } else {
          setTopics([]);
          setTotalResults(0);
          setTranslationPartial(false);
          setLoadFailure(res.ok ? { kind: 'unexpected' } : failureFromResponse(res, data?.error, data));
        }
      } catch (err) {
        if (cancelled) return;
        console.error('Failed to fetch calls:', err);
        setTopics([]);
        setTotalResults(0);
        setLoadFailure({ kind: 'network' });
      } finally {
        clearTimeout(timeoutId);
        if (!cancelled) setLoadedQuery(query);
      }
    })();

    return () => {
      cancelled = true;
      clearTimeout(timeoutId);
      controller.abort();
    };
  }, [query]);

  // The last ticked status box stays ticked: an empty list would drop `status` from the request.
  const toggleStatus = (st: string) => {
    if (statuses.includes(st) && statuses.length === 1) return;
    setPage(1);
    setStatuses((prev) =>
      prev.includes(st) ? prev.filter((s) => s !== st) : [...prev, st]
    );
  };

  const loadSavedSearches = React.useCallback(async () => {
    try {
      const res = await fetch('/api/saved-searches');
      const data = await res.json();
      if (res.ok && data.success) {
        setSavedSearches(data.searches || []);
      }
    } catch (err) {
      console.error('Failed to load saved searches:', err);
    } finally {
      setSavedSearchesLoaded(true);
    }
  }, []);

  useEffect(() => {
    let cancelled = false;
    void (async () => {
      await loadSavedSearches();
      if (cancelled) return;
    })();
    return () => {
      cancelled = true;
    };
  }, [loadSavedSearches]);

  const handleSaveSearch = async () => {
    setSavingSearch(true);
    setSavedSearchError(null);
    try {
      const res = await fetch('/api/saved-searches', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          name: debouncedSearch.trim() || t('allSearchesFallback'),
          filters: {
            q: debouncedSearch.trim() || undefined,
            status: statuses.length > 0 ? statuses : undefined,
          },
          notify: true,
        }),
      });
      const data = await res.json();
      if (!res.ok || !data.success) {
        throw Object.assign(new Error(data.error || 'save failed'), { code: data.code });
      }
      setSavedSearchMessage(t('savedSearchMessage', { query: debouncedSearch || t('allSearchesFallback') }));
      setTimeout(() => setSavedSearchMessage(null), 5000);
      await loadSavedSearches();
    } catch (err) {
      console.error('Failed to save search:', err);
      // A 403 PILOT_EXPIRED says so instead of "try again" (İNCELEME-24 B-2).
      setSavedSearchError(errorText(err, t('saveSearchError')));
      setTimeout(() => setSavedSearchError(null), 5000);
    } finally {
      setSavingSearch(false);
    }
  };

  const handleDeleteSavedSearch = async (id: string) => {
    try {
      const res = await fetch(`/api/saved-searches/${id}`, { method: 'DELETE' });
      const data = await res.json();
      if (!res.ok || !data.success) {
        throw Object.assign(new Error(data.error || 'delete failed'), { code: data.code });
      }
      setSavedSearches((prev) => prev.filter((s) => s.id !== id));
    } catch (err) {
      console.error('Failed to delete saved search:', err);
      setSavedSearchError(errorText(err, t('saveSearchError')));
      setTimeout(() => setSavedSearchError(null), 5000);
    }
  };

  const handleToggleNotify = async (id: string, notify: boolean) => {
    setSavedSearches((prev) => prev.map((s) => (s.id === id ? { ...s, notify } : s)));
    try {
      const res = await fetch(`/api/saved-searches/${id}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ notify }),
      });
      const data = await res.json();
      if (!res.ok || !data.success) {
        throw Object.assign(new Error(data.error || 'update failed'), { code: data.code });
      }
    } catch (err) {
      console.error('Failed to update saved search:', err);
      setSavedSearches((prev) => prev.map((s) => (s.id === id ? { ...s, notify: !notify } : s)));
      setSavedSearchError(errorText(err, t('saveSearchError')));
      setTimeout(() => setSavedSearchError(null), 5000);
    }
  };

  // SEDIA counts every hit but serves only the first SEDIA_RESULT_WINDOW, so the pager ends
  // where the route would start answering 400 page_out_of_window.
  const totalPages = lastReachablePage(totalResults, limit);
  const pastWindow = totalResults > SEDIA_RESULT_WINDOW;
  const canGoNext = hasNextPage(page, totalResults, limit);
  // The page had SEDIA rows but the deadline filter removed them all, and "Next" can still go on
  // (NG-404 PR#486-K1). Same `totalPages` the pager uses, so the hint and the button agree.
  const emptyPageWithMoreAhead = !loading && !loadFailed && isEmptyPageWithMoreAhead({
    visibleRows: topics.length,
    totalResults,
    totalIsUpperBound,
    hasNextPage: canGoNext,
  });

  const intlLocale = isTr ? 'tr-TR' : 'en-US';
  // A missing or zero budget is "unknown", not "0 EUR" (NG-404; same rule as the public list).
  const formatBudget = (cents?: number) => {
    if (cents === undefined || cents === null || !Number.isFinite(cents)) return t('budgetUnknown');
    const budget = budgetDisplay(BigInt(Math.trunc(cents)), 'EUR', intlLocale);
    return budget.known ? budget.text : t('budgetUnknown');
  };
  // Deadline in the reader's own clock and in Brussels time (CLAUDE.md rule 10).
  const formatDeadline = (dateStr?: string | null) => {
    const d = deadlineDisplay(dateStr, intlLocale);
    if (!d.known) return t('notSpecified');
    return `${d.local} · ${t('brusselsTime')}: ${d.brussels}`;
  };
  // SEDIA sends the programme as a numeric code (43108390); show its name when it is one we know.
  const programmeName = (code?: string | null) => {
    if (!code) return null;
    const known = FRAMEWORK_PROGRAMMES.find((p) => p.id !== 'ALL' && p.id === code);
    return known ? t(`framework.${known.labelKey}`) : code;
  };
  return (
    <div className="max-w-7xl mx-auto py-3 sm:p-6 md:p-8 overflow-x-hidden">
      {/* Header section */}
      <div className="flex flex-col md:flex-row justify-between items-start md:items-end mb-6 sm:mb-8 gap-4">
        <div>
          <div className="flex items-center gap-2 mb-2">
            {loadedQuery === null ? (
              <span
                data-testid="sedia-status"
                data-state="checking"
                className="inline-flex items-center gap-1.5 px-2.5 py-0.5 rounded-full text-xs font-semibold bg-ground text-muted border border-border"
              >
                <span aria-hidden="true" className="w-2 h-2 rounded-full bg-gray-400"></span>
                {t('liveApiChecking')}
              </span>
            ) : sediaState === 'refused' || sediaState === 'notShown' ? (
              <span
                data-testid="sedia-status"
                data-state={sediaState}
                className="inline-flex items-center gap-1.5 px-2.5 py-0.5 rounded-full text-xs font-semibold bg-ground text-muted border border-border"
              >
                <span aria-hidden="true" className="w-2 h-2 rounded-full bg-gray-400"></span>
                {t(sediaState === 'refused' ? 'callSearchClosed' : 'callListNotShown')}
              </span>
            ) : sediaState === 'failed' ? (
              <span
                data-testid="sedia-status"
                data-state="failed"
                className="inline-flex items-center gap-1.5 px-2.5 py-0.5 rounded-full text-xs font-semibold bg-red-500/10 text-red-700 dark:text-red-300 border border-red-500/30"
              >
                <span aria-hidden="true" className="w-2 h-2 rounded-full bg-red-500"></span>
                {t('liveApiFailed')}
              </span>
            ) : (
              <span
                data-testid="sedia-status"
                data-state="live"
                className="inline-flex items-center gap-1.5 px-2.5 py-0.5 rounded-full text-xs font-semibold bg-emerald-500/10 text-emerald-600 border border-emerald-500/20"
              >
                <span aria-hidden="true" className="w-2 h-2 rounded-full bg-emerald-500 animate-pulse"></span>
                {t('liveApiActive')}
              </span>
            )}
          </div>
          <h1 className="text-2xl sm:text-3xl font-bold font-heading mb-2 text-ink">
            {t('pageTitle')}
          </h1>
          <p className="text-muted text-xs sm:text-sm max-w-2xl">
            {t('pageDescription')}
          </p>
        </div>

        {/* Call Type Selector: Grants vs Tenders */}
        <div className="flex bg-ground p-1 rounded-xl border border-border w-full sm:w-auto justify-center">
          <button
            onClick={() => { setCallType('1'); setPage(1); }}
            className={`flex-1 sm:flex-initial px-4 py-1.5 text-xs font-semibold rounded-lg transition ${
              callType === '1'
                ? 'bg-surface text-accent shadow-xs'
                : 'text-muted hover:text-ink'
            }`}
          >
            {t('grantsTab')}
          </button>
          <button
            onClick={() => { setCallType('2'); setPage(1); }}
            className={`flex-1 sm:flex-initial px-4 py-1.5 text-xs font-semibold rounded-lg transition ${
              callType === '2'
                ? 'bg-surface text-accent shadow-xs'
                : 'text-muted hover:text-ink'
            }`}
          >
            {t('tendersTab')}
          </button>
        </div>
      </div>

      {/* Program Quick Filter Tabs */}
      <div className="flex items-center gap-2 overflow-x-auto max-w-full pb-3 mb-4 scrollbar-none">
        {FRAMEWORK_PROGRAMMES.map((prog) => (
          <button
            key={prog.id}
            onClick={() => { setFramework(prog.id); setPage(1); }}
            aria-pressed={framework === prog.id}
            className={`px-3.5 py-1.5 rounded-lg text-xs font-medium whitespace-nowrap transition border shrink-0 ${
              framework === prog.id
                ? 'bg-accent text-white border-accent shadow-xs'
                : 'bg-surface text-muted hover:text-ink border-border hover:border-border/80'
            }`}
          >
            {t(`framework.${prog.labelKey}`)}
          </button>
        ))}
      </div>

      {/* Filter and Search Bar */}
      <div className="bg-surface p-3.5 sm:p-4 rounded-xl shadow-xs border border-border mb-6 flex flex-col gap-4">
        <div className="flex flex-col sm:flex-row gap-3">
          <div className="relative flex-1">
            <input
              type="text"
              placeholder={t('searchPlaceholder')}
              className="w-full pl-3 pr-8 py-2.5 bg-ground border border-border rounded-lg text-ink text-xs sm:text-sm placeholder:text-muted focus:outline-hidden focus:ring-2 focus:ring-accent"
              value={search}
              maxLength={CALLS_SEARCH_MAX_LENGTH}
              onChange={(e) => setSearch(e.target.value)}
            />
            {search && (
              <button
                onClick={() => setSearch('')}
                className="absolute right-3 top-2.5 text-muted hover:text-ink text-xs font-bold"
              >
                ✕
              </button>
            )}
          </div>

          <button
            onClick={handleSaveSearch}
            disabled={savingSearch}
            data-testid="calls-save-search"
            className="w-full sm:w-auto px-4 py-2.5 border border-accent text-accent font-semibold text-xs sm:text-sm rounded-lg hover:bg-accent/10 transition disabled:opacity-50 flex items-center justify-center gap-2"
          >
            <span>🔔</span>
            {savingSearch ? t('savingLabel') : t('saveSearchLabel')}
          </button>
        </div>

        {savedSearchMessage && (
          <div
            role="status"
            data-testid="calls-save-search-status"
            className="rounded-lg border border-emerald-500/40 bg-emerald-500/10 text-emerald-700 px-4 py-3 text-xs sm:text-sm"
          >
            {savedSearchMessage}
          </div>
        )}

        {savedSearchError && (
          <div
            role="alert"
            data-testid="calls-save-search-error"
            className="rounded-lg border border-red-500/40 bg-red-500/10 text-red-700 px-4 py-3 text-xs sm:text-sm"
          >
            {savedSearchError}
          </div>
        )}

        {savedSearchesLoaded && savedSearches.length > 0 && (
          <div
            data-testid="calls-saved-search-list"
            className="rounded-lg border border-border/60 bg-ground p-3 flex flex-col gap-2"
          >
            <span className="font-semibold text-muted text-xs">{t('savedSearchesTitle')}</span>
            <ul className="flex flex-col gap-1.5">
              {savedSearches.map((s) => (
                <li
                  key={s.id}
                  className="flex flex-wrap items-center justify-between gap-2 bg-surface border border-border/50 rounded-md px-3 py-2 text-xs sm:text-sm"
                >
                  <span className="text-ink font-medium truncate">{s.name}</span>
                  <div className="flex items-center gap-3 shrink-0">
                    <label className="flex items-center gap-1.5 cursor-pointer text-muted select-none">
                      <input
                        type="checkbox"
                        checked={s.notify}
                        onChange={(e) => handleToggleNotify(s.id, e.target.checked)}
                        className="rounded border-border text-accent focus:ring-accent"
                      />
                      {t('notifyLabel')}
                    </label>
                    <button
                      onClick={() => handleDeleteSavedSearch(s.id)}
                      className="text-red-600 hover:text-red-700 font-semibold"
                      aria-label={t('deleteSavedSearchLabel')}
                    >
                      {t('deleteSavedSearchLabel')}
                    </button>
                  </div>
                </li>
              ))}
            </ul>
          </div>
        )}

        {/* Status Checkboxes & Results count */}
        <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3 pt-2 border-t border-border/50 text-xs">
          <div className="flex flex-wrap items-center gap-2.5 sm:gap-4">
            <span className="font-semibold text-muted">{t('statusLabel')}</span>
            <label className="flex items-center gap-1.5 cursor-pointer text-ink hover:text-accent select-none">
              <input
                type="checkbox"
                checked={statuses.includes('OPEN')}
                onChange={() => toggleStatus('OPEN')}
                className="rounded border-border text-accent focus:ring-accent"
              />
              <span className="inline-block w-2 h-2 rounded-full bg-emerald-500"></span>
              {t('openCalls')}
            </label>

            <label className="flex items-center gap-1.5 cursor-pointer text-ink hover:text-accent select-none">
              <input
                type="checkbox"
                checked={statuses.includes('FORTHCOMING')}
                onChange={() => toggleStatus('FORTHCOMING')}
                className="rounded border-border text-accent focus:ring-accent"
              />
              <span className="inline-block w-2 h-2 rounded-full bg-blue-500"></span>
              {t('forthcoming')}
            </label>

            <label className="flex items-center gap-1.5 cursor-pointer text-ink hover:text-accent select-none">
              <input
                type="checkbox"
                checked={statuses.includes('CLOSED')}
                onChange={() => toggleStatus('CLOSED')}
                className="rounded border-border text-accent focus:ring-accent"
              />
              <span className="inline-block w-2 h-2 rounded-full bg-gray-400"></span>
              {t('closed')}
            </label>
          </div>

          <div className="text-muted font-medium text-[11px] sm:text-xs">
            {loading ? (
              <span>{t('loadingData')}</span>
            ) : loadFailed ? (
              <span>{t('loadFailedShort')}</span>
            ) : (
              <span>
                {listPartial
                  ? t('resultsCountPartial', { count: totalResults, page })
                  : totalIsUpperBound
                    ? t('resultsCountUpTo', { count: totalResults, page })
                    : t('resultsCount', { count: totalResults, page })}
                {listPartial && (
                  <span data-testid="calls-partial-note" className="block">
                    {t('listPartialNote')}
                  </span>
                )}
                {pastWindow && (
                  <span data-testid="calls-window-note" className="block">
                    {t('windowNote', { count: SEDIA_RESULT_WINDOW })}
                  </span>
                )}
                {translationPartial && (
                  <span data-testid="calls-translation-note" className="block">
                    {t('translationPartial')}
                  </span>
                )}
              </span>
            )}
          </div>
        </div>
      </div>

      {debouncedSearch.trim() !== '' && activeSort === 'relevance' && (
        <p data-testid="calls-sort-relevance-scope" className="mb-2 text-xs text-muted">
          {t('sortRelevanceScope')}
        </p>
      )}
      {debouncedSearch.trim() !== '' && activeSort !== 'relevance' && (
        <div className="mb-2 flex justify-end">
          <button
            type="button"
            data-testid="calls-sort-relevance"
            onClick={() => handleSort('relevance')}
            className="text-xs text-accent hover:underline"
          >
            {t('sortRelevanceReset')}
          </button>
        </div>
      )}

      {/* Main Table Area */}
      <div className="bg-surface rounded-xl shadow-xs border border-border overflow-hidden">
        <div className="overflow-x-auto w-full">
          <table className="w-full min-w-[680px] text-left border-collapse">
            <thead className="bg-ground/60 border-b border-border select-none">
              <tr>
                <th
                  onClick={() => handleSort('status')}
                  className="px-4 py-3 text-xs font-semibold text-muted uppercase cursor-pointer hover:text-ink transition"
                >
                  <div className="flex items-center gap-1">
                    <span>{t('colStatus')}</span>
                    {renderSortIcon('status')}
                  </div>
                </th>
                <th
                  onClick={() => handleSort('title')}
                  className="px-4 py-3 text-xs font-semibold text-muted uppercase min-w-[260px] cursor-pointer hover:text-ink transition"
                >
                  <div className="flex items-center gap-1">
                    <span>{t('colTopic')}</span>
                    {renderSortIcon('title')}
                  </div>
                </th>
                <th
                  onClick={() => handleSort('action')}
                  className="px-4 py-3 text-xs font-semibold text-muted uppercase cursor-pointer hover:text-ink transition"
                >
                  <div className="flex items-center gap-1">
                    <span>{t('colActionType')}</span>
                    {renderSortIcon('action')}
                  </div>
                </th>
                <th
                  onClick={() => handleSort('budget')}
                  className="px-4 py-3 text-xs font-semibold text-muted uppercase cursor-pointer hover:text-ink transition"
                >
                  <div className="flex items-center gap-1">
                    <span>{t('colBudget')}</span>
                    {renderSortIcon('budget')}
                  </div>
                </th>
                <th
                  onClick={() => handleSort('deadline')}
                  className="px-4 py-3 text-xs font-semibold text-muted uppercase cursor-pointer hover:text-ink transition"
                >
                  <div className="flex items-center gap-1">
                    <span>{t('colDeadline')}</span>
                    {renderSortIcon('deadline')}
                  </div>
                </th>
                <th className="px-4 py-3 text-xs font-semibold text-muted uppercase text-right">
                  {t('colAction')}
                </th>
              </tr>
            </thead>
            <tbody className="divide-y divide-border">
              {loading ? (
                Array.from({ length: 5 }).map((_, idx) => (
                  <tr key={idx} className="animate-pulse">
                    <td className="px-6 py-4">
                      <div className="h-5 w-16 bg-ground rounded"></div>
                    </td>
                    <td className="px-6 py-4">
                      <div className="h-4 w-3/4 bg-ground rounded mb-2"></div>
                      <div className="h-3 w-1/3 bg-ground rounded"></div>
                    </td>
                    <td className="px-6 py-4">
                      <div className="h-4 w-20 bg-ground rounded"></div>
                    </td>
                    <td className="px-6 py-4">
                      <div className="h-4 w-24 bg-ground rounded"></div>
                    </td>
                    <td className="px-6 py-4">
                      <div className="h-4 w-20 bg-ground rounded"></div>
                    </td>
                    <td className="px-6 py-4 text-right">
                      <div className="h-7 w-16 bg-ground rounded ml-auto"></div>
                    </td>
                  </tr>
                ))
              ) : sortedTopics.length > 0 ? (
                sortedTopics.map((call) => (
                  <tr
                    key={call.identifier}
                    className="hover:bg-surface-hover transition-colors group"
                  >
                    <td className="px-6 py-4 align-top">
                      <span
                        className={`inline-flex items-center px-2.5 py-1 rounded-full text-xs font-bold border ${
                          statusOf(call) === 'OPEN'
                            ? 'bg-emerald-500/10 text-emerald-600 border-emerald-500/20'
                            : statusOf(call) === 'FORTHCOMING'
                            ? 'bg-blue-500/10 text-blue-600 border-blue-500/20'
                            : 'bg-gray-500/10 text-gray-500 border-gray-500/20'
                        }`}
                      >
                        {statusOf(call) === 'OPEN'
                          ? t('statusOpen')
                          : statusOf(call) === 'FORTHCOMING'
                          ? t('statusForthcoming')
                          : t('statusClosed')}
                      </span>
                    </td>

                    <td className="px-6 py-4 align-top">
                      <button
                        onClick={() => setSelectedTopic(call)}
                        className="text-accent font-semibold text-xs sm:text-sm hover:underline text-left block leading-snug"
                      >
                        {call.title}
                      </button>

                      <div className="flex flex-wrap items-center gap-2 mt-1.5">
                        <span className="text-xs text-muted font-mono bg-ground px-2 py-0.5 rounded border border-border">
                          {call.identifier}
                        </span>
                        {call.isLumpSum && (
                          <span className="text-[10px] font-bold bg-amber-500/10 text-amber-600 border border-amber-500/20 px-1.5 py-0.5 rounded">
                            {t('lumpSum')}
                          </span>
                        )}
                        {call.isTwoStage && (
                          <span className="text-[10px] font-bold bg-purple-500/10 text-purple-600 border border-purple-500/20 px-1.5 py-0.5 rounded">
                            {t('twoStage')}
                          </span>
                        )}
                      </div>
                    </td>

                    <td className="px-6 py-4 text-xs sm:text-sm text-ink-2 font-medium align-top">
                      {call.typeOfAction || tDetails('unknownValue')}
                    </td>

                    <td className="px-6 py-4 text-xs sm:text-sm text-ink font-semibold align-top whitespace-nowrap">
                      {formatBudget(call.budgetPerProjectCents)}
                    </td>

                    <td className="px-6 py-4 text-xs sm:text-sm text-ink font-mono align-top min-w-[12rem]">
                      {formatDeadline(call.nextDeadlineAt)}
                    </td>

                    <td className="px-6 py-4 text-right align-top whitespace-nowrap">
                      <div className="flex items-center justify-end gap-2">
                        <button
                          onClick={() => setSelectedTopic(call)}
                          className="px-3 py-1.5 text-xs font-semibold bg-accent/10 text-accent hover:bg-accent hover:text-white rounded-lg transition border border-accent/20"
                        >
                          {t('detailsButton')}
                        </button>
                        {call.sourceUrl && (
                          <a
                            href={call.sourceUrl}
                            target="_blank"
                            rel="noopener noreferrer"
                            className="p-1.5 text-muted hover:text-accent rounded-lg border border-border hover:border-accent transition"
                            title={t('openInSedia')}
                          >
                            ↗
                          </a>
                        )}
                      </div>
                    </td>
                  </tr>
                ))
              ) : loadFailed ? (
                <tr>
                  <td
                    colSpan={6}
                    role="alert"
                    data-testid="calls-load-error"
                    className="px-6 py-12 text-center text-red-600 text-xs sm:text-sm"
                  >
                    {loadFailure?.kind === 'ngGate'
                      ? tNg(loadFailure.code)
                      : loadFailure?.kind === 'rateLimited'
                      ? t('loadErrors.rateLimited', { seconds: loadFailure.seconds })
                      : loadFailure?.kind === 'pageOutOfWindow'
                        ? t('loadErrors.pageOutOfWindow', { count: SEDIA_RESULT_WINDOW })
                        : t(`loadErrors.${loadFailure?.kind ?? 'unexpected'}`)}
                  </td>
                </tr>
              ) : (
                <tr>
                  <td
                    colSpan={6}
                    data-testid={emptyPageWithMoreAhead ? 'calls-empty-page-more-ahead' : undefined}
                    className="px-6 py-12 text-center text-muted text-xs sm:text-sm"
                  >
                    {emptyPageWithMoreAhead ? t('noResultsOnPageMoreAhead') : t('noResults')}
                  </td>
                </tr>
              )}
            </tbody>
          </table>
        </div>

        {/* Pagination controls */}
        <div className="flex flex-col sm:flex-row items-center justify-between p-4 border-t border-border bg-ground/40 gap-4 text-xs">
          <div className="flex items-center gap-2">
            <span className="text-muted">{t('perPage')}</span>
            <select
              value={limit}
              onChange={(e) => {
                setLimit(parseInt(e.target.value, 10));
                setPage(1);
              }}
              className="bg-surface border border-border rounded px-2 py-1 text-ink focus:ring-accent"
            >
              <option value={10}>10</option>
              <option value={20}>20</option>
              <option value={50}>50</option>
            </select>
          </div>

          <div className="flex items-center gap-3">
            <button
              onClick={() => setPage((p) => Math.max(p - 1, 1))}
              disabled={page <= 1 || loading}
              className="px-3 py-1.5 border border-border rounded-lg bg-surface text-ink hover:bg-surface-hover disabled:opacity-40 transition font-semibold"
            >
              ← {t('previous')}
            </button>
            <span className="font-semibold text-ink">
              {page} / {totalPages}
            </span>
            <button
              onClick={() => setPage((p) => Math.min(p + 1, totalPages))}
              disabled={!canGoNext || loading}
              className="px-3 py-1.5 border border-border rounded-lg bg-surface text-ink hover:bg-surface-hover disabled:opacity-40 transition font-semibold"
            >
              {t('next')} →
            </button>
          </div>
        </div>
      </div>

      {/* Topic Detail Modal */}
      {selectedTopic && (
        <div className="fixed inset-0 z-50 bg-black/50 backdrop-blur-xs flex items-center justify-center p-4">
          <div className="bg-surface border border-border rounded-2xl shadow-xl max-w-3xl w-full max-h-[90vh] overflow-y-auto p-6 relative animate-in fade-in zoom-in duration-200">
            <button
              onClick={() => setSelectedTopic(null)}
              className="absolute top-4 right-4 text-muted hover:text-ink font-bold text-lg p-1"
            >
              ✕
            </button>

            <div className="mb-4">
              <span className="text-xs font-mono bg-accent/10 text-accent px-2.5 py-1 rounded border border-accent/20">
                {selectedTopic.identifier}
              </span>
              <h2 className="text-xl font-bold font-heading text-ink mt-2">
                {selectedTopic.title}
              </h2>
            </div>

            <div className="grid grid-cols-1 sm:grid-cols-2 gap-4 bg-ground p-4 rounded-xl border border-border mb-6 text-xs">
              <div>
                <span className="text-muted block">{t('programmeLabel')}</span>
                <span className="font-semibold text-ink" data-testid="topic-programme">
                  {programmeName(selectedTopic.frameworkProgramme) || tDetails('unknownValue')}
                </span>
              </div>
              <div>
                <span className="text-muted block">{t('typeOfActionLabel')}</span>
                <span className="font-semibold text-ink">
                  {selectedTopic.typeOfAction || tDetails('unknownValue')}
                </span>
              </div>
              <div>
                <span className="text-muted block">{t('deadlineLabel')}</span>
                <span className="font-mono font-semibold text-accent">
                  {formatDeadline(selectedTopic.nextDeadlineAt)}
                </span>
              </div>
              <div>
                <span className="text-muted block">{t('budgetLabel')}</span>
                <span className="font-semibold text-ink">
                  {formatBudget(selectedTopic.budgetPerProjectCents)}
                </span>
              </div>
              <div>
                <span className="text-muted block">{t('topicTrlLabel')}</span>
                <span className="font-semibold text-ink" data-testid="topic-trl">
                  {typeof selectedTopic.trl === 'number'
                    ? t('topicTrlValue', { n: selectedTopic.trl })
                    : t('topicTrlUnknown')}
                </span>
              </div>
            </div>

            {selectedTopic.description && (
              <div className="mb-6">
                <h3 className="text-xs font-bold text-muted uppercase tracking-wider mb-2">
                  {t('summaryScope')}
                </h3>
                <p className="text-xs sm:text-sm text-ink-2 leading-relaxed bg-ground/50 p-4 rounded-xl border border-border">
                  {selectedTopic.description}
                </p>
              </div>
            )}

            {/* One row per distinct date. A single date is "Son başvuru"; only real
                multi-stage topics list "1. aşama", "2. aşama". */}
            {(() => {
              const stages = dedupeDeadlineStages(selectedTopic.deadlines ?? []);
              if (stages.length === 0) return null;
              return (
                <div className="mb-6">
                  <h3 className="text-xs font-bold text-muted uppercase tracking-wider mb-2">
                    {t('deadlineStages')}
                  </h3>
                  <div className="space-y-2" data-testid="topic-deadline-stages">
                    {stages.map((dl) => (
                      <div key={dl.at} className="flex justify-between items-center bg-ground px-3 py-2 rounded-lg text-xs">
                        <span className="font-medium text-ink">
                          {stages.length === 1 ? t('finalDeadline') : t('stageNumber', { stage: dl.stage })}
                        </span>
                        <span className="font-mono text-accent font-semibold">{formatDeadline(dl.at)}</span>
                      </div>
                    ))}
                  </div>
                </div>
              );
            })()}

            <div className="flex justify-between items-center pt-4 border-t border-border">
              {/* NG-454: opens the new-opportunity form filled from this topic (was the call detail
                  page, which answered 404 for a topic not stored yet). Only the code travels in the
                  URL; the pipeline page reads title, deadline and budget from the topic record. */}
              <Link
                href={`${getWorkspaceRoute('pipeline', locale, workspace)}?fromCall=${encodeURIComponent(selectedTopic.identifier)}`}
                prefetch={false}
                data-testid="call-convert-to-opportunity"
                className="px-4 py-2 bg-accent text-white font-semibold text-xs rounded-lg hover:bg-accent/90 transition"
              >
                {t('convertToOpportunity')}
              </Link>

              {selectedTopic.sourceUrl && (
                <a
                  href={selectedTopic.sourceUrl}
                  target="_blank"
                  rel="noopener noreferrer"
                  className="px-4 py-2 border border-border text-ink hover:text-accent font-semibold text-xs rounded-lg hover:border-accent transition flex items-center gap-1.5"
                >
                  <span>{t('viewOnEuPortal')}</span>
                  <span>↗</span>
                </a>
              )}
            </div>
          </div>
        </div>
      )}
    </div>
  );
}

