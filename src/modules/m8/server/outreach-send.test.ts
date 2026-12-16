import { describe, expect, it } from 'vitest';
import { MailSendError } from '@/lib/email/mailer';
import { classifySendFailure } from './outreach-send';

/**
 * NG-577: only a failure that proves the mail did not go out may give the draft back to the user.
 * Everything else is "nobody knows"; calling it "not sent" would invite a second mail.
 */
describe('classifySendFailure', () => {
  it.each([
    ['EENVELOPE', 550],
    ['EMESSAGE', 554],
    ['EAUTH', 535],
    ['ENOAUTH', null],
    ['EDNS', null],
  ])('%s: the server refused it or was never reached → not_sent', (code, responseCode) => {
    expect(classifySendFailure(new MailSendError(code, responseCode))).toBe('not_sent');
  });

  it('a refused connection → not_sent, though nodemailer calls it ESOCKET', () => {
    expect(classifySendFailure(new MailSendError('ESOCKET', null, 'ECONNREFUSED'))).toBe('not_sent');
  });

  it.each(['ESOCKET', 'ECONNECTION', 'ETIMEDOUT', 'EPROTOCOL', 'ETLS', 'ESTREAM', 'UNKNOWN'])('%s → unconfirmed', (code) => {
    expect(classifySendFailure(new MailSendError(code, null))).toBe('unconfirmed');
  });

  it('an error the mailer did not make, even one that carries a known code → unconfirmed', () => {
    expect(classifySendFailure(new Error('boom'))).toBe('unconfirmed');
    expect(classifySendFailure(Object.assign(new Error('x'), { code: 'EAUTH' }))).toBe('unconfirmed');
    expect(classifySendFailure(undefined)).toBe('unconfirmed');
  });
});
