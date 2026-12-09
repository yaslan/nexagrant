'use client';

import { useTranslations } from 'next-intl';

import type { FirstMessageField, FirstMessageFields } from '@/lib/email/first-contact';
import { buildMailto, firstMessageDeliveryMode, mailtoFits } from '@/modules/m1/outreach';
import { FirstMessageSender } from './FirstMessageSender';

/**
 * NG-512 (decision K-591294 = A) — the one way a first-message draft leaves an outreach screen.
 *
 * - Switch `first_message_send_enabled` ON  → only FirstMessageSender (the app sends after approval;
 *   a missing lawyer Q7 part keeps its button closed).
 * - Switch OFF (or unread) → only a mailto link built by `buildMailto` from the same subject/body,
 *   with an empty recipient. The user sends it from their own e-mail program.
 *
 * The branch is `firstMessageDeliveryMode`; /partners/[pic] (PartnerOutreach) and the consortium
 * candidate drafts both render this component and copy neither the branch nor the mailto string.
 *
 * NG-524: in the send branch, `canSend` (the server's `can(role, 'send_first_message')`) decides whether
 * the form is shown; without it the user gets a "no permission" line. A mailto draft longer than
 * MAILTO_MAX_LENGTH gets a hint instead of a link: the copy button above the text carries the draft.
 */

export interface FirstMessageDeliveryControl {
  enabled: boolean;
  /** NG-524: the role may send a first message (`send_first_message`). Computed on the server. */
  canSend: boolean;
  fields: FirstMessageFields | null;
  missing: FirstMessageField[];
}

export interface FirstMessageDeliveryProps {
  subject: string;
  body: string;
  /** Switch state and Q7 parts, read on the server (first-message-control.ts). Absent = switch off. */
  control: FirstMessageDeliveryControl | null | undefined;
}

const linkClass =
  'inline-flex items-center justify-center rounded-lg border border-border bg-surface px-3 py-1.5 text-xs font-semibold text-ink hover:bg-surface-hover focus-visible:outline-2 focus-visible:outline-accent';

export function FirstMessageDelivery({ subject, body, control }: FirstMessageDeliveryProps) {
  const t = useTranslations('OutreachDelivery');

  if (firstMessageDeliveryMode(control) === 'send' && control) {
    if (!control.canSend) {
      return (
        <p className="text-xs text-amber-700" data-testid="first-message-no-permission">
          {t('noPermission')}
        </p>
      );
    }
    return (
      <FirstMessageSender subject={subject} body={body} fields={control.fields} missing={control.missing} />
    );
  }

  if (!mailtoFits(subject, body)) {
    return (
      <p className="text-xs text-amber-700" data-testid="outreach-mailto-too-long">
        {t('mailtoTooLong')}
      </p>
    );
  }

  return (
    <div className="flex flex-col gap-1" data-testid="outreach-mailto-box">
      <a href={buildMailto(subject, body)} className={`${linkClass} self-start`} data-testid="outreach-mailto">
        {t('openMail')}
      </a>
      <p className="text-xs text-muted">{t('mailtoHint')}</p>
    </div>
  );
}
