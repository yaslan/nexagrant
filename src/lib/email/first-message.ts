import { escapeHtml } from '@/lib/feedback/digest';
import type { MailMessage } from './mailer';
import { missingFirstMessageFields, type FirstMessageField, type FirstMessageFields } from './first-contact';
import { withOptOut } from './opt-out';

/**
 * NG-54 (lawyer Q7) — the one way to make a first message ready: the opt-out of NG-42 is added
 * (`List-Unsubscribe` + the decline / unsubscribe links in both bodies, via `withOptOut`, never
 * a copy of it) and the five required parts are checked. A message with any part missing is
 * not returned, so it can neither be saved as ready nor sent. The template that writes the
 * body (NG-19) supplies the parts; this file writes no text of its own.
 *
 * The privacy-policy link must also appear in every body the recipient reads (HTML, and the
 * plain text when there is one), not only in the form: a link the template dropped is missing.
 */

export type PreparedFirstMessage =
  | { ok: true; message: MailMessage }
  | { ok: false; missing: FirstMessageField[] };

export function prepareFirstMessage(
  message: MailMessage,
  fields: Omit<FirstMessageFields, 'optOutUrl'>,
  optOut: Omit<Parameters<typeof withOptOut>[1], 'source'>
): PreparedFirstMessage {
  const withLinks = withOptOut(message, { ...optOut, source: 'first-message' });

  const privacy = fields.privacyPolicyUrl?.trim() ?? '';
  const privacyInBody =
    privacy !== '' &&
    withLinks.html.includes(escapeHtml(privacy)) &&
    (withLinks.text === undefined || withLinks.text.includes(privacy));

  const missing = missingFirstMessageFields({
    ...fields,
    privacyPolicyUrl: privacyInBody ? privacy : '',
    optOutUrl: withLinks.listUnsubscribe,
  });
  return missing.length === 0 ? { ok: true, message: withLinks } : { ok: false, missing };
}
