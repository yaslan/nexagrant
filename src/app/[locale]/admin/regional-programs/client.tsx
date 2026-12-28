'use client';

import React, { useEffect, useRef, useState, useTransition } from 'react';
import { useRouter } from 'next/navigation';
import { useTranslations } from 'next-intl';
import { agencyLabel } from '@/lib/regional-programs/input';
import { REGIONAL_PROGRAM_ERROR_KEY } from '@/lib/regional-programs/error-keys';
import type { LinkExpectation } from '@/core/contracts/regional-programs';
import type { RegionalProgramView } from '@/lib/regional-programs/view';
import {
  addRegionalProvinceAction,
  removeRegionalProvinceAction,
  setRegionalLinkAction,
  setRegionalPublishedAction,
  type AdminError,
  type AdminResult,
} from './actions';

const ERROR_KEY = {
  ...REGIONAL_PROGRAM_ERROR_KEY,
  invalid_input: 'error_invalid_input',
  invalid_date: 'error_invalid_date',
  future_date: 'error_future_date',
} as const satisfies Record<AdminError, string>;

/** Which form produced the message; the visible copy is drawn under that form (NG-637 B-3). */
type Section = 'provinces' | 'link' | 'publish';
type Feedback = { kind: 'ok' | 'error'; text: string; section: Section };

interface Props {
  programs: RegionalProgramView[];
  provinces: readonly string[];
  unmapped: string[];
  todayUtc: string;
}

/** UTC, `2026-12-28 04:33 UTC`: sunucu ve tarayıcıda aynı metin (hidrasyon uyuşmazlığı olmaz). */
function formatUtc(d: Date | string | null): string | null {
  if (!d) return null;
  const date = typeof d === 'string' ? new Date(d) : d;
  return `${date.toISOString().slice(0, 16).replace('T', ' ')} UTC`;
}

function dateOnly(d: Date | string | null): string | null {
  if (!d) return null;
  const date = typeof d === 'string' ? new Date(d) : d;
  return date.toISOString().slice(0, 10);
}

/** NG-650: the stored link values in the shape the save sends back (`expected`). */
function linkExpectation(p: { officialUrl: string | null; lastVerifiedAt: Date | string | null; verificationNote: string | null }): LinkExpectation {
  return {
    officialUrl: p.officialUrl,
    lastVerifiedAt: p.lastVerifiedAt ? new Date(p.lastVerifiedAt).toISOString() : null,
    verificationNote: p.verificationNote,
  };
}

export default function RegionalProgramsClient({ programs, provinces, unmapped, todayUtc }: Props) {
  const t = useTranslations('adminRegionalPrograms');
  const ownerOf = new Map<string, RegionalProgramView>();
  for (const p of programs) for (const prov of p.provinces) ownerOf.set(prov, p);
  const programById = new Map<string, RegionalProgramView>(programs.map((p) => [p.id, p]));
  const mappedCount = provinces.length - unmapped.length;

  return (
    <div className="space-y-6">
      <section aria-labelledby="rp-summary" className="space-y-2 rounded-xl border border-border bg-surface px-4 py-3">
        <h2 id="rp-summary" className="sr-only">{t('summary_title')}</h2>
        <p className="text-sm font-semibold text-ink" data-testid="rp-mapped-count">
          {t('summary_mapped', { mapped: mappedCount, total: provinces.length })}
        </p>
        {unmapped.length === 0 ? (
          <p className="text-sm text-ink-2">{t('summary_all_mapped')}</p>
        ) : (
          <p className="text-sm font-semibold text-bad" data-testid="rp-unmapped">
            {t('summary_unmapped', { count: unmapped.length, names: unmapped.join(', ') })}
          </p>
        )}
      </section>

      <div className="grid gap-4 md:grid-cols-2">
        {programs.map((p) => (
          <AgencyCard key={p.id} program={p} provinces={provinces} ownerOf={ownerOf} programById={programById} todayUtc={todayUtc} />
        ))}
      </div>
    </div>
  );
}

function AgencyCard({
  program,
  provinces,
  ownerOf,
  programById,
  todayUtc,
}: {
  program: RegionalProgramView;
  provinces: readonly string[];
  ownerOf: Map<string, RegionalProgramView>;
  programById: Map<string, RegionalProgramView>;
  todayUtc: string;
}) {
  const t = useTranslations('adminRegionalPrograms');
  const router = useRouter();
  const [pending, startTransition] = useTransition();
  const [feedback, setFeedback] = useState<Feedback | null>(null);
  const [addValue, setAddValue] = useState('');
  const [removeCandidate, setRemoveCandidate] = useState<string | null>(null);
  const [url, setUrl] = useState(program.officialUrl ?? '');
  const [verifiedDate, setVerifiedDate] = useState(dateOnly(program.lastVerifiedAt) ?? todayUtc);
  const [declared, setDeclared] = useState(false);
  // NG-637 Ö-1: starts with the stored note, so a save that only changes the date sends it back unchanged.
  const [note, setNote] = useState(program.verificationNote ?? '');
  // NG-650: the stored link values this form was drawn from (updated to what this tab saved). Sent with each save so the
  // server refuses a draft made over an older row. Not reset by a router refresh: the draft still rests on these values.
  const [seen, setSeen] = useState<LinkExpectation>(() => linkExpectation(program));
  // NG-637 F-1: the visible copy of the message, to bring it into view.
  const feedbackRef = useRef<HTMLParagraphElement | null>(null);

  // NG-637 F-1: a new message is scrolled into view with the least movement (block 'nearest'): a message that is
  // already on screen does not move the page. Focus is not touched; the one live region is unchanged.
  useEffect(() => {
    const el = feedbackRef.current;
    if (!feedback || !el) return;
    const reduceMotion = typeof window.matchMedia === 'function' && window.matchMedia('(prefers-reduced-motion: reduce)').matches;
    el.scrollIntoView({ block: 'nearest', behavior: reduceMotion ? 'auto' : 'smooth' });
  }, [feedback]);

  const label = agencyLabel(program);
  const canPublish = program.officialUrl !== null && program.lastVerifiedAt !== null;
  const changedAt = formatUtc(program.updatedAt);
  const lastVerified = dateOnly(program.lastVerifiedAt);

  // NG-637 N-4: any agency of the list, also one with no province (ownerOf only knows agencies that have one).
  const programLabelById = (id: string): string | null => {
    const other = programById.get(id);
    return other ? agencyLabel(other) : null;
  };

  const errorText = (res: Extract<AdminResult<unknown>, { ok: false }>, province?: string): string => {
    if (res.error === 'province_already_mapped') {
      const owner = res.programId ? programLabelById(res.programId) : null;
      return t('error_province_already_mapped', { province: province ?? '', agency: owner ?? t('unknown_agency') });
    }
    return t(ERROR_KEY[res.error]);
  };

  const run = <T,>(fn: () => Promise<AdminResult<T>>, onOk: (value: T) => string, section: Section, province?: string) => {
    // NG-637 D-3: the previous message goes first. The live region announces a change of text; the same refusal
    // twice in a row is no change unless the empty state was rendered in between.
    setFeedback(null);
    startTransition(async () => {
      try {
        const res = await fn();
        if (res.ok) {
          setFeedback({ kind: 'ok', text: onOk(res.value), section });
          router.refresh();
        } else {
          setFeedback({ kind: 'error', text: errorText(res, province), section });
        }
      } catch {
        setFeedback({ kind: 'error', text: t('error_generic'), section });
      }
    });
  };

  // NG-637 B-3: the visible copy sits under the form that was used. It is aria-hidden: the one live region at the
  // end of the card (below) announces the text, so a screen reader reads each message once.
  const visibleFeedback = (section: Section) =>
    feedback?.section === section ? (
      <p ref={feedbackRef} aria-hidden="true" className={`text-sm ${feedback.kind === 'error' ? 'font-medium text-bad' : 'text-ink-2'}`}>
        {feedback.text}
      </p>
    ) : null;

  const addProvince = () => {
    if (!addValue) return;
    const province = addValue;
    run(
      () => addRegionalProvinceAction({ programId: program.id, province }),
      () => {
        setAddValue('');
        return t('saved_province_added', { province, agency: label });
      },
      'provinces',
      province
    );
  };

  const confirmRemove = () => {
    if (!removeCandidate) return;
    const province = removeCandidate;
    run(
      () => removeRegionalProvinceAction({ programId: program.id, province }),
      () => {
        setRemoveCandidate(null);
        return t('saved_province_removed', { province, agency: label });
      },
      'provinces',
      province
    );
  };

  const saveLink = () => {
    // The note is always sent. An emptied field clears it on purpose (the server turns '' into null); a note left
    // as it was goes back unchanged (NG-637 Ö-1). Only an omitted field keeps the stored note on the server.
    const sent = note.trim();
    run(
      () => setRegionalLinkAction({ programId: program.id, officialUrl: url, verifiedDate, declaredHttpStatus: 200, note: sent, expected: seen }),
      (saved) => {
        setDeclared(false);
        setNote(sent);
        // The row this tab just wrote is the new baseline: a second save from this tab is not refused by its own change.
        setSeen(linkExpectation(saved));
        return t('saved_link', { agency: label });
      },
      'link'
    );
  };

  const togglePublished = () => {
    const next = !program.published;
    run(
      () => setRegionalPublishedAction({ programId: program.id, published: next }),
      () => (next ? t('saved_published', { agency: label }) : t('saved_unpublished', { agency: label })),
      'publish'
    );
  };

  const addOptions = provinces.filter((p) => !program.provinces.includes(p));
  const statusId = `rp-status-${program.id}`;

  return (
    <article aria-labelledby={`rp-agency-${program.id}`} className="flex flex-col gap-4 rounded-xl border border-border bg-surface p-4" data-testid="rp-agency">
      <header className="space-y-1">
        <div className="flex flex-wrap items-center gap-2">
          <h2 id={`rp-agency-${program.id}`} className="text-lg font-bold text-ink">{label}</h2>
          <span className={program.published ? 'rounded-full bg-accent px-2 py-0.5 text-xs font-semibold text-white' : 'rounded-full border border-border px-2 py-0.5 text-xs font-semibold text-ink-2'}>
            {program.published ? t('published_yes') : t('published_no')}
          </span>
        </div>
        <p className="text-sm text-ink-2">{program.nameTr} · {program.nuts2Code}</p>
        <p className="text-xs text-ink-2">
          {t('last_change', {
            by: program.updatedByName || (program.updatedBy ? t('unknown_actor') : t('never_changed')),
            at: changedAt ?? t('never_changed'),
          })}
        </p>
      </header>

      <section aria-labelledby={`rp-provinces-${program.id}`} className="space-y-2">
        <h3 id={`rp-provinces-${program.id}`} className="text-sm font-semibold text-ink">
          {t('provinces_title', { count: program.provinces.length })}
        </h3>
        {program.provinces.length === 0 ? (
          <p className="text-sm text-ink-2">{t('provinces_none')}</p>
        ) : (
          <ul className="flex flex-wrap gap-2" aria-label={t('provinces_title', { count: program.provinces.length })}>
            {program.provinces.map((prov) => (
              <li key={prov} className="flex items-center gap-1 rounded-md border border-border px-2 py-1 text-sm text-ink">
                <span>{prov}</span>
                <button
                  type="button"
                  onClick={() => {
                    setFeedback(null);
                    setRemoveCandidate(prov);
                  }}
                  disabled={pending}
                  aria-label={t('remove_label', { province: prov })}
                  className="min-h-9 min-w-9 rounded px-1 text-ink-2 hover:text-bad disabled:opacity-50"
                >
                  ×
                </button>
              </li>
            ))}
          </ul>
        )}

        {removeCandidate && (
          <div role="group" aria-label={t('remove_group_label', { province: removeCandidate })} className="space-y-2 rounded-lg border border-bad bg-surface-hover p-3">
            <p className="text-sm text-ink" data-testid="rp-remove-warning">
              {t('remove_confirm', { province: removeCandidate, agency: label })}
            </p>
            <div className="flex flex-wrap gap-2">
              <button type="button" onClick={confirmRemove} disabled={pending} className="min-h-9 rounded-md bg-bad px-3 py-1.5 text-sm font-semibold text-white disabled:opacity-50">
                {pending ? t('removing') : t('remove_confirm_button')}
              </button>
              <button type="button" onClick={() => setRemoveCandidate(null)} disabled={pending} className="min-h-9 rounded-md border border-border px-3 py-1.5 text-sm font-semibold text-ink-2 disabled:opacity-50">
                {t('cancel')}
              </button>
            </div>
          </div>
        )}

        <div className="flex flex-wrap items-end gap-2">
          <label className="flex min-w-0 flex-1 flex-col gap-1 text-sm text-ink-2">
            {t('add_select_label')}
            <select
              value={addValue}
              onChange={(e) => setAddValue(e.target.value)}
              disabled={pending}
              className="min-h-9 w-full rounded-md border border-border bg-surface px-2 py-1.5 text-sm text-ink"
            >
              <option value="">{t('add_placeholder')}</option>
              {addOptions.map((prov) => {
                const owner = ownerOf.get(prov);
                return owner ? (
                  <option key={prov} value={prov} disabled>
                    {t('add_mapped_elsewhere', { province: prov, agency: agencyLabel(owner) })}
                  </option>
                ) : (
                  <option key={prov} value={prov}>{prov}</option>
                );
              })}
            </select>
          </label>
          <button type="button" onClick={addProvince} disabled={pending || !addValue} className="min-h-9 rounded-md bg-accent px-3 py-1.5 text-sm font-semibold text-white disabled:opacity-50">
            {pending && addValue ? t('adding') : t('add_button')}
          </button>
        </div>
        {visibleFeedback('provinces')}
      </section>

      <section aria-labelledby={`rp-link-${program.id}`} className="space-y-3 border-t border-border pt-3">
        <h3 id={`rp-link-${program.id}`} className="text-sm font-semibold text-ink">{t('link_title')}</h3>
        <p className="text-xs text-ink-2" data-testid="rp-verified">
          {lastVerified && program.verifiedHttpStatus !== null
            ? t('verified_line', { date: lastVerified, status: program.verifiedHttpStatus })
            : t('never_verified')}
        </p>
        <div className="grid gap-3 sm:grid-cols-2">
          <label className="flex flex-col gap-1 text-sm text-ink-2 sm:col-span-2">
            {t('link_url')}
            <input
              type="url"
              inputMode="url"
              value={url}
              onChange={(e) => setUrl(e.target.value)}
              disabled={pending}
              className="min-h-9 rounded-md border border-border bg-surface px-2 py-1.5 text-sm text-ink"
            />
          </label>
          <label className="flex flex-col gap-1 text-sm text-ink-2">
            {t('link_date')}
            <input
              type="date"
              value={verifiedDate}
              max={todayUtc}
              onChange={(e) => setVerifiedDate(e.target.value)}
              disabled={pending}
              className="min-h-9 rounded-md border border-border bg-surface px-2 py-1.5 text-sm text-ink"
            />
          </label>
          <label className="flex flex-col gap-1 text-sm text-ink-2">
            {t('link_note')}
            <input
              type="text"
              value={note}
              maxLength={500}
              onChange={(e) => setNote(e.target.value)}
              disabled={pending}
              className="min-h-9 rounded-md border border-border bg-surface px-2 py-1.5 text-sm text-ink"
            />
          </label>
          <label className="flex items-start gap-2 text-sm text-ink sm:col-span-2">
            <input type="checkbox" checked={declared} onChange={(e) => setDeclared(e.target.checked)} disabled={pending} className="mt-1 h-4 w-4" />
            <span>{t('link_declared')}</span>
          </label>
        </div>
        <button
          type="button"
          onClick={saveLink}
          disabled={pending || !declared || url.trim() === '' || verifiedDate === ''}
          className="min-h-9 rounded-md bg-accent px-3 py-1.5 text-sm font-semibold text-white disabled:opacity-50"
        >
          {pending ? t('saving') : t('link_save')}
        </button>
        {visibleFeedback('link')}

        <div className="flex flex-wrap items-center gap-2">
          <button
            type="button"
            onClick={togglePublished}
            disabled={pending || (!program.published && !canPublish)}
            aria-describedby={!program.published && !canPublish ? statusId : undefined}
            className="min-h-9 rounded-md border border-border px-3 py-1.5 text-sm font-semibold text-ink disabled:opacity-50"
          >
            {program.published ? t('unpublish') : t('publish')}
          </button>
          {!program.published && !canPublish && (
            <span id={statusId} className="text-xs text-ink-2">{t('published_needs_link')}</span>
          )}
        </div>
        {visibleFeedback('publish')}
      </section>

      {/* The one announcement per card. Visually hidden: the visible copy sits under the form that was used. */}
      <p role="status" aria-live="polite" className="sr-only">
        {feedback?.text}
      </p>
    </article>
  );
}
