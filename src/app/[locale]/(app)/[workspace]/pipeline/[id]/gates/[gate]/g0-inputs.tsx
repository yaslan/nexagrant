'use client';

import { useState, useTransition, type FormEvent } from 'react';
import { useRouter } from 'next/navigation';
import { useTranslations } from 'next-intl';

type Answer = 'yes' | 'no' | 'unknown';

const toFlag = (a: Answer): boolean | null => (a === 'yes' ? true : a === 'no' ? false : null);

/**
 * NG-675 step 4: the internal approval route refuses a write with `{ code, module }` while M5 is
 * closed (`MODULE_OFF`) or the plan is read only (`READ_ONLY_PLAN`). Each gets its own sentence;
 * any other refusal keeps the generic save failure.
 */
async function refusalKey(res: Response): Promise<
  'input.moduleClosed' | 'input.readOnlyPlan' | 'input.planUpgrade' | 'input.pilotManagersOnly' | 'input.comingSoon' | 'input.saveFailed'
> {
  const body: unknown = await res.json().catch(() => null);
  const code = typeof body === 'object' && body !== null ? (body as Record<string, unknown>).code : undefined;
  if (code === 'MODULE_OFF' || code === 'DEV_INTERNAL_ONLY') return 'input.moduleClosed';
  if (code === 'READ_ONLY_PLAN') return 'input.readOnlyPlan';
  // NG-675 (review 4, bulgu 4): the plan does not include M5 — say so, and say what to do.
  if (code === 'PLAN_UPGRADE_REQUIRED') return 'input.planUpgrade';
  if (code === 'PILOT_MANAGERS_ONLY') return 'input.pilotManagersOnly';
  if (code === 'COMING_SOON') return 'input.comingSoon';
  return 'input.saveFailed';
}

/**
 * A G0 readiness answer (EU Login or LEAR) entered on the gate screen. It writes the organisation's
 * own record through `PUT /api/org-readiness`, the same route the profile uses; no new API.
 */
export function ReadinessAnswerField({
  field,
  label,
  value,
}: {
  field: 'euLoginReady' | 'learReady';
  label: string;
  value: Answer;
}) {
  const t = useTranslations('GateScreen');
  const router = useRouter();
  const [answer, setAnswer] = useState<Answer>(value);
  const [error, setError] = useState<string | null>(null);
  const [isPending, startTransition] = useTransition();

  const onChange = (next: Answer) => {
    const previous = answer;
    setAnswer(next);
    setError(null);
    startTransition(async () => {
      try {
        const res = await fetch('/api/org-readiness', {
          method: 'PUT',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ [field]: toFlag(next) }),
        });
        if (!res.ok) {
          setAnswer(previous);
          setError(t('input.saveFailed'));
          return;
        }
        router.refresh();
      } catch {
        // Network failure: the select goes back to the stored value and the user is told.
        setAnswer(previous);
        setError(t('input.saveFailed'));
      }
    });
  };

  return (
    <div className="flex flex-col gap-1">
      <select
        aria-label={label}
        data-testid={`gate-input-${field}`}
        value={answer}
        disabled={isPending}
        onChange={(e) => onChange(e.target.value as Answer)}
        className="min-h-11 rounded-lg border border-border bg-surface px-3 text-sm text-ink disabled:opacity-60"
      >
        <option value="unknown">{t('answer.unknown')}</option>
        <option value="yes">{t('answer.yes')}</option>
        <option value="no">{t('answer.no')}</option>
      </select>
      {error && (
        <p role="alert" className="text-xs text-rose-800">
          {error}
        </p>
      )}
    </div>
  );
}

/**
 * The participation decision (katılım kararı) of the opportunity: approved or not, with its
 * reference and date. It writes through `PUT /api/opportunities/[id]/internal-approval`. The
 * cofinancing amount and currency are sent back as they were stored, so saving the decision does
 * not clear a commitment entered elsewhere.
 */
export function ParticipationField({
  opportunityId,
  approved,
  decisionAt,
  decisionRef,
  cofinancingCents,
  currency,
}: {
  opportunityId: string;
  approved: boolean;
  decisionAt: string | null;
  decisionRef: string | null;
  cofinancingCents: number | null;
  currency: string;
}) {
  const t = useTranslations('GateScreen');
  const router = useRouter();
  const [isApproved, setIsApproved] = useState(approved);
  // The council decision date (councilDecisionAt), kept apart from the approval date.
  const [date, setDate] = useState(decisionAt ? decisionAt.slice(0, 10) : '');
  const [ref, setRef] = useState(decisionRef ?? '');
  const [error, setError] = useState<string | null>(null);
  const [saved, setSaved] = useState(false);
  const [isPending, startTransition] = useTransition();

  // After a save the page refreshes with the stored values. Adjust the local copy during render
  // (React's pattern for a prop change) so the saved message is kept and no extra render pass runs.
  const [seen, setSeen] = useState({ approved, decisionAt, decisionRef });
  if (seen.approved !== approved || seen.decisionAt !== decisionAt || seen.decisionRef !== decisionRef) {
    setSeen({ approved, decisionAt, decisionRef });
    setIsApproved(approved);
    setDate(decisionAt ? decisionAt.slice(0, 10) : '');
    setRef(decisionRef ?? '');
  }

  const onSubmit = (e: FormEvent<HTMLFormElement>) => {
    e.preventDefault();
    setError(null);
    setSaved(false);
    const trimmed = ref.trim();
    const body = {
      approved: isApproved,
      cofinancingCents,
      currency,
      decisionRef: trimmed === '' ? null : trimmed,
      decisionAt: date === '' ? null : `${date}T00:00:00.000Z`,
    };
    startTransition(async () => {
      try {
        const res = await fetch(`/api/opportunities/${encodeURIComponent(opportunityId)}/internal-approval`, {
          method: 'PUT',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify(body),
        });
        if (!res.ok) {
          setError(t(await refusalKey(res)));
          return;
        }
        setSaved(true);
        router.refresh();
      } catch {
        setError(t('input.saveFailed'));
      }
    });
  };

  return (
    <form onSubmit={onSubmit} aria-label={t('input.participationForm')} className="flex flex-col gap-2 w-full sm:max-w-xs">
      <label className="flex items-center gap-2 text-sm text-ink min-h-11">
        <input
          type="checkbox"
          data-testid="gate-input-participation-approved"
          checked={isApproved}
          onChange={(e) => setIsApproved(e.target.checked)}
          className="h-5 w-5"
        />
        {t('input.participationApproved')}
      </label>
      <label className="flex flex-col gap-1 text-xs text-ink-2">
        {t('input.decisionAt')}
        <input
          type="date"
          data-testid="gate-input-participation-date"
          value={date}
          onChange={(e) => setDate(e.target.value)}
          className="min-h-11 rounded-lg border border-border bg-surface px-3 text-sm text-ink"
        />
      </label>
      <label className="flex flex-col gap-1 text-xs text-ink-2">
        {t('input.decisionRef')}
        <input
          type="text"
          data-testid="gate-input-participation-ref"
          value={ref}
          maxLength={200}
          onChange={(e) => setRef(e.target.value)}
          className="min-h-11 rounded-lg border border-border bg-surface px-3 text-sm text-ink"
        />
      </label>
      <div className="flex items-center gap-3">
        <button
          type="submit"
          disabled={isPending}
          data-testid="gate-input-participation-save"
          className="bg-accent hover:opacity-90 disabled:opacity-50 text-white font-semibold py-2 px-4 min-h-11 rounded-lg transition"
        >
          {isPending ? t('input.saving') : t('input.save')}
        </button>
        {saved && !error && (
          <span role="status" className="text-xs text-emerald-800">
            {t('input.saved')}
          </span>
        )}
      </div>
      {error && (
        <p role="alert" className="text-xs text-rose-800">
          {error}
        </p>
      )}
    </form>
  );
}
