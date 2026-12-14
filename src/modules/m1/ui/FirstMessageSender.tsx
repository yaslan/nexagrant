'use client';

import { useId, useState, type FormEvent } from 'react';
import { useTranslations } from 'next-intl';
import type { FirstMessageField, FirstMessageFields } from '@/lib/email/first-contact';
import { q7FooterText, q7FooterValues, type Q7FooterLabels } from '@/modules/m1/outreach';
import { moduleRefusalKey } from '@/lib/modules/refusal-key';

/**
 * NG-97 — "Onayla ve gönder": the coordinator's approval of ONE exact draft, sent from the app
 * through POST /api/outreach/first-message. Shown only in the `send` mode of FirstMessageDelivery
 * (NG-512); with the switch off the same draft gets a mailto link instead.
 *
 * - The recipient address is typed for each send and is NOT saved: it leaves the state on success
 *   and is never written to the URL, storage or logs. The server keeps only its HMAC.
 * - `missing` is computed on the server (lawyer Q7, src/lib/email/first-contact.ts imports node:crypto,
 *   so it cannot run here). A non-empty list disables the button and names the missing parts.
 * - Rendered only through FirstMessageDelivery, when the switch `first_message_send_enabled` is on.
 */

export interface FirstMessageSenderProps {
  subject: string;
  /** The filled template text, as shown to the coordinator. */
  body: string;
  /** The five Q7 parts from the tenant settings (`Tenant.settings.firstContact`). */
  fields: FirstMessageFields | null;
  /** Q7 parts that are missing or invalid, computed on the server. Empty = sendable. */
  missing: FirstMessageField[];
}

const inputClass =
  'w-full max-w-md rounded-lg border border-border bg-ground px-3 py-2 text-sm text-ink focus-visible:outline-2 focus-visible:outline-accent';

function escapeHtml(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

/** Plain text → HTML: blank lines split paragraphs, single line breaks become <br>. */
function textToHtml(text: string): string {
  return text
    .split(/\n{2,}/)
    .map((paragraph) => `<p>${escapeHtml(paragraph).replace(/\n/g, '<br>')}</p>`)
    .join('');
}

type SendResult = { kind: 'sent' } | { kind: 'error'; reason: string };

export function FirstMessageSender({ subject, body, fields, missing }: FirstMessageSenderProps) {
  const t = useTranslations('Consortium.outreach.send');
  const tField = useTranslations('FirstContact.fields');
  const recipientId = useId();
  const [recipient, setRecipient] = useState('');
  const [pending, setPending] = useState(false);
  const [sent, setSent] = useState(false);
  const [result, setResult] = useState<SendResult | null>(null);

  // The Q7 parts go into the body the recipient reads (the server requires the privacy link there).
  // The opt-out link is added by the server (withOptOut), so it is not part of this footer.
  // The footer text is shared with the mailto draft (outreach.ts q7FooterText): one source.
  const values = q7FooterValues(fields);
  const labels: Q7FooterLabels = {
    senderOrganization: tField('senderOrganization'),
    senderPerson: tField('senderPerson'),
    dataSource: tField('dataSource'),
    purpose: tField('purpose'),
    privacyPolicyUrl: tField('privacyPolicyUrl'),
  };
  const footerText = q7FooterText(values, labels);
  const text = `${body}\n\n---\n${footerText}`;
  const html = `${textToHtml(body)}<hr>${footerText.split('\n').map((line) => `<p>${escapeHtml(line)}</p>`).join('')}`;

  const canSend = missing.length === 0 && recipient.trim() !== '' && !pending && !sent;

  async function send(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!canSend) return;
    setPending(true);
    setResult(null);
    try {
      const res = await fetch('/api/outreach/first-message', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          recipient: recipient.trim(),
          subject,
          html,
          text,
          approved: true,
          fields: values,
        }),
      });
      const data = (await res.json().catch(() => null)) as { success?: boolean; reason?: string } | null;
      if (res.ok && data?.success === true) {
        // The address is not kept: clear it as soon as the server has accepted the message.
        setRecipient('');
        setSent(true);
        setResult({ kind: 'sent' });
      } else {
        setResult({ kind: 'error', reason: typeof data?.reason === 'string' ? data.reason : 'generic' });
      }
    } catch {
      setResult({ kind: 'error', reason: 'generic' });
    } finally {
      setPending(false);
    }
  }

  const missingLabels = missing.map((name) => tField(name)).join(', ');

  return (
    <form onSubmit={send} className="mt-2 space-y-2" data-testid="first-message-sender" noValidate>
      <details className="text-xs text-ink-2">
        <summary className="cursor-pointer font-semibold">{t('previewLabel')}</summary>
        <pre className="mt-2 whitespace-pre-wrap rounded-lg border border-border bg-ground p-3 font-sans text-ink">
          {text}
        </pre>
      </details>

      {missing.length > 0 && (
        <p role="status" data-testid="first-message-missing" className="text-xs text-amber-900 dark:text-amber-200">
          {t('missing', { fields: missingLabels })}
        </p>
      )}

      {!sent && (
        <div className="flex flex-col sm:flex-row sm:items-end gap-2">
          <div className="min-w-0 flex-1">
            <label htmlFor={recipientId} className="block text-xs font-semibold text-ink-2 mb-1">
              {t('recipientLabel')}
            </label>
            <input
              id={recipientId}
              type="email"
              autoComplete="off"
              required
              value={recipient}
              onChange={(e) => setRecipient(e.target.value)}
              disabled={pending || missing.length > 0}
              aria-describedby={`${recipientId}-hint`}
              className={inputClass}
              data-testid="first-message-recipient"
            />
            <p id={`${recipientId}-hint`} className="text-xs text-muted mt-1">
              {t('recipientHint')}
            </p>
          </div>
          <button
            type="submit"
            disabled={!canSend}
            aria-disabled={!canSend}
            data-testid="first-message-send"
            className="shrink-0 inline-flex items-center justify-center rounded-lg border border-border bg-accent px-3 py-1.5 font-semibold text-ground hover:opacity-90 focus-visible:outline-2 focus-visible:outline-accent disabled:opacity-50 disabled:cursor-not-allowed"
          >
            {pending ? t('sending') : t('button')}
          </button>
        </div>
      )}

      {result?.kind === 'sent' && (
        <p role="status" data-testid="first-message-sent" className="text-xs text-emerald-800 dark:text-emerald-200">
          {t('sent')}
        </p>
      )}
      {result?.kind === 'error' && (
        <p role="alert" data-testid="first-message-error" className="text-xs text-red-700 dark:text-red-300">
          {t(`error.${errorKey(result.reason)}`)}
        </p>
      )}
    </form>
  );
}

/** Server reason → i18n key. Unknown reasons (and server text) fall back to `generic`. */
function errorKey(
  reason: string,
): 'disabled' | 'blocked' | 'wait' | 'incomplete' | 'notConfigured' | 'smtpRefused' | 'moduleOff' | 'readOnlyPlan' | 'generic' {
  // NG-555 (Ö-5) / NG-559 (N-1): the M1 gate refused. Say why (closed or outside the plan, or read-only), not "try again".
  const refusal = moduleRefusalKey(reason);
  if (refusal) return refusal;
  switch (reason) {
    case 'disabled':
      return 'disabled';
    case 'blocked':
      return 'blocked';
    case 'wait':
      return 'wait';
    case 'incomplete':
      return 'incomplete';
    case 'not-configured':
      return 'notConfigured';
    case 'smtp-refused':
      return 'smtpRefused';
    default:
      return 'generic';
  }
}
