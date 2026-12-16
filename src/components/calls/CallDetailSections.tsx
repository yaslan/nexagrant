import { getTranslations } from 'next-intl/server';
import type { CallDocumentView } from '@/core/contracts/call-detail';
import { ZonedDateTime } from './ZonedDateTime';
import { CALL_TIME_ZONE } from './zoned-time';

/**
 * The AI summary of a call (BE-06 / NG-47). Every value comes from the server that generated it;
 * this box only shows it. It is always labelled as a draft (ADR-005) and never reads as a decision.
 */
export interface CallAiSummary {
  text: string;
  source: string;
  modelVersion: string;
  /** UTC ISO instant of generation. */
  generatedAt: string;
  /** True when the topic's source data changed after this summary was written (shown as a note). */
  stale?: boolean;
}

export async function AiSummaryBox({
  summary,
  locale,
}: {
  summary: CallAiSummary | null;
  locale: string;
}) {
  const t = await getTranslations('callDetails');
  const tPrep = await getTranslations('callPrep');

  return (
    <section
      aria-labelledby="call-ai-summary-title"
      className="mb-6 rounded-xl border border-border bg-ground p-5"
    >
      <div className="mb-2 flex flex-wrap items-center gap-2">
        <h2 id="call-ai-summary-title" className="text-base font-bold text-ink font-heading">
          {t('aiSummaryTitle')}
        </h2>
        <span className="rounded-full border border-amber/30 bg-amber/15 px-2.5 py-0.5 text-xs font-semibold uppercase tracking-wider text-amber-ink">
          {t('aiDraftBadge')}
        </span>
      </div>
      <p className="mb-3 text-xs text-muted">{t('aiDraftNote')}</p>
      {summary ? (
        <>
          <div className="whitespace-pre-wrap text-sm leading-relaxed text-ink-2">{summary.text}</div>
          {summary.stale ? (
            <p role="note" className="mt-3 text-xs font-semibold text-amber-ink">
              {tPrep('summaryStale')}
            </p>
          ) : null}
          <dl className="mt-3 grid grid-cols-1 gap-x-6 gap-y-1 text-xs text-muted sm:grid-cols-3">
            <div>
              <dt className="inline font-semibold text-ink-2">{t('aiSource')}: </dt>
              <dd className="inline">{summary.source}</dd>
            </div>
            <div>
              <dt className="inline font-semibold text-ink-2">{t('aiModelVersion')}: </dt>
              <dd className="inline font-mono">{summary.modelVersion}</dd>
            </div>
            <div>
              <dt className="inline font-semibold text-ink-2">{t('aiGeneratedAt')}: </dt>
              <dd className="inline">
                <ZonedDateTime iso={summary.generatedAt} zone={CALL_TIME_ZONE} locale={locale} />
              </dd>
            </div>
          </dl>
        </>
      ) : (
        <p className="text-sm text-ink-2">{t('aiEmpty')}</p>
      )}
    </section>
  );
}

/**
 * The preparation-time warning (BE-06 decides when it fires; this box only shows the text it returns).
 * Renders nothing when there is no warning.
 */
export async function PrepWarning({ message }: { message: string | null }) {
  if (!message) return null;
  const t = await getTranslations('callDetails');
  return (
    <div role="alert" className="mb-6 rounded-xl border border-amber/40 bg-amber/10 p-4">
      <p className="text-sm font-semibold text-amber-ink">{t('prepWarningTitle')}</p>
      <p className="mt-1 text-sm text-ink-2">{message}</p>
    </div>
  );
}

/** The archived documents of a call (BE-06 / NG-47), newest retrieval first as the server orders them. */
export async function CallDocumentsList({
  documents,
  locale,
}: {
  documents: CallDocumentView[];
  locale: string;
}) {
  const t = await getTranslations('callDetails');
  if (documents.length === 0) {
    return <p className="text-sm text-ink-2">{t('documentsEmpty')}</p>;
  }
  return (
    <ul className="space-y-3 text-xs sm:text-sm text-ink-2">
      {documents.map((doc) => (
        <li key={doc.id} className="rounded-lg border border-border bg-ground p-3">
          <div className="flex flex-wrap items-center gap-2">
            <span className="font-semibold text-ink">{doc.name}</span>
            <span className="rounded-full border border-border px-2 py-0.5 text-xs text-muted">
              {t(`documentKind.${doc.kind}`)}
            </span>
          </div>
          <p className="mt-1 text-xs text-muted">
            {t('documentRetrieved')}:{' '}
            <ZonedDateTime iso={doc.retrievedAt} zone={CALL_TIME_ZONE} locale={locale} />
          </p>
          <div className="mt-2 flex flex-wrap gap-x-4 gap-y-1 text-xs">
            <a
              href={doc.sourceUrl}
              target="_blank"
              rel="noopener noreferrer"
              className="font-medium text-accent hover:underline"
            >
              {t('documentSource')}
            </a>
            {doc.storageUrl ? (
              <a
                href={doc.storageUrl}
                target="_blank"
                rel="noopener noreferrer"
                className="font-medium text-accent hover:underline"
              >
                {t('documentArchived')}
              </a>
            ) : null}
          </div>
        </li>
      ))}
    </ul>
  );
}

export interface CallChangeEntry {
  id: string;
  /** UTC ISO instant of the change. */
  at: string;
  /** Display name of the person who made the change (BE-07 records it). */
  actor: string;
  /** Plain-language description of what changed. */
  change: string;
  /** The zone the record names for `at` (IANA). Absent or null: shown in UTC, never guessed as Brussels (NG-13 K2-1). */
  tz?: string | null;
}

/** The change history of a call (BE-07 / NG-48), newest first as the server orders it. */
export async function ChangeHistory({
  entries,
  locale,
}: {
  entries: CallChangeEntry[];
  locale: string;
}) {
  const t = await getTranslations('callDetails');
  if (entries.length === 0) {
    return <p className="text-sm text-ink-2">{t('historyEmpty')}</p>;
  }
  return (
    <div className="overflow-x-auto">
      <table className="w-full text-left text-xs sm:text-sm text-ink-2">
        <thead>
          <tr className="border-b border-border text-muted">
            <th scope="col" className="py-2 pr-4 font-semibold">{t('historyWhen')}</th>
            <th scope="col" className="py-2 pr-4 font-semibold">{t('historyWho')}</th>
            <th scope="col" className="py-2 font-semibold">{t('historyWhat')}</th>
          </tr>
        </thead>
        <tbody>
          {entries.map((entry) => {
            return (
              <tr key={entry.id} className="border-b border-border align-top">
                <td className="py-2 pr-4"><ZonedDateTime iso={entry.at} zone={entry.tz ?? null} locale={locale} /></td>
                <td className="py-2 pr-4">{entry.actor}</td>
                <td className="py-2">{entry.change}</td>
              </tr>
            );
          })}
        </tbody>
      </table>
    </div>
  );
}
