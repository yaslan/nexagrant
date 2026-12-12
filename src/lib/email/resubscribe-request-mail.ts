import { escapeHtml } from '@/lib/feedback/digest';
import type { MailMessage } from './mailer';
import trMessages from '../../../messages/tr.json';
import enMessages from '../../../messages/en.json';

/**
 * NG-502 B-1 (B): the mail with the lift link, sent only to an address that is blocked. Turkish
 * first, English below: the requester has no locale on record. The link is built by the server
 * (`link`); the copy is fixed text from the message files, escaped before it reaches the HTML.
 */
export function renderResubscribeRequestMail(to: string, link: string): MailMessage {
  const tr = trMessages.EmailOptOut.request.mail;
  const en = enMessages.EmailOptOut.request.mail;
  const href = escapeHtml(link);
  return {
    to,
    subject: tr.subject,
    text: [tr.body, `${tr.linkLabel}: ${link}`, '', en.body, `${en.linkLabel}: ${link}`].join('\n'),
    html: `
<p>${escapeHtml(tr.body)}</p>
<p><a href="${href}">${escapeHtml(tr.linkLabel)}</a></p>
<hr/>
<p>${escapeHtml(en.body)}</p>
<p><a href="${href}">${escapeHtml(en.linkLabel)}</a></p>
`,
  };
}
