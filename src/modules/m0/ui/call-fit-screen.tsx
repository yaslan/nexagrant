'use client';

/**
 * NG-630 — Çağrı Uyum Analizi (M0) screen. Shown by the module page only while M0 is open; while the
 * manifest says `soon` the page keeps the "Yakında" screen (src/app/[locale]/(app)/[workspace]/modules/call-fit).
 *
 * Reading the list never uses a monthly check (GET /api/m0/open-calls). A locked row is opened by a click
 * (POST /api/m0/open-calls/check); that click is the only thing that can use one. Nothing here retries a
 * POST on its own, and a second click while one is in flight does nothing.
 */
import Link from 'next/link';
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { useTranslations } from 'next-intl';
import { Badge } from '@/components/ui/Badge';
import { buttonClass } from '@/components/ui/Button';
import { ZonedDateTime } from '@/components/calls/ZonedDateTime';
import { formatCallTime } from '@/components/calls/zoned-time';
import { getWorkspaceRoute } from '@/lib/routes';
import {
  allowanceView,
  appendPage,
  blockedKeyOf,
  failureOf,
  isExhausted,
  missingKeyOf,
  reasonKeyOf,
  scoreLabelOf,
  withOpenedRow,
  type CallFitAllowance,
  type CallFitFailure,
  type CallFitRow,
} from './call-fit-view';

/** One page of 50: 1064 calls would need 54 requests at 20 and the limit is 30 a minute (NG-629 §13). */
export const CALL_FIT_PAGE_SIZE = 50;
/** The month boundary of a monthly check allowance is Istanbul 00:00 (NG-629 contract). */
const RENEWS_ZONE = 'Europe/Istanbul';

interface ListResponse {
  asOf: string;
  /** Open calls in the tenant, before the profile filter. 0 means there is no open call at all. */
  openCalls: number;
  recommendedCount: number;
  page: number;
  totalPages: number;
  total: number;
  allowance: CallFitAllowance;
  items: CallFitRow[];
}

interface OpenResponse {
  charged: boolean;
  allowance: CallFitAllowance;
  item: CallFitRow;
}

type ListResult = { ok: true; body: ListResponse } | { ok: false; failure: CallFitFailure };

async function parseBody(res: Response): Promise<unknown> {
  return res.json().catch(() => null);
}

/** GET one page of the list. Reads only: no check is used. */
async function fetchListPage(target: number): Promise<ListResult> {
  try {
    const res = await fetch(`/api/m0/open-calls?page=${target}&pageSize=${CALL_FIT_PAGE_SIZE}`, { cache: 'no-store' });
    const body = await parseBody(res);
    if (!res.ok) return { ok: false, failure: failureOf(res.status, body, res.headers.get('Retry-After')) };
    return { ok: true, body: body as ListResponse };
  } catch {
    return { ok: false, failure: { key: 'network' } };
  }
}

export function CallFitScreen({ locale, workspace }: { locale: string; workspace: string }) {
  const t = useTranslations('callFit');
  const [rows, setRows] = useState<CallFitRow[]>([]);
  const [page, setPage] = useState(0);
  const [totalPages, setTotalPages] = useState(0);
  const [total, setTotal] = useState(0);
  const [allowance, setAllowance] = useState<CallFitAllowance | null>(null);
  const [recommendedCount, setRecommendedCount] = useState(0);
  const [openCalls, setOpenCalls] = useState(0);
  const [listFailure, setListFailure] = useState<CallFitFailure | null>(null);
  const [ready, setReady] = useState(false);
  const [loadingFirst, setLoadingFirst] = useState(true);
  const [loadingMore, setLoadingMore] = useState(false);
  const [moreFailure, setMoreFailure] = useState<CallFitFailure | null>(null);
  const [openingId, setOpeningId] = useState<string | null>(null);
  const [rowFailures, setRowFailures] = useState<Record<string, CallFitFailure>>({});
  // One live notice for an opening: what happened and how many checks are left (NG-630 E-1). `remaining` is null when unlimited.
  // `opened` is used after a network error when a later list read shows the row open: whether a check was used is not known then, so no charge is claimed.
  const [notice, setNotice] = useState<{ kind: 'charged' | 'notCharged' | 'opened'; remaining: number | null } | null>(null);
  const renewalRef = useRef(false);
  // A month rollover that came while an opening was in flight; the opening runs the refresh when it ends (NG-630 Ö-B).
  const renewalDueRef = useRef(false);
  // The row whose check the notice is about; the notice also shows beside that row (NG-630 A-4).
  const [lastOpenedId, setLastOpenedId] = useState<string | null>(null);
  // Set after an opening so the opened row takes the keyboard focus (its button is gone) (NG-630 A-3).
  const [focusId, setFocusId] = useState<string | null>(null);
  // NG-661: a 403 "allowance used up" shows no red alert in the row. Its sentence goes once to the live region.
  const [exhaustedAnnounce, setExhaustedAnnounce] = useState<string | null>(null);
  // Synchronous guards: a double click, or a render between two clicks, must not send a second POST.
  const openingRef = useRef<string | null>(null);
  const pagingRef = useRef(false);
  // Counts every allowance a check answer carried. A list page read before the latest answer must not win (NG-630 A-5).
  const allowanceEpochRef = useRef(0);

  // Runs once per successful opening (focusId only changes then); a locked row never takes focus this way.
  useEffect(() => {
    if (focusId === null) return;
    document.getElementById(`call-fit-${focusId}`)?.focus();
  }, [focusId]);

  const applyFirst = useCallback((data: ListResponse) => {
    setRows(data.items);
    setPage(data.page);
    setTotalPages(data.totalPages);
    setTotal(data.total);
    setAllowance(data.allowance);
    setRecommendedCount(data.recommendedCount);
    setOpenCalls(data.openCalls);
    setListFailure(null);
    setMoreFailure(null);
    setRowFailures({});
    setReady(true);
  }, []);

  const loadFirst = useCallback(async () => {
    setLoadingFirst(true);
    setNotice(null);
    const result = await fetchListPage(1);
    setLoadingFirst(false);
    if (result.ok) applyFirst(result.body);
    else setListFailure(result.failure);
  }, [applyFirst]);

  useEffect(() => {
    let cancelled = false;
    void (async () => {
      const result = await fetchListPage(1);
      if (cancelled) return;
      setLoadingFirst(false);
      if (result.ok) applyFirst(result.body);
      else setListFailure(result.failure);
    })();
    return () => {
      cancelled = true;
    };
  }, [applyFirst]);

  // The month can roll over while the page stays open: once `renewsAt` has passed, one GET of the list when the
  // tab or window is back. No polling, no POST (NG-630 Ö-1). The list goes back to page 1 (accepted).
  const renewsAt = allowance?.renewsAt ?? null;
  // The listeners are attached once, on mount, and read renewsAt from this ref (NG-671). They used to be attached in
  // an effect keyed on renewsAt, which runs after the commit that shows "Kalan hak: 0". A focus that arrived in that
  // gap was dropped and the line stayed until the next focus. The ref is written in a layout effect, which runs in the
  // same synchronous commit as the DOM, so no event can fall between the two.
  const renewsAtRef = useRef<string | null>(null);
  useLayoutEffect(() => {
    renewsAtRef.current = renewsAt;
  }, [renewsAt]);
  const refreshAfterRenewal = useCallback(async () => {
    if (renewalRef.current) return;
    if (openingRef.current !== null) {
      renewalDueRef.current = true;
      return;
    }
    renewalRef.current = true;
    // Two reads at most. If an opening finished while a read was on its way, that read may hold the allowance from
    // before the opening, so it is dropped and the list is read once more.
    for (let attempt = 0; attempt < 2; attempt += 1) {
      const epoch = allowanceEpochRef.current;
      const result = await fetchListPage(1);
      if (!result.ok) break;
      if (allowanceEpochRef.current === epoch) {
        applyFirst(result.body);
        break;
      }
    }
    renewalRef.current = false;
  }, [applyFirst]);

  useEffect(() => {
    const onBack = () => {
      const due = renewsAtRef.current;
      if (due === null) return;
      if (document.visibilityState !== 'visible') return;
      if (Date.parse(due) > Date.now()) return;
      // Only these two events trigger it. A tab that stays focused across midnight of renewsAt is not re-read
      // until the user comes back to it: no timer by design (NG-630 Ö-C).
      void refreshAfterRenewal();
    };
    window.addEventListener('focus', onBack);
    document.addEventListener('visibilitychange', onBack);
    return () => {
      window.removeEventListener('focus', onBack);
      document.removeEventListener('visibilitychange', onBack);
    };
  }, [refreshAfterRenewal]);

  // After a network error the server may already have written the opening. One GET of page 1 brings the allowance
  // and that row up to date. The POST is never sent again. If the row now reads open, its failure message goes and
  // the notice says it is open (NG-630 Ö-A). If it is still locked or the GET fails, the message stays. A read that
  // was on its way when another opening finished is dropped and read once more (NG-630 Ö-B).
  async function refreshAfterUnknownOpening(identifier: string) {
    for (let attempt = 0; attempt < 2; attempt += 1) {
      const epoch = allowanceEpochRef.current;
      const result = await fetchListPage(1);
      if (!result.ok) return;
      if (allowanceEpochRef.current !== epoch) continue;
      const fresh = result.body.items.find((row) => row.identifier === identifier);
      allowanceEpochRef.current += 1;
      setAllowance(result.body.allowance);
      if (fresh) setRows((prev) => withOpenedRow(prev, fresh));
      if (fresh && !fresh.locked) {
        setRowFailures((prev) => {
          const next = { ...prev };
          delete next[identifier];
          return next;
        });
        setLastOpenedId(identifier);
        setFocusId(identifier);
        const left = allowanceView(result.body.allowance);
        setNotice({ kind: 'opened', remaining: left.unlimited ? null : left.remaining });
      }
      return;
    }
  }

  async function loadMore() {
    if (pagingRef.current || page >= totalPages) return;
    pagingRef.current = true;
    setLoadingMore(true);
    setMoreFailure(null);
    const epochAtStart = allowanceEpochRef.current;
    const result = await fetchListPage(page + 1);
    pagingRef.current = false;
    setLoadingMore(false);
    if (!result.ok) {
      setMoreFailure(result.failure);
      return;
    }
    setRows((prev) => appendPage(prev, result.body.items));
    setPage(result.body.page);
    setTotalPages(result.body.totalPages);
    setTotal(result.body.total);
    // An opening that finished while this page was on its way is newer than the allowance the page carries.
    if (allowanceEpochRef.current === epochAtStart) setAllowance(result.body.allowance);
  }

  async function openCall(identifier: string) {
    if (openingRef.current !== null) return;
    openingRef.current = identifier;
    setOpeningId(identifier);
    setNotice(null);
    setExhaustedAnnounce(null);
    try {
      const res = await fetch('/api/m0/open-calls/check', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ identifier }),
        cache: 'no-store',
      });
      const body = await parseBody(res);
      if (!res.ok) {
        const failure = failureOf(res.status, body, res.headers.get('Retry-After'));
        if (failure.allowance) {
          allowanceEpochRef.current += 1;
          setAllowance(failure.allowance);
        }
        if (failure.key === 'planLimit' && failure.allowance) {
          // NG-661: the row keeps only its "allowance used up" line. The sentence is announced once in the live region,
          // and focus moves to the row heading, because the open button is replaced by that line.
          setExhaustedAnnounce(t('exhausted', { date: renewsOf(failure.allowance.renewsAt) }));
          setFocusId(identifier);
          return;
        }
        setRowFailures((prev) => ({ ...prev, [identifier]: failure }));
        return;
      }
      const data = body as OpenResponse;
      allowanceEpochRef.current += 1;
      setRows((prev) => withOpenedRow(prev, data.item));
      setAllowance(data.allowance);
      setRowFailures((prev) => {
        const next = { ...prev };
        delete next[identifier];
        return next;
      });
      setLastOpenedId(identifier);
      setFocusId(identifier);
      const left = allowanceView(data.allowance);
      setNotice({ kind: data.charged ? 'charged' : 'notCharged', remaining: left.unlimited ? null : left.remaining });
    } catch {
      setRowFailures((prev) => ({ ...prev, [identifier]: { key: 'network' } }));
      void refreshAfterUnknownOpening(identifier);
    } finally {
      openingRef.current = null;
      setOpeningId(null);
      if (renewalDueRef.current) {
        renewalDueRef.current = false;
        void refreshAfterRenewal();
      }
    }
  }

  const renewsOf = (iso: string) => formatCallTime(iso, locale, RENEWS_ZONE, null)?.source ?? '';
  const view = allowance ? allowanceView(allowance) : null;
  const remainingNow = view && !view.unlimited ? view.remaining : null;
  // With no check left, a locked row says so instead of offering a button that would only fail (NG-630 A-1).
  const exhaustedText =
    allowance && isExhausted(remainingNow) ? t('exhausted', { date: renewsOf(allowance.renewsAt) }) : null;
  const noticeText = notice
    ? notice.remaining === null
      ? t(`notice.${notice.kind}`)
      : t(`notice.${notice.kind}Remaining`, { remaining: notice.remaining })
    : null;

  return (
    <section
      aria-labelledby="call-fit-title"
      data-testid="call-fit-screen"
      className="mx-auto w-full min-w-0 max-w-5xl py-8 sm:px-6"
    >
      <header className="min-w-0">
        <h1 id="call-fit-title" className="break-words text-2xl font-semibold text-ink">
          {t('title')}
        </h1>
        <p className="mt-2 text-sm text-ink-2">{t('intro')}</p>
        <p className="mt-2 text-sm font-semibold text-amber-ink">{t('internalNote')}</p>
      </header>

      {view && (
        <div
          data-testid="call-fit-allowance"
          className="mt-5 break-words rounded-xl border border-border bg-surface px-4 py-3 text-sm text-ink-2"
        >
          {view.unlimited ? (
            <p>{t('allowanceUnlimited')}</p>
          ) : (
            <>
              <p>{t('allowanceStatus', { used: view.used, limit: view.limit, remaining: view.remaining })}</p>
              {allowance && <p className="text-muted">{t('allowanceRenews', { date: renewsOf(allowance.renewsAt) })}</p>}
            </>
          )}
        </div>
      )}

      {/* The live region stays in the DOM, so a new notice is announced once; the row copy is hidden from AT. */}
      <div role="status" aria-live="polite">
        {noticeText && (
          <p data-testid="call-fit-notice" className="mt-4 text-sm text-ink-2">
            {noticeText}
          </p>
        )}
        {exhaustedAnnounce && <p className="sr-only">{exhaustedAnnounce}</p>}
      </div>

      {loadingFirst && (
        <p role="status" className="mt-6 text-sm text-muted">
          {t('loading')}
        </p>
      )}

      {!loadingFirst && listFailure && (
        <ListError failure={listFailure} locale={locale} workspace={workspace} onRetry={() => void loadFirst()} renewsOf={renewsOf} />
      )}

      {!loadingFirst && !listFailure && ready && rows.length === 0 && (
        <p data-testid="call-fit-empty" className="mt-6 text-sm text-ink-2">
          {openCalls === 0 ? t('noOpenCalls') : t('noCalls')}
        </p>
      )}

      {!loadingFirst && !listFailure && ready && rows.length > 0 && (
        <>
          <p className="mt-6 text-sm text-muted">
            {t('pageInfo', { shown: rows.length, total })} · {t('recommendedCount', { count: recommendedCount })} ·{' '}
            {t(rows.some((row) => row.locked) ? 'orderNoteLocked' : 'orderNote')}
          </p>
          <ol className="mt-4 space-y-4" data-testid="call-fit-list">
            {rows.map((row) => (
              <li key={row.identifier} className="min-w-0">
                <CallFitRowView
                  row={row}
                  locale={locale}
                  workspace={workspace}
                  opening={openingId === row.identifier}
                  busy={openingId !== null}
                  failure={rowFailures[row.identifier] ?? null}
                  remaining={remainingNow}
                  exhaustedText={exhaustedText}
                  rowNotice={lastOpenedId === row.identifier ? noticeText : null}
                  renewsOf={renewsOf}
                  onOpen={() => void openCall(row.identifier)}
                />
              </li>
            ))}
          </ol>
          {page < totalPages && (
            <div className="mt-6 flex flex-col items-start gap-2">
              <button type="button" onClick={() => void loadMore()} disabled={loadingMore} className={buttonClass('secondary')}>
                {loadingMore ? t('loadingMore') : t('loadMore')}
              </button>
              {moreFailure && (
                <p role="alert" className="text-sm text-rose-800">
                  <FailureMessage failure={moreFailure} renewsOf={renewsOf} />
                </p>
              )}
            </div>
          )}
        </>
      )}
    </section>
  );
}

function CallFitRowView({
  row,
  locale,
  workspace,
  opening,
  busy,
  failure,
  remaining,
  exhaustedText,
  rowNotice,
  renewsOf,
  onOpen,
}: {
  row: CallFitRow;
  locale: string;
  workspace: string;
  opening: boolean;
  busy: boolean;
  failure: CallFitFailure | null;
  remaining: number | null;
  exhaustedText: string | null;
  rowNotice: string | null;
  renewsOf: (iso: string) => string;
  onOpen: () => void;
}) {
  const t = useTranslations('callFit');
  const headingId = `call-fit-${row.identifier}`;
  const deadline = row.deadline ? (
    <ZonedDateTime iso={row.deadline} locale={locale} zone={row.deadlineTz} />
  ) : (
    t('deadlineMissing')
  );
  const missing =
    row.missingInfo.length > 0 ? (
      <div className="mt-3">
        <p className="text-xs font-semibold text-ink-2">{t('missingTitle')}</p>
        <ul className="mt-1 list-disc space-y-0.5 pl-5 text-sm text-ink-2">
          {row.missingInfo.map((info) => (
            <li key={info}>{t(`missing.${missingKeyOf(info)}`)}</li>
          ))}
        </ul>
      </div>
    ) : null;
  const recommended = row.recommended ? <Badge tone="ok">{t('recommended')}</Badge> : null;

  if (row.locked) {
    return (
      <article
        aria-labelledby={headingId}
        data-testid="call-fit-row"
        data-locked="true"
        className="min-w-0 rounded-xl border border-border bg-surface p-4"
      >
        <div className="flex flex-wrap items-start justify-between gap-2">
          <p className="break-all font-mono text-xs text-muted">{row.identifier}</p>
          {recommended}
        </div>
        <h2 id={headingId} tabIndex={-1} className="mt-1 break-words text-base font-semibold text-ink">
          {row.title}
        </h2>
        <p className="mt-3 text-sm text-ink-2">
          <span className="font-semibold">{t('deadlineLabel')}: </span>
          {deadline}
        </p>
        {missing}
        <div className="mt-3 flex flex-col items-start gap-2">
          {exhaustedText ? (
            <p data-testid="call-fit-exhausted" className="text-sm font-semibold text-ink-2">
              {exhaustedText}
            </p>
          ) : (
            <>
              <p className="text-sm text-ink-2">{t('lockedBody')}</p>
              <button
                type="button"
                onClick={onOpen}
                disabled={busy}
                aria-label={t('openButtonFor', { title: row.title })}
                className={buttonClass('primary')}
              >
                {opening ? t('openingButton') : t('openButton')}
              </button>
              {remaining !== null && <p className="text-xs text-muted">{t('openHint', { remaining })}</p>}
            </>
          )}
          {failure && (
            <p role="alert" className="text-sm text-rose-800">
              <FailureMessage failure={failure} renewsOf={renewsOf} />
            </p>
          )}
        </div>
      </article>
    );
  }

  const score = scoreLabelOf(row.score);
  // A blocked call keeps its score on the server; here the "cannot apply" sentence comes first and no number is shown.
  const blocked = blockedKeyOf(row.status);
  return (
    <article
      aria-labelledby={headingId}
      data-testid="call-fit-row"
      data-locked="false"
      className="min-w-0 rounded-xl border border-border bg-surface p-4"
    >
      <div className="flex flex-wrap items-start justify-between gap-2">
        <p className="break-all font-mono text-xs text-muted">{row.identifier}</p>
        {recommended}
      </div>
      <h2 id={headingId} tabIndex={-1} className="mt-1 break-words text-base font-semibold text-ink">
        {row.title}
      </h2>
      {rowNotice && (
        <p aria-hidden="true" data-testid="call-fit-row-notice" className="mt-2 text-sm text-ink-2">
          {rowNotice}
        </p>
      )}
      {failure && (
        <p role="alert" className="mt-2 text-sm text-rose-800">
          <FailureMessage failure={failure} renewsOf={renewsOf} />
        </p>
      )}
      {blocked && (
        <p data-testid="call-fit-blocked" className="mt-3 rounded-lg border border-rose-300 bg-rose-50 px-3 py-2 text-sm font-semibold text-rose-800">
          {t(blocked === 'country' ? 'blockedCountry' : 'blockedApplicantType')}
        </p>
      )}
      <dl className="mt-3 grid gap-3 text-sm text-ink-2 sm:grid-cols-2">
        <div>
          <dt className="font-semibold">{t('scoreLabel')}</dt>
          <dd data-testid="call-fit-score">
            {blocked ? (
              t('blockedScoreHidden')
            ) : (
              <>
                {score === null ? t('scoreUnknown') : t('scoreValue', { score })}{' '}
                <span className="text-xs text-muted">· {t('internalLabel')}</span>
              </>
            )}
          </dd>
        </div>
        <div>
          <dt className="font-semibold">{t('deadlineLabel')}</dt>
          <dd>{deadline}</dd>
        </div>
      </dl>
      <p className="mt-2 text-xs text-muted">{t('noGuarantee')}</p>
      <h3 className="mt-4 text-sm font-semibold text-ink">{t('reasonsTitle')}</h3>
      <ul className="mt-1 list-disc space-y-0.5 pl-5 text-sm text-ink-2">
        {row.criteria.map((c) => (
          <li key={c.criterion}>{t(`reason.${reasonKeyOf(c.code)}`)}</li>
        ))}
      </ul>
      {missing}
      <div className="mt-4">
        <Link href={getWorkspaceRoute('callDetail', locale, workspace, row.identifier)} className={buttonClass('ghost', 'sm')}>
          {t('convertLink')}
        </Link>
      </div>
    </article>
  );
}

function ListError({
  failure,
  locale,
  workspace,
  onRetry,
  renewsOf,
}: {
  failure: CallFitFailure;
  locale: string;
  workspace: string;
  onRetry: () => void;
  renewsOf: (iso: string) => string;
}) {
  const t = useTranslations('callFit');
  if (failure.key === 'profileEmpty' || failure.key === 'profileIncomplete') {
    const fields = (failure.missing ?? []).flatMap((m) => (m === 'country' || m === 'trlRange' ? [t(`profileField.${m}`)] : []));
    return (
      <div data-testid="call-fit-profile" className="mt-6 rounded-xl border border-border bg-surface p-4 text-sm text-ink-2">
        <p>{failure.key === 'profileEmpty' ? t('error.profileEmpty') : t('error.profileIncomplete')}</p>
        {fields.length > 0 && (
          <p className="mt-1 text-muted">
            {t('error.profileMissing', {
              fields: new Intl.ListFormat(locale === 'tr' ? 'tr' : 'en', { style: 'long', type: 'conjunction' }).format(fields),
            })}
          </p>
        )}
        <Link href={getWorkspaceRoute('settingsProfile', locale, workspace)} className={`${buttonClass('secondary', 'sm')} mt-3`}>
          {t('error.openProfile')}
        </Link>
      </div>
    );
  }
  return (
    <div role="alert" data-testid="call-fit-error" className="mt-6 rounded-xl border border-rose-300 bg-rose-50 p-4 text-sm text-rose-800">
      <p className="font-semibold">{t('error.listTitle')}</p>
      <p className="mt-1">
        <FailureMessage failure={failure} renewsOf={renewsOf} />
      </p>
      <button type="button" onClick={onRetry} className={`${buttonClass('secondary', 'sm')} mt-3`}>
        {t('error.retry')}
      </button>
    </div>
  );
}

/** The one sentence a failure means on this screen. Codes never reach the page. */
function FailureMessage({ failure, renewsOf }: { failure: CallFitFailure; renewsOf: (iso: string) => string }) {
  const t = useTranslations('callFit');
  if (failure.key === 'planLimit') {
    const a = failure.allowance;
    // Only a capped plan is refused, so `limit` is a number here; a null would fall back to the generic sentence.
    if (!a || a.limit === null) return <>{t('error.generic')}</>;
    return <>{t('error.planLimit', { used: a.used, limit: a.limit, date: renewsOf(a.renewsAt) })}</>;
  }
  if (failure.key === 'rateLimited') return <>{t('error.rateLimited', { seconds: failure.retryAfter ?? 0 })}</>;
  if (failure.key === 'profileEmpty' || failure.key === 'profileIncomplete') {
    return <>{failure.key === 'profileEmpty' ? t('error.profileEmpty') : t('error.profileIncomplete')}</>;
  }
  return <>{t(`error.${failure.key}`)}</>;
}
