'use client';

import React, { useActionState, useId } from 'react';
import { useTranslations } from 'next-intl';

import { saveFirstContactAction, type FirstContactFormState } from './actions';

/**
 * NG-511: the five Q7 inputs. Each input's `name` is the field name of the schema
 * (src/lib/email/first-contact-settings.ts), so the form and the server read the same keys.
 * The result of the save is read out in a live region.
 */

type Defaults = {
  senderOrganization: string;
  senderPerson: string;
  dataSource: string;
  purpose: string;
  privacyPolicyUrl: string;
};

const INITIAL: FirstContactFormState = { status: 'idle' };

const FIELD =
  'w-full bg-ground border border-border rounded-xl px-3 py-2 text-sm text-ink focus:outline-none focus:ring-2 focus:ring-accent';

const FIELD_ROWS: { name: keyof Defaults; type: 'text' | 'url'; maxLength: number }[] = [
  { name: 'senderOrganization', type: 'text', maxLength: 200 },
  { name: 'senderPerson', type: 'text', maxLength: 200 },
  { name: 'dataSource', type: 'text', maxLength: 500 },
  { name: 'purpose', type: 'text', maxLength: 500 },
  { name: 'privacyPolicyUrl', type: 'url', maxLength: 2048 },
];

export default function FirstMessageSettingsForm({ defaults }: { defaults: Defaults }) {
  const t = useTranslations('settings.firstMessage');
  const tField = useTranslations('FirstContact.fields');
  const id = useId();
  const [state, formAction, pending] = useActionState(saveFirstContactAction, INITIAL);

  return (
    <form action={formAction} className="space-y-4" data-testid="first-message-settings-form">
      {FIELD_ROWS.map((row) => (
        <div key={row.name}>
          <label htmlFor={`${id}-${row.name}`} className="block text-xs font-semibold text-muted mb-1">
            {tField(row.name)}
          </label>
          <input
            id={`${id}-${row.name}`}
            name={row.name}
            type={row.type}
            required
            maxLength={row.maxLength}
            defaultValue={defaults[row.name]}
            autoComplete="off"
            className={FIELD}
            data-testid={`first-message-settings-${row.name}`}
          />
        </div>
      ))}

      <div className="flex flex-col sm:flex-row sm:items-center gap-3">
        <button
          type="submit"
          disabled={pending}
          data-testid="first-message-settings-save"
          className="px-4 py-2 min-h-[44px] rounded-xl text-sm font-semibold border border-border bg-accent text-ground hover:opacity-90 transition focus:outline-none focus-visible:ring-2 focus-visible:ring-accent disabled:opacity-50"
        >
          {pending ? t('saving') : t('save')}
        </button>
        <div aria-live="polite" className="text-sm">
          {state.status === 'ok' && (
            <p data-testid="first-message-settings-saved" className="text-emerald-800 dark:text-emerald-200">
              {t('saved')}
            </p>
          )}
          {state.status === 'error' && (
            <p data-testid="first-message-settings-error" className="text-red-700 dark:text-red-300">
              {t('invalid')}
            </p>
          )}
        </div>
      </div>
    </form>
  );
}
