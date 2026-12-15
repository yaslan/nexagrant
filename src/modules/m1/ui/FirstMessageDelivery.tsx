'use client';

import Link from 'next/link';
import { useParams } from 'next/navigation';
import { useLocale, useTranslations } from 'next-intl';

import type { FirstMessageField, FirstMessageFields } from '@/lib/email/first-contact';
import { getWorkspaceRoute } from '@/lib/routes';
import {
  Q7_FOOTER_FIELDS,
  buildMailto,
  firstMessageDeliveryMode,
  mailtoDraftBody,
  mailtoFits,
  q7FooterValues,
  type Q7FooterLabels,
} from '@/modules/m1/outreach';
import { CopyButton, outreachButtonClass } from './CopyButton';
import { FirstMessageSender } from './FirstMessageSender';

/**
 * NG-512 (decision K-591294 = A) — the one way a first-message draft leaves an outreach screen.
 *
 * - Switch `first_message_send_enabled` ON  → only FirstMessageSender (the app sends after approval;
 *   a missing lawyer Q7 part keeps its button closed).
 * - Switch OFF (or unread) → only a mailto link built from the same subject and body, with an empty
 *   recipient. The user sends it from their own e-mail program.
 *
 * NG-525 (K-1 = B): the mailto draft carries the same Q7 footer as the app's send (outreach.ts
 * q7FooterText) and a refusal line. It is shown only when every Q7 part is present; otherwise the link
 * is not drawn and the send screen's "missing" notice is shown, with a link to the settings.
 *
 * The branch is `firstMessageDeliveryMode`; /partners/[pic] (PartnerOutreach) and the consortium
 * candidate drafts both render this component and copy neither the branch nor the mailto string.
 *
 * NG-524: in the send branch, `canSend` (the server's `can(role, 'send_first_message')`) decides whether
 * the form is shown; without it the user gets a "no permission" line. A mailto draft longer than
 * MAILTO_MAX_LENGTH gets a hint and a copy button that carries the full draft (subject, blank line,
 * body with the Q7 footer) instead of a truncated link.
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

const linkClass = outreachButtonClass;

export function FirstMessageDelivery({ subject, body, control }: FirstMessageDeliveryProps) {
  const t = useTranslations('OutreachDelivery');
  const tOutreach = useTranslations('PartnerOutreach');
  const tField = useTranslations('FirstContact.fields');
  const tSend = useTranslations('Consortium.outreach.send');
  const locale = useLocale();
  const params = useParams<{ workspace?: string }>();
  const workspace = params?.workspace ?? '';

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

  // Mailto mode. Q7 must be complete: unknown (no control) or any missing part closes the link.
  const q7Complete = control?.fields != null && control.missing.length === 0;
  if (!q7Complete) {
    const missing = control?.fields != null ? control.missing : [...Q7_FOOTER_FIELDS];
    const missingLabels = missing.map((name) => tField(name)).join(', ');
    return (
      <div className="flex flex-col gap-1" data-testid="outreach-mailto-closed">
        <p role="status" data-testid="first-message-missing" className="text-xs text-amber-900 dark:text-amber-200">
          {tSend('missing', { fields: missingLabels })}
        </p>
        {workspace !== '' && (
          <Link
            href={getWorkspaceRoute('settingsFirstMessage', locale, workspace)}
            className="text-xs font-semibold text-accent underline"
            data-testid="outreach-mailto-settings-link"
          >
            {t('q7SettingsLink')}
          </Link>
        )}
      </div>
    );
  }

  const labels: Q7FooterLabels = {
    senderOrganization: tField('senderOrganization'),
    senderPerson: tField('senderPerson'),
    dataSource: tField('dataSource'),
    purpose: tField('purpose'),
    privacyPolicyUrl: tField('privacyPolicyUrl'),
  };
  const mailBody = mailtoDraftBody(body, q7FooterValues(control.fields), labels, t('refuseLine'));

  if (!mailtoFits(subject, mailBody)) {
    // NG-524 fix1 (B-1): the consortium screen has no other copy button, so the hint carries one.
    return (
      <div className="flex flex-col gap-1" data-testid="outreach-mailto-too-long-box">
        <p className="text-xs text-amber-700" data-testid="outreach-mailto-too-long">
          {t('mailtoTooLong')}
        </p>
        <div>
          <CopyButton text={`${subject}\n\n${mailBody}`} label={tOutreach('copyEmail')} />
        </div>
      </div>
    );
  }

  return (
    <div className="flex flex-col gap-1" data-testid="outreach-mailto-box">
      <a href={buildMailto(subject, mailBody)} className={`${linkClass} self-start`} data-testid="outreach-mailto">
        {t('openMail')}
      </a>
      <p className="text-xs text-muted">{t('mailtoHint')}</p>
    </div>
  );
}
