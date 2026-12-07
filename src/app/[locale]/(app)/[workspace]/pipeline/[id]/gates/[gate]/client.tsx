'use client';

import { useState, useTransition, type ReactNode } from 'react';
import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { useFormatter, useTranslations } from 'next-intl';
import { AlertTriangle, CheckCircle2, Circle, Clock } from 'lucide-react';
import type { Gate } from '@prisma/client';

import { evaluateOpportunityGate } from '../../../actions';
import { ParticipationField, ReadinessAnswerField } from './g0-inputs';
import { useGateReasonText } from '@/lib/hooks/use-gate-reason-text';
import type { GateReason } from '@/lib/gates/reasons';
import type { GateScreenState } from '@/lib/gates/gate-screen';

type ScreenGate = Extract<Gate, 'G0' | 'G1'>;
type Answer = 'yes' | 'no' | 'unknown';

export type GateScreenView = {
  opportunityId: string;
  title: string;
  stage: Gate;
  gate: ScreenGate;
  /** The engine's preview: nothing missing. */
  passed: boolean;
  reasons: GateReason[];
  latest: { passed: boolean; decidedAt: string } | null;
  state: GateScreenState;
};

export type G0Facts = {
  score: number | null;
  /** `DEFAULT_GATE_RULES.G0.minScore`, read by the server; never typed on this screen. */
  minScore: number;
  readiness: { pic: 'present' | 'missing'; euLogin: Answer; lear: Answer };
  participationApproved: boolean;
  participationDecidedAt: string | null;
  participationDecisionAt: string | null;
  participationRef: string | null;
  /** Kept as stored: the participation save sends them back unchanged. */
  cofinancingCents: number | null;
  currency: string;
  /** Who may write each record, decided by the server (`can`), never here. */
  canWriteReadiness: boolean;
  canWriteApproval: boolean;
  /** Where the PIC is edited (the profile form) and where the topic success rate is managed. */
  picSettingsHref: string;
  topicStatsHref: string;
};

export type G1Facts = {
  seatsTotal: number;
  seatsFilled: number;
  criticalSeats: number;
  unfilledCriticalRoles: string[];
  criticalRolesWithoutBackup: string[];
  criticalRolesWithoutLoi: string[];
  letterOfIntentRequired: boolean;
  criticalRolesWithoutAgreedShare: string[];
  budgetShareRequired: boolean;
};

/**
 * One row of a gate's checklist. `rule`: `enforced` = the engine refuses on it; `pending` = no rule
 * decided yet; `off` = the rule exists but is switched off by an owner decision; `null` = a count.
 */
/** `ok: null` = a count, not a condition: no state icon, never listed as missing. */
type RowRule = 'enforced' | 'pending' | 'off' | null;
type CheckRow = {
  key: string;
  label: string;
  value: string;
  ok: boolean | null;
  rule: RowRule;
  /** The input or link shown beside the row's value; absent when the user may not act on it. */
  control?: ReactNode;
};

export function GateScreenClient({
  view,
  g0,
  g1,
  detailHref,
  gatesHref,
}: {
  view: GateScreenView;
  g0: G0Facts | null;
  g1: G1Facts | null;
  detailHref: string;
  gatesHref: string;
}) {
  const t = useTranslations('GateScreen');
  const consortium = useTranslations('Consortium');
  const format = useFormatter();
  const reasonText = useGateReasonText();
  const router = useRouter();
  const [isPending, startTransition] = useTransition();
  const [result, setResult] = useState<{ passed: boolean; reasons: string[] } | null>(null);
  const [error, setError] = useState<string | null>(null);

  const roleWord = (role: string) => (consortium.has(`role.${role}`) ? consortium(`role.${role}`) : role);
  const roles = (list: string[]) => (list.length === 0 ? t('none') : list.map(roleWord).join(', '));
  const answer = (a: Answer) => t(`answer.${a}`);

  const rows: CheckRow[] = [];
  if (g0) {
    rows.push(
      {
        key: 'score',
        label: t('g0.score'),
        value:
          g0.score === null
            ? t('g0.scoreNone', { min: format.number(g0.minScore) })
            : t('g0.scoreValue', { score: format.number(g0.score), min: format.number(g0.minScore) }),
        // The engine's answer, not a comparison made here: the score holds unless it refused on it.
        ok: g0.score !== null && !view.reasons.some((r) => r.code === 'G0_SCORE_BELOW' || r.code === 'G0_NO_EVIDENCE'),
        rule: 'enforced',
        control: (
          <span className="flex flex-col gap-1 items-start">
            <span className="text-xs text-ink-2">{t('g0.scoreHint')}</span>
            <Link href={g0.topicStatsHref} className="text-sm text-accent hover:underline min-h-11 inline-flex items-center">
              {t('g0.topicStatsLink')}
            </Link>
          </span>
        ),
      },
      {
        key: 'pic',
        label: t('g0.pic'),
        value: t(`pic.${g0.readiness.pic}`),
        ok: g0.readiness.pic === 'present',
        rule: 'pending',
        control: (
          <Link href={g0.picSettingsHref} className="text-sm text-accent hover:underline min-h-11 inline-flex items-center">
            {t('g0.picLink')}
          </Link>
        ),
      },
      {
        key: 'euLogin',
        label: t('g0.euLogin'),
        value: answer(g0.readiness.euLogin),
        ok: g0.readiness.euLogin === 'yes',
        rule: 'pending',
        control: g0.canWriteReadiness ? (
          // Keyed by the stored value: after a save the server value changes and the field remounts with it.
          <ReadinessAnswerField
            key={g0.readiness.euLogin}
            field="euLoginReady"
            label={t('g0.euLogin')}
            value={g0.readiness.euLogin}
          />
        ) : undefined,
      },
      {
        key: 'lear',
        label: t('g0.lear'),
        value: answer(g0.readiness.lear),
        ok: g0.readiness.lear === 'yes',
        rule: 'pending',
        control: g0.canWriteReadiness ? (
          <ReadinessAnswerField
            key={g0.readiness.lear}
            field="learReady"
            label={t('g0.lear')}
            value={g0.readiness.lear}
          />
        ) : undefined,
      },
      {
        key: 'participation',
        label: t('g0.participation'),
        value: g0.participationApproved
          ? t('g0.participationYes', {
              date: g0.participationDecidedAt ? format.dateTime(new Date(g0.participationDecidedAt), { dateStyle: 'medium' }) : '—',
            })
          : t('g0.participationNo'),
        ok: g0.participationApproved,
        rule: 'pending',
        control: g0.canWriteApproval ? (
          <ParticipationField
            opportunityId={view.opportunityId}
            approved={g0.participationApproved}
            decisionAt={g0.participationDecisionAt}
            decisionRef={g0.participationRef}
            cofinancingCents={g0.cofinancingCents}
            currency={g0.currency}
          />
        ) : undefined,
      },
    );
  }
  if (g1) {
    rows.push(
      {
        key: 'partners',
        label: t('g1.partners'),
        value: t('g1.partnersValue', { filled: g1.seatsFilled, total: g1.seatsTotal }),
        ok: null,
        rule: null,
      },
      {
        key: 'critical',
        label: t('g1.critical'),
        value:
          g1.criticalSeats === 0
            ? t('g1.criticalNone')
            : t('g1.criticalValue', { count: g1.criticalSeats, unfilled: roles(g1.unfilledCriticalRoles) }),
        ok: g1.criticalSeats > 0 && g1.unfilledCriticalRoles.length === 0,
        rule: 'enforced',
      },
      {
        key: 'backup',
        label: t('g1.backup'),
        value: g1.criticalRolesWithoutBackup.length === 0 ? t('complete') : t('g1.missingFor', { roles: roles(g1.criticalRolesWithoutBackup) }),
        ok: g1.criticalRolesWithoutBackup.length === 0,
        rule: 'enforced',
      },
      {
        key: 'loi',
        label: t('g1.loi'),
        value: g1.criticalRolesWithoutLoi.length === 0 ? t('complete') : t('g1.missingFor', { roles: roles(g1.criticalRolesWithoutLoi) }),
        ok: g1.criticalRolesWithoutLoi.length === 0,
        rule: g1.letterOfIntentRequired ? 'enforced' : 'off',
      },
      {
        key: 'budgetShare',
        label: t('g1.budgetShare'),
        value:
          g1.criticalRolesWithoutAgreedShare.length === 0
            ? t('complete')
            : t('g1.missingFor', { roles: roles(g1.criticalRolesWithoutAgreedShare) }),
        ok: g1.criticalRolesWithoutAgreedShare.length === 0,
        rule: g1.budgetShareRequired ? 'enforced' : 'off',
      },
    );
  }

  const informational = rows.filter((r) => (r.rule === 'pending' || r.rule === 'off') && r.ok === false);
  const ruleNote = (rule: RowRule) => (rule === 'off' ? t('ruleOff') : t('rulePending'));
  // NG-33: rules the owner has not decided yet. No record, no threshold: only the name.
  const pendingRules = g1 ? (['nda', 'budgetThreshold', 'partnerWithdrawal'] as const) : ([] as const);

  const approve = () => {
    setError(null);
    setResult(null);
    startTransition(async () => {
      const res = await evaluateOpportunityGate({ opportunityId: view.opportunityId, gate: view.gate });
      if (!res.success) {
        setError(t(`error.${res.error}`));
        return;
      }
      setResult({ passed: res.passed, reasons: res.reasonDetails?.map(reasonText) ?? res.reasons });
      router.refresh();
    });
  };

  return (
    <div className="max-w-4xl mx-auto py-4 sm:px-4 md:p-8 space-y-6">
      <Link href={detailHref} className="text-accent hover:underline text-sm font-medium">
        ← {t('back')}
      </Link>

      <header className="space-y-2">
        <p className="text-xs font-semibold uppercase tracking-wider text-ink-2">{t('internalLabel')}</p>
        <h1 className="text-2xl md:text-3xl font-bold font-heading text-ink break-words">
          {t('title', { gate: view.gate })}
        </h1>
        <p className="text-ink-2 break-words">{view.title}</p>
        <p className="text-sm text-ink-2">
          {t('stageNow', { stage: view.stage })}
          {' · '}
          {view.latest
            ? t(view.latest.passed ? 'latestPassed' : 'latestFailed', {
                date: format.dateTime(new Date(view.latest.decidedAt), { dateStyle: 'medium', timeStyle: 'short' }),
              })
            : t('latestNone')}
        </p>
      </header>

      <nav aria-label={t('tabsLabel')} className="flex gap-2">
        {(['G0', 'G1'] as const).map((g) => (
          <Link
            key={g}
            href={`${gatesHref}/${g}`}
            aria-current={g === view.gate ? 'page' : undefined}
            data-testid={`gate-tab-${g}`}
            className={
              g === view.gate
                ? 'px-4 py-2 min-h-11 inline-flex items-center rounded-lg bg-accent text-white font-semibold'
                : 'px-4 py-2 min-h-11 inline-flex items-center rounded-lg border border-border text-ink-2 hover:text-ink'
            }
          >
            {t('tab', { gate: g })}
          </Link>
        ))}
      </nav>

      {view.state.risk && (
        <div
          role="alert"
          data-testid="gate-risky-start"
          className="rounded-xl border border-amber-300 bg-amber-50 px-4 py-3 text-sm text-amber-900 flex items-start gap-2"
        >
          <AlertTriangle className="w-4 h-4 mt-0.5 shrink-0" aria-hidden="true" />
          <span>{t(`risk.${view.state.risk}`, { gate: view.gate })}</span>
        </div>
      )}

      <section aria-labelledby="gate-missing-heading" className="bg-surface border border-border rounded-xl p-5 md:p-6 space-y-3">
        <h2 id="gate-missing-heading" className="text-lg font-semibold text-ink">
          {t('missingHeading')}
        </h2>
        {view.reasons.length === 0 ? (
          <p data-testid="gate-missing-empty" className="text-sm text-emerald-800 flex items-center gap-2">
            <CheckCircle2 className="w-4 h-4 shrink-0" aria-hidden="true" />
            {t('missingNone')}
          </p>
        ) : (
          <ul data-testid="gate-missing-list" className="space-y-2">
            {view.reasons.map((reason, i) => (
              <li key={`${reason.code}-${i}`} data-code={reason.code} className="flex items-start gap-2 text-sm text-rose-800">
                <AlertTriangle className="w-4 h-4 mt-0.5 shrink-0" aria-hidden="true" />
                <span>{reasonText(reason)}</span>
              </li>
            ))}
          </ul>
        )}
        {informational.length > 0 && (
          <div className="pt-2 border-t border-border">
            <h3 className="text-sm font-semibold text-ink mb-2">{t('infoHeading')}</h3>
            <ul data-testid="gate-info-list" className="space-y-1">
              {informational.map((row) => (
                <li key={row.key} data-key={row.key} className="text-sm text-ink-2 flex items-start gap-2">
                  <Clock className="w-4 h-4 mt-0.5 shrink-0" aria-hidden="true" />
                  <span>
                    {row.label}: {row.value} <span className="text-xs">({ruleNote(row.rule)})</span>
                  </span>
                </li>
              ))}
            </ul>
          </div>
        )}
      </section>

      <section aria-labelledby="gate-checklist-heading" className="bg-surface border border-border rounded-xl p-5 md:p-6">
        <h2 id="gate-checklist-heading" className="text-lg font-semibold text-ink mb-3">
          {t('checklistHeading')}
        </h2>
        <dl className="divide-y divide-border" data-testid="gate-checklist">
          {rows.map((row) => (
            <div key={row.key} data-key={row.key} className="flex flex-col gap-1 py-2 sm:flex-row sm:items-baseline sm:justify-between sm:gap-4">
              <dt className="text-sm font-medium text-ink-2 flex items-center gap-2">
                {row.ok === null ? null : row.ok ? (
                  <CheckCircle2 className="w-4 h-4 text-emerald-700 shrink-0" aria-label={t('stateOk')} />
                ) : (
                  <Circle className="w-4 h-4 text-ink-2 shrink-0" aria-label={t('stateMissing')} />
                )}
                {row.label}
              </dt>
              <dd className="text-sm text-ink sm:text-right">
                {row.value}
                {(row.rule === 'pending' || row.rule === 'off') && (
                  <span className="block text-xs text-ink-2">{ruleNote(row.rule)}</span>
                )}
                {row.control && <div className="mt-2 sm:flex sm:justify-end">{row.control}</div>}
              </dd>
            </div>
          ))}
          {pendingRules.map((rule) => (
            <div key={rule} data-key={rule} className="flex flex-col gap-1 py-2 sm:flex-row sm:items-baseline sm:justify-between sm:gap-4">
              <dt className="text-sm font-medium text-ink-2 flex items-center gap-2">
                <Clock className="w-4 h-4 shrink-0" aria-hidden="true" />
                {t(`pendingRule.${rule}`)}
              </dt>
              <dd className="text-sm text-ink-2 sm:text-right" data-testid={`gate-pending-${rule}`}>
                {t('rulePending')}
              </dd>
            </div>
          ))}
        </dl>
      </section>

      {view.state.showApprove && (
        <div className="space-y-2">
          <button
            type="button"
            onClick={approve}
            disabled={view.state.approveDisabled || isPending}
            aria-describedby={view.state.approveDisabled ? 'gate-approve-hint' : undefined}
            data-testid="gate-approve"
            className="bg-accent hover:opacity-90 disabled:opacity-50 disabled:cursor-not-allowed text-white font-semibold py-2.5 px-6 min-h-11 rounded-lg transition"
          >
            {isPending ? t('approving') : t('approve', { gate: view.gate })}
          </button>
          {view.state.approveDisabled && (
            <p id="gate-approve-hint" className="text-xs text-ink-2">
              {t('approveDisabledHint')}
            </p>
          )}
        </div>
      )}

      {error && (
        <div role="alert" data-testid="gate-approve-error" className="rounded-xl border border-rose-300 bg-rose-50 px-4 py-3 text-sm text-rose-800">
          {error}
        </div>
      )}
      {result && (
        <div
          role="status"
          data-testid="gate-approve-result"
          className={
            result.passed
              ? 'rounded-xl border border-emerald-300 bg-emerald-50 px-4 py-3 text-sm text-emerald-800'
              : 'rounded-xl border border-rose-300 bg-rose-50 px-4 py-3 text-sm text-rose-800'
          }
        >
          <p className="font-semibold">{t(result.passed ? 'resultPassed' : 'resultFailed', { gate: view.gate })}</p>
          {result.reasons.length > 0 && (
            <ul className="list-disc list-inside text-xs">
              {result.reasons.map((r) => (
                <li key={r}>{r}</li>
              ))}
            </ul>
          )}
        </div>
      )}
    </div>
  );
}
