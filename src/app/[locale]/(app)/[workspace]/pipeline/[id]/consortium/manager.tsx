'use client';

import React, { useState, useSyncExternalStore, useTransition } from 'react';
import { useFormatter, useLocale, useTranslations } from 'next-intl';
import { useRouter } from 'next/navigation';
import Link from 'next/link';
import { addSeat, findCandidates, assignSeat, confirmSeat, declineSeat, getConflicts, markOutreachStepSentAction, returnOutreachStepToDraftAction, recordNdaForSeat, withdrawMemberFromSeat } from './actions';
import type { OutreachCalendar, OutreachCalendarDay } from '@/modules/m8/server/outreach-calendar';
import { showsUnconfirmedHint } from '@/modules/m8/outreach-unconfirmed-hint';
import { useActionErrorText } from '@/lib/hooks/use-action-error-text';
import { useGateReasonText } from '@/lib/hooks/use-gate-reason-text';
import { seatBreakdownWriter, seatScoreDimensionScale } from '@/lib/scoring/seat-dimension-scale';
import { dimensionValueText, scoreNumberText } from '@/modules/m8/components/dimension-value';
import { formatMinorWhole } from '@/lib/money';
import type { BudgetShareView } from '@/lib/gates/readiness-records';
import { isBackupFor, seatNamesMember, type G1ConsortiumInputs } from '@/lib/gates/g1-consortium';
import { partnerOrgKey, seatStage, SEAT_STEP_COUNT, type SeatStage } from './seat-view';
import type { SeatDraftView } from './seat-drafts';
import { FirstMessageDelivery, type FirstMessageDeliveryControl } from '@/modules/m1/ui/FirstMessageDelivery';
import { firstMessageDeliveryMode } from '@/modules/m1/outreach';

// Local types matching prisma/schema.prisma — the generated client is not
// available here (see src/types/prisma-override.d.ts). NG-20 F4: the
// `notes`/`invitedAt`/`confirmedAt` fields this type used to carry are not
// columns of ConsortiumSeat and were always undefined.
export type ConsortiumSeat = { id: string; tenantId: string; opportunityId: string; role?: string | null; roleKey?: string; required?: boolean; organizationId: string | null; partnerOrgId?: string | null; status: string };

/**
 * A ranked candidate for a seat: the M8 matcher's row (SeatCandidate), on the 0–100 seat scale.
 * `breakdown` is the stored per-dimension record; its writer is read by seatBreakdownWriter.
 */
export type SeatCandidate = {
  id: string;
  seatId: string;
  organizationId: string;
  /** Read for the backup rule (isBackupFor); the matcher writes organisation rows only today. */
  partnerOrgId?: string | null;
  rank: number;
  score: number;
  breakdown?: Record<string, unknown>;
};

export interface OrgInfo {
  id: string;
  name: string;
  shortName: string | null;
  country: string | null;
  isSme: boolean;
}

/** The M8 matcher's dimensions, in the order the breakdown is rendered (K-579560=A). */
const MATCH_DIMENSIONS = ['topicExperience', 'geographicBalance', 'collabHistory', 'rivalRisk'] as const;

interface Props {
  opportunityId: string;
  seats: ConsortiumSeat[];
  candidates: SeatCandidate[];
  orgMap: Record<string, OrgInfo>;
  /** Organisations with an open partner-search request on this topic. Informational; not in the score. */
  liveDemandOrgIds?: string[];
  /** The viewer's role may confirm seats, decided on the server. The action checks it again. */
  canConfirm?: boolean;
  /**
   * NG-20: the G1 seat conditions for the seats as they are now (`loadG1ConsortiumInputs`), read
   * on the server. `null` = the opportunity is not this tenant's (the page answers not-found before
   * it gets here). A failed read does not reach this prop: the page shows its query-failed notice
   * for the whole screen instead. The screen never works the lists out itself.
   */
  g1?: G1ConsortiumInputs | null;
  /** NG-34 budget share ranges of this opportunity's seats; `null` = the read failed. */
  budgetShares?: BudgetShareView[] | null;
  /** NG-422 (K2-3): DRAFTED follow-up steps per seat id, with their mail text. Read-only here. */
  drafts?: Record<string, SeatDraftView[]>;
  /** NG-19 (FE-3.3): the Gün 1/5/10/14 calendar per seat id (latest series). Read-only except "Gönderdim". */
  calendars?: Record<string, OutreachCalendar>;
  /** NG-19 B-1: the viewer's role may mark a draft sent (`send_first_message`), decided on the server. */
  canMarkOutreachSent?: boolean;
  /**
   * NG-97: the app's own first-message send. `enabled` = the switch `first_message_send_enabled`
   * is on (the page reads it on the server); `fields`/`missing` = lawyer Q7 from the tenant
   * settings. Left out or `enabled: false` = no send control is shown.
   */
  firstMessage?: FirstMessageDeliveryControl;
  /**
   * NG-457: the viewer is a platform admin, decided on the server. Only they can open
   * /admin/cordis, so only they get the link when "Aday Bul" finds no CORDIS data.
   */
  isPlatformAdmin?: boolean;
  /**
   * NG-473: the opportunity's page (where its topic code is edited), built on the server from
   * the workspace. Shown when "Aday Bul" finds no topic code. Left out = no link.
   */
  opportunityHref?: string;
}

type EmptyReason = 'NO_TOPIC' | 'NO_CORDIS_DATA' | 'NO_MATCH';

const noopSubscribe = () => () => {};

/**
 * NG-422 (K2-3): a due time in Europe/Brussels (the call's zone, CLAUDE.md rule 10), plus the
 * viewer's own zone once mounted. The local line is added after mount so the server and the first
 * client render agree (no time zone is set on the app's intl provider).
 */
function DueTime({ iso }: { iso: string }) {
  const t = useTranslations('Consortium');
  const format = useFormatter();
  // Server and first client render: no local line (null). After hydration: the viewer's zone.
  const local = useSyncExternalStore(
    noopSubscribe,
    () => format.dateTime(new Date(iso), { dateStyle: 'medium', timeStyle: 'short' }),
    () => null,
  );
  const brussels = format.dateTime(new Date(iso), {
    dateStyle: 'medium',
    timeStyle: 'short',
    timeZone: 'Europe/Brussels',
  });
  return (
    <time dateTime={iso} data-testid="outreach-due">
      {local ? `${local} (${t('outreach.yourTime')}) · ${brussels} (${t('outreach.brusselsTime')})` : `${brussels} (${t('outreach.brusselsTime')})`}
    </time>
  );
}

/**
 * NG-19 (FE-3.3): the Gün 1 / 5 / 10 / 14 calendar of one seat. Each line is the server's reading of
 * its OutreachStep row (outreach-calendar.ts). "Gönderdim" on a ready draft records that the user sent
 * it from their own mail program; on a send the app could not confirm (NG-577) it records that the mail
 * went out, and "Taslağa al" that it did not. Nothing is sent here, and the rules
 * (reminder cap, close on day 14) are not repeated on screen beyond the one line of text.
 */
function OutreachCalendarView({ calendar, canMark }: { calendar: OutreachCalendar; canMark: boolean }) {
  const t = useTranslations('Consortium');
  const errorText = useActionErrorText();
  const router = useRouter();
  const [isPending, startTransition] = useTransition();
  const [marked, setMarked] = useState<Record<string, true>>({});
  const [failed, setFailed] = useState<string | null>(null);

  const lineOf = (d: OutreachCalendarDay) => (marked[d.stepId] ? 'MARKED_SENT' : d.line);

  const markSent = (stepId: string) => {
    setFailed(null);
    startTransition(async () => {
      try {
        const result = await markOutreachStepSentAction(stepId);
        if (result.ok) {
          setMarked((m) => ({ ...m, [stepId]: true }));
          router.refresh();
        } else {
          setFailed(t('outreach.calendar.markFailed'));
        }
      } catch (e) {
        // A role refusal and a pilot refusal get their own sentence (useActionErrorText); the rest keeps the line.
        setFailed(errorText(e, t('outreach.calendar.markFailed')));
      }
    });
  };

  const returnToDraft = (stepId: string) => {
    setFailed(null);
    startTransition(async () => {
      try {
        const result = await returnOutreachStepToDraftAction(stepId);
        if (result.ok) router.refresh();
        else setFailed(t('outreach.calendar.returnFailed'));
      } catch (e) {
        setFailed(errorText(e, t('outreach.calendar.returnFailed')));
      }
    });
  };

  return (
    <section aria-labelledby={`${calendar.seatId}-calendar`} data-testid="seat-outreach-calendar" className="px-5 pb-5 text-xs">
      <h3 id={`${calendar.seatId}-calendar`} className="text-muted font-semibold mb-1">
        {t('outreach.calendar.title')}
      </h3>
      <p className="text-muted mb-2">
        {t('outreach.calendar.rule', { max: calendar.rule.maxReminders, closeDay: calendar.rule.closeDay })}
      </p>
      <ol className="space-y-1.5">
        {calendar.days.map((d) => {
          const line = lineOf(d);
          return (
            <li key={d.stepId} data-testid="outreach-calendar-day" data-day={d.day} data-line={line} className="flex flex-col sm:flex-row sm:items-center justify-between gap-2">
              <div className="min-w-0">
                <span className="font-semibold text-ink">{t('outreach.calendar.day', { day: d.day })}</span>
                <span className="ml-2 text-ink-2">· {t(`outreach.calendar.line.${line}`)}</span>
                <div className="text-muted">
                  {t('outreach.dueLabel')}: <DueTime iso={d.dueAt} />
                </div>
                {showsUnconfirmedHint(line, canMark, d) && (
                  <p data-testid="outreach-unconfirmed-hint" className="text-amber-ink">
                    {t('outreach.calendar.unconfirmedHint')}
                  </p>
                )}
              </div>
              {canMark && line !== 'MARKED_SENT' && (d.markable || d.draftable) && (
                <div className="flex shrink-0 flex-wrap gap-2 self-start sm:self-auto">
                  {d.markable && (
                    <button
                      type="button"
                      onClick={() => markSent(d.stepId)}
                      disabled={isPending}
                      data-testid="outreach-mark-sent"
                      className="rounded-md border border-border px-3 py-1.5 font-semibold text-ink hover:bg-ink/5 disabled:opacity-60"
                    >
                      {t('outreach.calendar.markSent')}
                      <span className="sr-only"> · {t('outreach.calendar.day', { day: d.day })}</span>
                    </button>
                  )}
                  {d.draftable && (
                    <button
                      type="button"
                      onClick={() => returnToDraft(d.stepId)}
                      disabled={isPending}
                      data-testid="outreach-return-to-draft"
                      className="rounded-md border border-border px-3 py-1.5 font-semibold text-ink hover:bg-ink/5 disabled:opacity-60"
                    >
                      {t('outreach.calendar.returnToDraft')}
                      <span className="sr-only"> · {t('outreach.calendar.day', { day: d.day })}</span>
                    </button>
                  )}
                </div>
              )}
            </li>
          );
        })}
      </ol>
      {failed && (
        <p role="alert" data-testid="outreach-mark-sent-failed" className="mt-2 text-amber-ink">
          {failed}
        </p>
      )}
    </section>
  );
}

/** ISO-2 code chip; the full name is the tooltip. No flag emoji: Windows renders it as letters. */
function CountryChip({ code, testId }: { code: string | null; testId?: string }) {
  const t = useTranslations('Consortium');
  const locale = useLocale();
  if (!code) return <span className="text-muted text-xs">{t('noCountry')}</span>;
  let name: string | undefined;
  try {
    name = new Intl.DisplayNames([locale], { type: 'region' }).of(code.toUpperCase());
  } catch {
    name = undefined;
  }
  return (
    <span
      data-testid={testId}
      title={name}
      className="ml-2 inline-block font-mono text-[11px] leading-none px-1.5 py-1 rounded border border-border text-ink-2"
    >
      {code.toUpperCase()}
    </span>
  );
}

/** Three bars, the step name in words, `aria-current` on the current one: colour alone says nothing. */
function StageSteps({ stage, candidateCount }: { stage: SeatStage; candidateCount: number }) {
  const t = useTranslations('Consortium');
  if (stage.kind === 'declined' || stage.kind === 'unknown') {
    return (
      <span className="inline-block text-xs font-semibold px-2 py-1 rounded-md bg-bad/10 text-bad-ink">
        {t(`stage.${stage.kind}`)}
      </span>
    );
  }
  const label = t(`stage.${stage.kind}`);
  const hint =
    stage.kind === 'candidate'
      ? t('stage.candidateHint', { count: candidateCount })
      : stage.kind === 'open'
        ? t('stage.openHint')
        : stage.kind === 'invited'
          ? t('stage.invitedHint')
          : null;
  return (
    <div>
      <ol className="flex gap-1" aria-label={t('stage.aria', { label, step: stage.step, total: SEAT_STEP_COUNT })}>
        {Array.from({ length: SEAT_STEP_COUNT }, (_, i) => {
          const n = i + 1;
          const done = n < stage.step || (stage.kind === 'confirmed' && n === stage.step);
          const current = n === stage.step && stage.kind !== 'confirmed';
          return (
            <li
              key={n}
              aria-current={current ? 'step' : undefined}
              className={`h-1.5 w-10 rounded-full ${done ? 'bg-ok' : current ? 'bg-accent' : 'bg-border'}`}
            />
          );
        })}
      </ol>
      <div className="mt-1.5 text-xs">
        <span className="font-semibold text-ink">{label}</span>
        {hint && <span className="text-muted"> · {hint}</span>}
      </div>
    </div>
  );
}

// Keys only — the labels used to be hardcoded English, so a Turkish page showed
// "+ Research Partner" directly under the heading "Araştırma Ortağı".
const ROLE_OPTIONS = [
  { key: 'coordinator' },
  { key: 'research' },
  { key: 'industry' },
  { key: 'end_user' },
  { key: 'widening' },
  { key: 'dissemination' },
];

const statusColors: Record<string, string> = {
  OPEN: 'bg-ground text-muted border border-border',
  CANDIDATE: 'bg-accent/15 text-accent-ink border border-accent/20',
  INVITED: 'bg-amber/15 text-amber border border-amber/20',
  CONFIRMED: 'bg-ok/15 text-ok border border-ok/20',
  DECLINED: 'bg-bad/15 text-bad border border-bad/20',
};

const UNKNOWN_STATUS_STYLE = 'bg-ground text-muted border border-border';

const ROLE_LABEL_KEYS: Record<string, string> = {
  coordinator: 'role.coordinator',
  research: 'role.research',
  industry: 'role.industry',
  end_user: 'role.end_user',
  widening: 'role.widening',
  dissemination: 'role.dissemination',
};

/** `id` of a seat row, the target of the role links in the G1 band. */
function seatAnchorId(roleKey: string): string {
  return `consortium-seat-${roleKey}`;
}

/** Role names from the G1 band, each a link that moves focus to that seat's row. */
function RoleLinks({ roleKeys, roleLabel }: { roleKeys: string[]; roleLabel: (key: string) => string }) {
  return (
    <ul className="mt-1 flex flex-wrap gap-x-3 gap-y-1">
      {roleKeys.map((key) => (
        <li key={key}>
          <a
            href={`#${seatAnchorId(key)}`}
            onClick={(e) => {
              const row = document.getElementById(seatAnchorId(key));
              if (!row) return;
              e.preventDefault();
              row.scrollIntoView({ block: 'center' });
              row.focus();
            }}
            className="underline underline-offset-2 font-semibold inline-flex items-center min-h-6 rounded focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-current"
          >
            {roleLabel(key)}
          </a>
        </li>
      ))}
    </ul>
  );
}

/**
 * NG-20: the G1 gate's consortium conditions for the seats as they are now. No rule is applied
 * here: the lists come from `loadG1ConsortiumInputs` (src/lib/gates/g1-consortium.ts), the same
 * seat rules `evaluateGate` uses. A missing letter of intent is a blocker only while the gate
 * requires letters (`letterOfIntentRequired`); otherwise it is shown as information.
 */
function G1Band({
  g1,
  roleLabel,
  seatTag,
}: {
  g1: G1ConsortiumInputs | null;
  roleLabel: (key: string) => string;
  /** NG-401 K3-4: names one seat (its organisation, else its place among the role's seats). */
  seatTag: (seatId: string) => string;
}) {
  const t = useTranslations('Consortium');
  const reasonText = useGateReasonText();
  if (!g1) {
    return (
      <p data-testid="consortium-g1-none" className="mb-6 rounded-xl border border-border bg-ground p-4 text-sm text-ink-2">
        {t('g1.unavailable')}
      </p>
    );
  }
  if (g1.criticalSeatsCount === 0) {
    return (
      <p data-testid="consortium-g1-no-critical" className="mb-6 rounded-xl border border-border bg-ground p-4 text-sm text-ink-2">
        {t('g1.noCriticalSeats')}
      </p>
    );
  }
  const unfilled = g1.unfilledCriticalRoles;
  const noBackup = g1.criticalRolesWithoutBackup;
  const noLetter = g1.criticalRolesWithoutLoi;
  const letterBlocks = g1.letterOfIntentRequired && noLetter.length > 0;
  // NG-391: one entry per seat (a role can hold two seats); the band counts seats, not roles.
  const noShare = g1.criticalSeatsWithoutAgreedShare ?? [];
  const shareBlocks = g1.budgetShareRequired && noShare.length > 0;
  // NG-391: shares not read (null) are unknown, not agreed: with the rule on the band is not "clear".
  const shareUnknown = g1.budgetShareRequired && g1.criticalSeatsWithoutAgreedShare === null;
  const clear = unfilled.length === 0 && noBackup.length === 0 && !letterBlocks && !shareBlocks && !shareUnknown;
  return (
    <section aria-labelledby="consortium-g1-heading" className="mb-6 space-y-3">
      <h2 id="consortium-g1-heading" className="sr-only">{t('g1.heading')}</h2>
      {clear && (
        <div data-testid="consortium-g1-clear" className="rounded-xl border border-ok/30 bg-ok/10 p-4 text-sm text-ok-ink">
          <p className="font-semibold">{t('g1.clear')}</p>
        </div>
      )}
      {unfilled.length > 0 && (
        <div data-testid="consortium-g1-unfilled" className="rounded-xl border border-bad/30 bg-bad/10 p-4 text-sm text-bad-ink">
          <p className="font-bold">
            <span aria-hidden="true">⚠ </span>
            {t('g1.unfilledTitle', { count: unfilled.length })}
          </p>
          <RoleLinks roleKeys={unfilled} roleLabel={roleLabel} />
        </div>
      )}
      {noBackup.length > 0 && (
        <div data-testid="consortium-g1-no-backup" className="rounded-xl border border-amber/30 bg-amber/10 p-4 text-sm text-amber-ink">
          <p className="font-bold">{t('g1.noBackupTitle', { count: noBackup.length })}</p>
          <RoleLinks roleKeys={noBackup} roleLabel={roleLabel} />
        </div>
      )}
      {noLetter.length > 0 &&
        (letterBlocks ? (
          <div data-testid="consortium-g1-loi-blocker" className="rounded-xl border border-bad/30 bg-bad/10 p-4 text-sm text-bad-ink">
            <p className="font-bold">
              <span aria-hidden="true">⚠ </span>
              {t('g1.loiBlockerTitle', { count: noLetter.length })}
            </p>
            <RoleLinks roleKeys={noLetter} roleLabel={roleLabel} />
            <p className="mt-2 text-xs">{t('g1.loiBlockerNote')}</p>
          </div>
        ) : (
          <div data-testid="consortium-g1-loi-info" className="rounded-xl border border-border bg-ground p-4 text-sm text-ink-2">
            <p className="font-semibold text-ink">
              <span aria-hidden="true">ⓘ </span>
              {t('g1.loiInfoTitle', { count: noLetter.length })}
            </p>
            <RoleLinks roleKeys={noLetter} roleLabel={roleLabel} />
            <p className="mt-2 text-xs text-muted">{t('g1.loiInfoNote')}</p>
          </div>
        ))}
      {/* NG-401 K3-3: shares not read (null) said in words, on either rule setting. */}
      {g1.criticalSeatsWithoutAgreedShare === null && (
        <div data-testid="consortium-g1-share-unread" className="rounded-xl border border-amber/30 bg-amber/10 p-4 text-sm text-amber-ink">
          <p className="font-bold">
            <span aria-hidden="true">⚠ </span>
            {t('g1.shareUnreadTitle')}
          </p>
          <p className="mt-1 text-xs">{t('g1.shareUnreadNote')}</p>
        </div>
      )}
      {noShare.length > 0 &&
        (shareBlocks ? (
          // NG-391: the gate's own sentence for each refusal (G1_NO_AGREED_BUDGET_SHARE), not a copy.
          <div data-testid="consortium-g1-share-blocker" className="rounded-xl border border-bad/30 bg-bad/10 p-4 text-sm text-bad-ink">
            <p className="font-bold">
              <span aria-hidden="true">⚠ </span>
              {t('g1.shareBlockerTitle', { count: noShare.length })}
            </p>
            <ul className="mt-1 list-disc list-inside space-y-0.5">
              {noShare.map((s) => (
                <li key={s.seatId} data-testid="consortium-g1-share-reason">
                  {reasonText({ code: 'G1_NO_AGREED_BUDGET_SHARE', values: { role: s.roleKey } })}
                  {/* NG-401 K3-4: two seats in one role give the same sentence; the tag tells them apart. */}
                  <span className="block text-xs text-muted" data-testid="consortium-g1-share-seat">
                    {seatTag(s.seatId)}
                  </span>
                </li>
              ))}
            </ul>
            <RoleLinks roleKeys={[...new Set(noShare.map((s) => s.roleKey))]} roleLabel={roleLabel} />
            <p className="mt-2 text-xs">{t('g1.shareBlockerNote')}</p>
          </div>
        ) : (
          <div data-testid="consortium-g1-share-info" className="rounded-xl border border-border bg-ground p-4 text-sm text-ink-2">
            <p className="font-semibold text-ink">
              <span aria-hidden="true">ⓘ </span>
              {t('g1.shareInfoTitle', { count: noShare.length })}
            </p>
            <RoleLinks roleKeys={[...new Set(noShare.map((s) => s.roleKey))]} roleLabel={roleLabel} />
            <p className="mt-2 text-xs text-muted">{t('g1.shareInfoNote')}</p>
          </div>
        ))}
      {/* NG-390: the NDA of each critical seat with a member and none on file. Blocks only with the rule on. */}
      {(g1.criticalSeatsWithoutNda ?? []).length > 0 && (
        <div
          data-testid={g1.ndaRequired ? 'consortium-g1-nda-blocker' : 'consortium-g1-nda-info'}
          className={`rounded-xl border p-4 text-sm ${g1.ndaRequired ? 'border-bad/30 bg-bad/10 text-bad-ink' : 'border-border bg-ground text-ink-2'}`}
        >
          <p className="font-bold">
            {g1.ndaRequired && <span aria-hidden="true">⚠ </span>}
            {t('nda.missing')}
          </p>
          <ul className="mt-1 list-disc list-inside space-y-0.5">
            {(g1.criticalSeatsWithoutNda ?? []).map((s) => (
              <li key={s.seatId} data-testid="consortium-g1-nda-reason">
                {reasonText({ code: 'G1_NO_NDA', values: { role: s.roleKey } })}
                <span className="block text-xs text-muted">{seatTag(s.seatId)}</span>
              </li>
            ))}
          </ul>
          <p className="mt-2 text-xs">{g1.ndaRequired ? t('nda.ruleOn') : t('nda.ruleOff')}</p>
        </div>
      )}
      <p data-testid="consortium-g1-source" className="text-xs text-muted">
        {t('g1.source')}
      </p>
    </section>
  );
}

export default function ConsortiumManager({ opportunityId, seats: initSeats, candidates: initCandidates, orgMap, canConfirm = false, liveDemandOrgIds = [], g1 = null, budgetShares = [], drafts = {}, calendars = {}, canMarkOutreachSent = false, firstMessage, isPlatformAdmin = false, opportunityHref }: Props) {
  const liveDemand = new Set(liveDemandOrgIds);
  const t = useTranslations('Consortium');
  const format = useFormatter();
  const locale = useLocale();
  const roleLabelOf = (key: string) => {
    const k = ROLE_LABEL_KEYS[key];
    return k ? t(k) : key ? key.replace(/_/g, ' ') : t('role.unknown');
  };
  const unfilled = new Set(g1?.unfilledCriticalRoles ?? []);
  const noBackup = new Set(g1?.criticalRolesWithoutBackup ?? []);
  const noLetter = new Set(g1?.criticalRolesWithoutLoi ?? []);
  const letterRequired = g1?.letterOfIntentRequired === true;
  // NG-391: keyed by seat id, not role: an agreed seat must not carry the blocker of another seat in its role.
  const noShareSeats = new Set((g1?.criticalSeatsWithoutAgreedShare ?? []).map((s) => s.seatId));
  const shareRequired = g1?.budgetShareRequired === true;
  // NG-390: critical seats with a member and no NDA on file (the rule is `ndaRequired`, shown in the band).
  const noNdaSeats = new Set((g1?.criticalSeatsWithoutNda ?? []).map((s) => s.seatId));
  const shareBySeat = new Map((budgetShares ?? []).map((s) => [s.seatId, s]));
  const [seats, setSeats] = useState(initSeats);
  const [candidateMap, setCandidateMap] = useState<Record<string, SeatCandidate[]>>(() => {
    const map: Record<string, SeatCandidate[]> = {};
    for (const c of initCandidates) {
      // Same reason as the admin module map: the bucket is held in a local
      // because writing it back through the index does not narrow the read.
      const seatCandidates = map[c.seatId] ?? [];
      seatCandidates.push(c);
      map[c.seatId] = seatCandidates;
    }
    return map;
  });
  // NG-457: why the last "Aday Bul" of a seat found nobody; cleared when it finds someone.
  const [emptyReasonMap, setEmptyReasonMap] = useState<Record<string, EmptyReason>>({});
  const [conflicts, setConflicts] = useState<string[]>([]);
  const [isPending, startTransition] = useTransition();
  const [expandedSeat, setExpandedSeat] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  // NG-390: the seat whose withdrawal form is open, and the reason typed in it.
  const [withdrawSeatId, setWithdrawSeatId] = useState<string | null>(null);
  const [withdrawReason, setWithdrawReason] = useState('');
  const router = useRouter();
  const errorText = useActionErrorText();

  /** NG-401 K3-4: the organisation of a seat, else its place among the seats of the same role. */
  const seatTagOf = (seatId: string): string => {
    const seat = seats.find((s) => s.id === seatId);
    if (!seat) return t('g1.shareSeatNumber', { number: '?' });
    const org = seat.organizationId ? orgMap[seat.organizationId] : undefined;
    if (org) return t('g1.shareSeatOrg', { org: org.shortName || org.name });
    const sameRole = seats.filter((s) => s.roleKey === seat.roleKey);
    return t('g1.shareSeatNumber', { number: sameRole.indexOf(seat) + 1 });
  };

  /** A pilot refusal is said on the page; any other error goes on to the error boundary, as before. */
  const refuse = (err: unknown) => {
    const text = errorText(err, null);
    if (text === null) throw err;
    setActionError(text);
  };

  const handleAddSeat = (roleKey: string) => {
    setActionError(null);
    startTransition(async () => {
      let seat: Awaited<ReturnType<typeof addSeat>>;
      try {
        seat = await addSeat(opportunityId, roleKey);
      } catch (err) {
        refuse(err);
        return;
      }
      if (seat) {
        setSeats(prev => [...prev, seat as unknown as ConsortiumSeat]);
      }
    });
  };

  const handleFindCandidates = async (seatId: string) => {
    setExpandedSeat(seatId);
    setActionError(null);
    startTransition(async () => {
      let result: Awaited<ReturnType<typeof findCandidates>>;
      try {
        result = await findCandidates(seatId);
      } catch (err) {
        refuse(err);
        return;
      }
      const { candidates: results, reason } = result;
      setEmptyReasonMap(prev => {
        const next = { ...prev };
        if (reason) next[seatId] = reason;
        else delete next[seatId];
        return next;
      });
      // NG-100 B-3: an empty pass writes and clears nothing on the server, so the rows the seat
      // already holds stay on screen too; the reason line says why nothing new came.
      if (results.length > 0) {
        setCandidateMap(prev => ({
          ...prev,
          [seatId]: results.map((r) => ({
            id: r.id,
            seatId,
            organizationId: r.organizationId,
            score: r.score,
            breakdown: r.breakdown,
            rank: r.rank,
          })),
        }));
      }

      const c = await getConflicts(opportunityId);
      setConflicts(c);
    });
  };

  const handleAssign = (seatId: string, orgId: string) => {
    setActionError(null);
    startTransition(async () => {
      try {
        // `success: false` is a refused invite (not a candidate of this seat,
        // or the seat is confirmed): the row must not turn INVITED on screen.
        const { success } = await assignSeat(seatId, orgId);
        if (!success) return;
      } catch (err) {
        refuse(err);
        return;
      }
      setSeats(prev =>
        prev.map(s => (s.id === seatId ? { ...s, organizationId: orgId, status: 'INVITED' } : s))
      );
      const c = await getConflicts(opportunityId);
      setConflicts(c);
    });
  };

  const handleConfirm = (seatId: string, orgId: string) => {
    setActionError(null);
    startTransition(async () => {
      let answer: Awaited<ReturnType<typeof confirmSeat>>;
      try {
        answer = await confirmSeat(seatId, opportunityId, orgId);
      } catch (err) {
        refuse(err);
        return;
      }
      // Only the server's ok turns the seat CONFIRMED on screen.
      if (!answer.ok) {
        setActionError(t(answer.code));
        return;
      }
      setSeats(prev => prev.map(s => (s.id === seatId ? { ...s, status: 'CONFIRMED' } : s)));
      const c = await getConflicts(opportunityId);
      setConflicts(c);
    });
  };

  // NG-420 (NG-53 K2-1): the organisation refused. The server decides (`declineSeat`); the seat turns
  // DECLINED on screen only on its ok.
  const handleDecline = (seatId: string, orgId: string) => {
    setActionError(null);
    startTransition(async () => {
      let answer: Awaited<ReturnType<typeof declineSeat>>;
      try {
        answer = await declineSeat(seatId, opportunityId, orgId);
      } catch (err) {
        refuse(err);
        return;
      }
      if (!answer.ok) {
        setActionError(t(answer.code));
        return;
      }
      setSeats(prev => prev.map(s => (s.id === seatId ? { ...s, status: 'DECLINED' } : s)));
    });
  };

  // NG-390 (K-589950 = A): the NDA of a seated member. The server decides; the G1 band is read again
  // from the page on its ok, so the band and the seat agree.
  const handleRecordNda = (seatId: string, orgId: string) => {
    setActionError(null);
    startTransition(async () => {
      let answer: Awaited<ReturnType<typeof recordNdaForSeat>>;
      try {
        answer = await recordNdaForSeat(seatId, opportunityId, orgId);
      } catch (err) {
        refuse(err);
        return;
      }
      if (!answer.ok) {
        setActionError(t('actionFailed'));
        return;
      }
      router.refresh();
    });
  };

  // NG-390 (K-589952 = A): the member withdraws. The seat reopens on screen only on the server's ok; the
  // G1 band is read again because the withdrawal re-ran G1 on the server.
  const handleWithdraw = (seatId: string, orgId: string) => {
    const reason = withdrawReason.trim();
    if (reason === '') {
      setActionError(t('withdraw.reasonRequired'));
      return;
    }
    setActionError(null);
    startTransition(async () => {
      let answer: Awaited<ReturnType<typeof withdrawMemberFromSeat>>;
      try {
        answer = await withdrawMemberFromSeat(seatId, opportunityId, orgId, reason);
      } catch (err) {
        refuse(err);
        return;
      }
      if (!answer.ok) {
        setActionError(answer.code === 'SEAT_NOT_MEMBER' ? t('withdraw.seatNotWithdrawable') : t('actionFailed'));
        return;
      }
      setSeats(prev =>
        prev.map(s => (s.id === seatId ? { ...s, status: 'OPEN', organizationId: null } : s))
      );
      setWithdrawSeatId(null);
      setWithdrawReason('');
      router.refresh();
    });
  };

  return (
    <div>
      {actionError && (
        <p role="alert" className="bg-bad/10 border border-bad/30 rounded-xl p-4 mb-6 text-sm font-semibold text-bad">
          {actionError}
        </p>
      )}
      {/* Conflict Warnings */}
      {conflicts.length > 0 && (
        <div className="bg-bad/10 border border-bad/30 rounded-xl p-4 mb-6">
          <h3 className="font-bold text-bad mb-2">
            <span aria-hidden="true">⚠ </span>
            {t('conflict')}
          </h3>
          <ul className="list-disc list-inside text-xs text-bad">
            {conflicts.map((c, i) => (
              <li key={i}>{c}</li>
            ))}
          </ul>
        </div>
      )}

      <G1Band g1={g1} roleLabel={roleLabelOf} seatTag={seatTagOf} />

      {/* Role Matrix / Seats */}
      <div className="space-y-4 mb-8">
        {seats.map((seat) => {
          const org = seat.organizationId
            ? orgMap[seat.organizationId]
            : seat.partnerOrgId
              ? orgMap[partnerOrgKey(seat.partnerOrgId)]
              : null;
          const seatCandidates = candidateMap[seat.id] || [];
          const isExpanded = expandedSeat === seat.id;
          const rawRoleKey = (seat).roleKey || seat.role || '';
          const roleLabel = roleLabelOf(rawRoleKey);
          const statusLabel = statusColors[seat.status] ? t(`status.${seat.status}`) : t('status.unknown');
          const statusStyle = statusColors[seat.status] || UNKNOWN_STATUS_STYLE;
          const critical = seat.required !== false;
          const isGap = unfilled.has(rawRoleKey);
          const stage = seatStage(seat.status, seatCandidates.length);
          // Display filter only: the first listed candidate that is not the seat's holder.
          // Whether the seat *has* a backup is the gate's answer (noBackup), not this.
          // A seat with no holder yet has candidates, not a backup: the list below shows them.
          // The gate's own rule (isBackupFor), so the screen and the G1 decision cannot disagree.
          // The drawer names organisation rows only, so a partner-only candidate is not shown here.
          const backup = seatNamesMember(seat)
            ? seatCandidates.find((c) => c.organizationId && isBackupFor(c, seat))
            : undefined;
          const backupOrg = backup ? orgMap[backup.organizationId] : undefined;
          const share = shareBySeat.get(seat.id);

          return (
            <div
              key={seat.id}
              id={rawRoleKey ? seatAnchorId(rawRoleKey) : undefined}
              tabIndex={-1}
              data-testid={`m8-builder-seat-${rawRoleKey}`}
              className={`border border-border rounded-xl bg-surface overflow-hidden shadow-2xs focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-accent ${isGap ? 'border-l-4 border-l-bad' : ''}`}
            >
              <div className="p-5 flex flex-col sm:flex-row justify-between items-start sm:items-center gap-4">
                <div className="flex flex-wrap items-center gap-3">
                  <div className="font-bold text-ink capitalize text-sm">{roleLabel}</div>
                  <span
                    className={`text-[10px] font-bold tracking-wide px-2 py-0.5 rounded-md border ${critical ? 'border-bad/30 text-bad-ink' : 'border-border text-muted'}`}
                  >
                    {critical ? t('tag.critical') : t('tag.optional')}
                  </span>
                  <span className={`text-[10px] font-bold px-2 py-0.5 rounded-md ${statusStyle}`}>
                    {statusLabel}
                  </span>
                  {critical && noLetter.has(rawRoleKey) && (
                    <span
                      data-testid="seat-loi-missing"
                      data-blocking={letterRequired ? 'true' : 'false'}
                      className={`text-[10px] font-bold px-2 py-0.5 rounded-md border ${letterRequired ? 'border-bad/30 bg-bad/10 text-bad-ink' : 'border-border bg-ground text-ink-2'}`}
                    >
                      {letterRequired ? t('loi.missingBlocker') : t('loi.missingInfo')}
                    </span>
                  )}
                  {critical && noShareSeats.has(seat.id) && (
                    <span
                      data-testid="seat-share-unagreed"
                      data-blocking={shareRequired ? 'true' : 'false'}
                      className={`text-[10px] font-bold px-2 py-0.5 rounded-md border ${shareRequired ? 'border-bad/30 bg-bad/10 text-bad-ink' : 'border-border bg-ground text-ink-2'}`}
                    >
                      {shareRequired ? t('budget.unagreedBlocker') : t('budget.unagreedInfo')}
                    </span>
                  )}
                </div>

                <div className="flex items-center gap-3">
                  {seat.organizationId && !org ? (
                    // Invited on this render: the map arrives with the next page load.
                    <div className="text-xs font-semibold text-ink">{seat.organizationId}</div>
                  ) : org ? (
                    <div className="text-xs text-ink-2">
                      <span className="font-semibold text-ink">{org.shortName || org.name}</span>
                      <CountryChip code={org.country} testId="seat-country" />
                      {org.isSme && <span className="ml-2 text-[10px] bg-accent/15 text-accent-ink px-1.5 py-0.5 rounded font-bold">SME</span>}
                    </div>
                  ) : (
                    <button
                      onClick={() => handleFindCandidates(seat.id)}
                      disabled={isPending}
                      className="text-xs bg-accent text-white px-3.5 py-1.5 rounded-lg hover:opacity-90 disabled:opacity-50 font-semibold shadow-2xs transition"
                    >
                      {isPending && isExpanded ? `⏳ ${t('computing')}` : `🔍 ${t('findCandidates')}`}
                    </button>
                  )}
                  {canConfirm && seat.status === 'INVITED' && seat.organizationId && (
                    <button
                      data-testid="m8-builder-seat-confirm"
                      onClick={() => handleConfirm(seat.id, seat.organizationId as string)}
                      disabled={isPending}
                      className="text-xs bg-ok text-white font-semibold px-3 py-1.5 rounded-lg hover:opacity-90 disabled:opacity-50 transition shadow-2xs"
                    >
                      {t('confirmParticipation')}
                    </button>
                  )}
                  {canConfirm && seat.status === 'INVITED' && seat.organizationId && (
                    <button
                      data-testid="m8-builder-seat-decline"
                      onClick={() => handleDecline(seat.id, seat.organizationId as string)}
                      disabled={isPending}
                      className="text-xs border border-bad/30 text-bad font-semibold px-3 py-1.5 rounded-lg hover:bg-bad/10 disabled:opacity-50 transition"
                    >
                      {t('declineInvitation')}
                    </button>
                  )}
                  {canConfirm && seat.organizationId && critical && noNdaSeats.has(seat.id) && (
                    <button
                      data-testid="m8-builder-seat-record-nda"
                      onClick={() => handleRecordNda(seat.id, seat.organizationId as string)}
                      disabled={isPending}
                      className="text-xs border border-border text-ink font-semibold px-3 py-1.5 rounded-lg hover:bg-ground disabled:opacity-50 transition"
                    >
                      {t('nda.record')}
                    </button>
                  )}
                  {canConfirm && seat.organizationId && (seat.status === 'INVITED' || seat.status === 'CONFIRMED') && (
                    <button
                      data-testid="m8-builder-seat-withdraw"
                      onClick={() => {
                        setActionError(null);
                        setWithdrawReason('');
                        setWithdrawSeatId(withdrawSeatId === seat.id ? null : seat.id);
                      }}
                      disabled={isPending}
                      className="text-xs border border-bad/30 text-bad font-semibold px-3 py-1.5 rounded-lg hover:bg-bad/10 disabled:opacity-50 transition"
                    >
                      {t('withdraw.action')}
                    </button>
                  )}
                  {withdrawSeatId === seat.id && seat.organizationId && (
                    <div data-testid="m8-builder-seat-withdraw-form" className="w-full flex flex-col gap-2">
                      <label className="text-xs font-semibold text-ink" htmlFor={`withdraw-reason-${seat.id}`}>
                        {t('withdraw.reasonLabel')}
                      </label>
                      <input
                        id={`withdraw-reason-${seat.id}`}
                        data-testid="m8-builder-seat-withdraw-reason"
                        value={withdrawReason}
                        maxLength={500}
                        onChange={(e) => setWithdrawReason(e.target.value)}
                        className="text-xs border border-border rounded-lg px-3 py-1.5 bg-surface text-ink"
                      />
                      <div className="flex gap-2">
                        <button
                          data-testid="m8-builder-seat-withdraw-submit"
                          onClick={() => handleWithdraw(seat.id, seat.organizationId as string)}
                          disabled={isPending}
                          className="text-xs bg-bad text-white font-semibold px-3 py-1.5 rounded-lg hover:opacity-90 disabled:opacity-50 transition"
                        >
                          {t('withdraw.action')}
                        </button>
                        <button
                          onClick={() => setWithdrawSeatId(null)}
                          className="text-xs border border-border text-ink-2 font-semibold px-3 py-1.5 rounded-lg hover:bg-ground transition"
                        >
                          {t('withdraw.cancel')}
                        </button>
                      </div>
                    </div>
                  )}
                </div>
              </div>

              {/* NG-20: stage, backup and budget share. Three cells, stacked on a phone. */}
              <dl className="px-5 pb-4 grid grid-cols-1 sm:grid-cols-3 gap-4 text-xs">
                <div>
                  <dt className="text-muted font-semibold mb-1.5">{t('stage.label')}</dt>
                  <dd><StageSteps stage={stage} candidateCount={seatCandidates.length} /></dd>
                </div>
                <div>
                  <dt className="text-muted font-semibold mb-1.5">{t('backup.label')}</dt>
                  <dd data-testid="seat-backup" className="text-ink-2">
                    {critical && noBackup.has(rawRoleKey) ? (
                      <span className="inline-block font-semibold px-2 py-1 rounded-md bg-bad/10 text-bad-ink">
                        {t('backup.none')}
                      </span>
                    ) : backup ? (
                      <>
                        <span className="font-semibold text-ink">
                          {backupOrg?.shortName || backupOrg?.name || backup.organizationId}
                        </span>
                        <CountryChip code={backupOrg?.country ?? null} />
                      </>
                    ) : (
                      <span className="text-muted">
                        {seat.organizationId ? t('backup.notListed') : t('backup.noHolder')}
                      </span>
                    )}
                  </dd>
                </div>
                <div>
                  <dt className="text-muted font-semibold mb-1.5">{t('budget.label')}</dt>
                  <dd data-testid="seat-budget" className="text-ink-2">
                    {budgetShares === null ? (
                      <span className="text-muted">{t('budget.readFailed')}</span>
                    ) : share ? (
                      <>
                        <span className="font-semibold text-ink tabular-nums">
                          {formatMinorWhole(share.minCents, share.currency, locale)}
                          {' – '}
                          {formatMinorWhole(share.maxCents, share.currency, locale)}
                        </span>
                        <span
                          data-testid="seat-budget-agreement"
                          data-agreed={share.agreedAt ? 'true' : 'false'}
                          className={`ml-2 inline-block font-semibold px-1.5 py-0.5 rounded ${share.agreedAt ? 'bg-ok/10 text-ok-ink' : 'bg-amber/10 text-amber-ink'}`}
                        >
                          {share.agreedAt ? t('budget.agreed') : t('budget.proposed')}
                        </span>
                      </>
                    ) : (
                      <span className="text-muted">{t('budget.missing')}</span>
                    )}
                  </dd>
                </div>
              </dl>

              {/* NG-422 (K2-3): the follow-up drafts of this seat. NG-97/NG-512: switch on → an
                  approved draft is sent from the app; off → a mailto link (FirstMessageDelivery). */}
              {(drafts[seat.id] ?? []).length > 0 && (
                <section
                  aria-labelledby={`${seat.id}-drafts`}
                  data-testid="seat-outreach-drafts"
                  className="px-5 pb-5 text-xs"
                >
                  <h3 id={`${seat.id}-drafts`} className="text-muted font-semibold mb-1">
                    {t('outreach.title')}
                  </h3>
                  <p className="text-muted mb-2">
                    {firstMessageDeliveryMode(firstMessage) === 'send' ? t('outreach.note') : t('outreach.noteMailto')}
                  </p>
                  <ul className="space-y-2">
                    {(drafts[seat.id] ?? []).map((draft) => (
                      <li
                        key={draft.id}
                        data-testid="seat-outreach-draft"
                        className="border border-border rounded-lg p-3 flex flex-col sm:flex-row sm:items-center justify-between gap-3"
                      >
                        <div className="min-w-0">
                          <div className="font-semibold text-ink">
                            {draft.kind === 'INVITE' ? t('outreach.kind.INVITE') : t('outreach.kind.REMINDER')}
                            <span className="ml-2 font-normal text-ink-2">· {t('outreach.statusDrafted')}</span>
                          </div>
                          <div className="text-muted">
                            {t('outreach.dueLabel')}: <DueTime iso={draft.dueAt} />
                          </div>
                          <div className="text-ink-2 truncate">
                            {t('outreach.subjectLabel')}: {draft.subject}
                          </div>
                        </div>
                        <div className="w-full sm:w-auto" data-testid="seat-outreach-send">
                          <FirstMessageDelivery subject={draft.subject} body={draft.body} control={firstMessage} />
                        </div>
                      </li>
                    ))}
                  </ul>
                </section>
              )}

              {calendars[seat.id] && <OutreachCalendarView calendar={calendars[seat.id]!} canMark={canMarkOutreachSent} />}

              {/* NG-457: the last "Aday Bul" of this seat found nobody, and why. Before, an
                  empty answer changed nothing on screen. */}
              {emptyReasonMap[seat.id] && (
                <div
                  role="status"
                  data-testid="seat-candidates-empty"
                  data-reason={emptyReasonMap[seat.id]}
                  className="border-t border-amber-300 bg-amber-50 dark:bg-amber-950/30 text-amber-900 dark:text-amber-200 px-4 py-3 text-xs"
                >
                  {emptyReasonMap[seat.id] === 'NO_TOPIC' ? (
                    // NG-473: the topic code is the problem, for every role. No CORDIS link: importing cannot fix it.
                    <>
                      {t('emptyState.noTopic')}
                      {opportunityHref && (
                        <>
                          {' '}
                          <Link href={opportunityHref} className="font-semibold underline">
                            {t('emptyState.openOpportunity')}
                          </Link>
                        </>
                      )}
                    </>
                  ) : emptyReasonMap[seat.id] === 'NO_MATCH' ? (
                    t('emptyState.noMatch')
                  ) : isPlatformAdmin ? (
                    <>
                      {t('emptyState.noCordisDataAdmin')}{' '}
                      <Link href={`/${locale}/admin/cordis`} className="font-semibold underline">
                        {t('emptyState.openCordisAdmin')}
                      </Link>
                    </>
                  ) : (
                    t('partnerDataMissing')
                  )}
                </div>
              )}

              {/* Candidate Results Drawer. NG-100 (qa Bulgu 1): a seat that already holds
                  candidates shows them on load, so a reload does not look like the list was
                  lost; the rows are the ones the last "Aday Bul" wrote. */}
              {(isExpanded || seatCandidates.length > 0) && seatCandidates.length > 0 && (
                <div className="border-t border-border bg-ground/50 p-4">
                  <h4 className="text-xs font-bold text-muted tracking-wider mb-3">{t('topCandidates')}</h4>
                  <div className="space-y-2">
                    {seatCandidates.map((c) => {
                      const cOrg = orgMap[c.organizationId];
                      const bd = c.breakdown;
                      return (
                        <div key={c.organizationId || c.id} className="flex flex-col sm:flex-row justify-between items-start sm:items-center p-3 bg-surface rounded-lg border border-border gap-3">
                          <div>
                            <span className="font-bold text-accent text-xs">#{c.rank} </span>
                            <span className="font-semibold text-ink text-xs">{cOrg?.shortName || cOrg?.name || c.organizationId}</span>
                            <span className="text-muted text-xs ml-2">{cOrg?.country}</span>
                            {cOrg?.isSme && <span className="ml-2 text-[10px] bg-accent/15 text-accent-ink px-1.5 py-0.5 rounded font-bold">SME</span>}
                            {liveDemand.has(c.organizationId) && (
                              // Informational badge, not part of the score (K-579560=A).
                              <p className="mt-1 text-xs text-muted" data-testid="live-demand-badge">{t('liveDemandBadge')}</p>
                            )}
                          </div>
                          <div className="flex flex-wrap items-center gap-3 w-full sm:w-auto justify-between sm:justify-end">
                            {bd && (
                              // Was four emoji with English `title`s: invisible to keyboard and
                              // touch users, and read as points out of the /100 total (FO-155).
                              <details className="text-xs text-muted basis-full sm:basis-auto">
                                <summary className="cursor-pointer min-h-11 flex items-center">{t('breakdown')}</summary>
                                <dl className="mt-1 space-y-0.5">
                                  {MATCH_DIMENSIONS.map((key) => (
                                    <div key={key} className="flex gap-2 justify-between">
                                      <dt>{t(`dimension.${key}`)}</dt>
                                      <dd className="tabular-nums whitespace-nowrap" data-testid={`m8-builder-dimension-${key}`}>
                                        {dimensionValueText(
                                          t,
                                          format.number,
                                          // A breakdown no scorer wrote has no known range: bare numbers.
                                          (() => {
                                            const writer = seatBreakdownWriter(bd);
                                            return writer ? seatScoreDimensionScale(writer, key) : null;
                                          })(),
                                          typeof bd[key] === 'number' ? (bd[key] as number) : 0
                                        )}
                                      </dd>
                                    </div>
                                  ))}
                                </dl>
                                <p className="mt-1">{t('breakdownNote')}</p>
                                {seatBreakdownWriter(bd) === 'match-legacy' && <p className="mt-1">{t('legacyScoringNote')}</p>}
                              </details>
                            )}
                            <span className="font-bold text-ok text-xs font-mono">{t('scoreOutOf', { score: scoreNumberText(format.number, c.score) })}</span>
                            <button
                              onClick={() => handleAssign(seat.id, c.organizationId)}
                              disabled={isPending}
                              className="text-xs bg-ok text-white font-semibold px-3 py-1 rounded-lg hover:opacity-90 disabled:opacity-50 transition shadow-2xs"
                            >
                              {t('invite')}
                            </button>
                          </div>
                        </div>
                      );
                    })}
                  </div>
                </div>
              )}
            </div>
          );
        })}
      </div>

      {/* Add Seat */}
      <div className="border-2 border-dashed border-border rounded-xl p-4 bg-surface/40">
        <h3 className="text-xs font-semibold text-muted tracking-wider mb-3">{t('addRoleToConsortium')}</h3>
        <div className="flex flex-wrap gap-2">
          {ROLE_OPTIONS.map((r) => (
            <button
              key={r.key}
              onClick={() => handleAddSeat(r.key)}
              disabled={isPending}
              className="text-xs border border-border px-3 py-1.5 rounded-lg text-ink-2 hover:bg-surface-hover hover:text-ink disabled:opacity-50 transition font-medium"
            >
              + {t(ROLE_LABEL_KEYS[r.key] ?? 'role.unknown')}
            </button>
          ))}
        </div>
      </div>
    </div>
  );
}
