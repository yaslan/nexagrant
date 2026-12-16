'use client';

import React, { useActionState, useId, useState } from 'react';
import { useTranslations } from 'next-intl';

import { assignExpertAction, type AssignFormState } from './actions';

/**
 * NG-439: the assignment form. One expert, one target: a call (by its identifier, suggested from
 * the catalogue) or one of the tenant's opportunities. The answer of the action is read out in a
 * live region. React resets the form's uncontrolled fields after the action, so the next seat
 * starts empty; the chosen target kind (state) stays.
 */

type Option = { value: string; label: string };

const INITIAL: AssignFormState = { status: 'idle' };

const FIELD =
  'w-full bg-ground border border-border rounded-xl px-3 py-2 text-sm text-ink focus:outline-none focus:ring-2 focus:ring-accent';

export default function AssignExpertForm({
  experts,
  calls,
  opportunities,
}: {
  experts: Option[];
  calls: Option[];
  opportunities: Option[];
}) {
  const t = useTranslations('settings.experts.assign');
  const [state, formAction, pending] = useActionState(assignExpertAction, INITIAL);
  const [kind, setKind] = useState<'call' | 'opportunity'>('call');
  const id = useId();

  if (experts.length === 0) {
    return (
      <p data-testid="expert-assign-no-experts" className="text-sm text-ink-2">
        {t('noExperts')}
      </p>
    );
  }

  return (
    <form action={formAction} className="space-y-4" data-testid="expert-assign-form">
      <div>
        <label htmlFor={`${id}-user`} className="block text-xs font-semibold text-muted mb-1">
          {t('expert')}
        </label>
        <select id={`${id}-user`} name="userId" required className={FIELD} defaultValue="">
          <option value="" disabled>
            {t('expertPlaceholder')}
          </option>
          {experts.map((e) => (
            <option key={e.value} value={e.value}>
              {e.label}
            </option>
          ))}
        </select>
      </div>

      <fieldset>
        <legend className="block text-xs font-semibold text-muted mb-1">{t('targetKind')}</legend>
        <div className="flex flex-wrap gap-4">
          {(['call', 'opportunity'] as const).map((k) => (
            <label key={k} className="inline-flex items-center gap-2 text-sm text-ink cursor-pointer min-h-[44px]">
              <input
                type="radio"
                name="targetKind"
                value={k}
                checked={kind === k}
                onChange={() => setKind(k)}
                className="accent-accent w-4 h-4"
              />
              {t(k === 'call' ? 'kindCall' : 'kindOpportunity')}
            </label>
          ))}
        </div>
      </fieldset>

      {kind === 'call' ? (
        <div>
          <label htmlFor={`${id}-call`} className="block text-xs font-semibold text-muted mb-1">
            {t('call')}
          </label>
          <input
            id={`${id}-call`}
            name="callIdentifier"
            required
            list={`${id}-calls`}
            autoComplete="off"
            placeholder={t('callPlaceholder')}
            aria-describedby={`${id}-call-hint`}
            className={FIELD}
          />
          <datalist id={`${id}-calls`}>
            {calls.map((c) => (
              <option key={c.value} value={c.value}>
                {c.label}
              </option>
            ))}
          </datalist>
          <p id={`${id}-call-hint`} className="mt-1 text-xs text-muted">
            {t('callHint')}
          </p>
        </div>
      ) : (
        <div>
          <label htmlFor={`${id}-opp`} className="block text-xs font-semibold text-muted mb-1">
            {t('opportunity')}
          </label>
          {opportunities.length === 0 ? (
            <p className="text-sm text-ink-2">{t('noOpportunities')}</p>
          ) : (
            <select id={`${id}-opp`} name="opportunityId" required className={FIELD} defaultValue="">
              <option value="" disabled>
                {t('opportunityPlaceholder')}
              </option>
              {opportunities.map((o) => (
                <option key={o.value} value={o.value}>
                  {o.label}
                </option>
              ))}
            </select>
          )}
        </div>
      )}

      <button
        type="submit"
        disabled={pending}
        className="bg-accent hover:opacity-90 text-white px-6 py-2.5 rounded-xl text-sm font-bold shadow-xs transition disabled:opacity-50 cursor-pointer focus:outline-none focus-visible:ring-2 focus-visible:ring-accent focus-visible:ring-offset-2"
      >
        {pending ? t('submitting') : t('submit')}
      </button>

      <p role="status" aria-live="polite" data-testid="expert-assign-status" className="text-sm min-h-[1.25rem]">
        {state.status === 'ok' ? <span className="text-emerald-600 dark:text-emerald-400">{t('done')}</span> : null}
        {state.status === 'error' ? <span className="text-bad">{t(`errors.${state.code}`)}</span> : null}
      </p>
    </form>
  );
}
