import { describe, expect, it } from 'vitest';
import { renderResubscribeRequestMail } from '../resubscribe-request-mail';
import trMessages from '../../../../messages/tr.json';
import enMessages from '../../../../messages/en.json';

/** NG-502 B-1 (B): the lift-link mail — one link, the address it went to, escaped HTML. */
describe('renderResubscribeRequestMail', () => {
  const LINK = 'https://app.example.invalid/tr/email-resubscribe?t=abc.def-ghi';

  it('goes to the requested address and carries the lift link in both text and html', () => {
    const m = renderResubscribeRequestMail('kisi@example.invalid', LINK);
    expect(m.to).toBe('kisi@example.invalid');
    expect(m.text).toContain(LINK);
    expect(m.html).toContain(`href="${LINK}"`);
  });

  it('has the subject and both bodies (Turkish, then English) from the message catalogs', () => {
    const m = renderResubscribeRequestMail('kisi@example.invalid', LINK);
    const tr = trMessages.EmailOptOut.request.mail;
    const en = enMessages.EmailOptOut.request.mail;
    expect(m.subject).toBe(tr.subject);
    expect(m.text ?? '').toContain(tr.body);
    expect(m.text ?? '').toContain(en.body);
    expect((m.text ?? '').indexOf(tr.body)).toBeLessThan((m.text ?? '').indexOf(en.body));
  });

  it('escapes a link that would break out of the href attribute', () => {
    const hostile = 'https://app.example.invalid/x?t="><script>alert(1)</script>';
    const m = renderResubscribeRequestMail('kisi@example.invalid', hostile);
    expect(m.html).not.toContain('<script>');
    expect(m.html).not.toContain('"><script>');
  });
});
