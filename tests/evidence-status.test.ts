import { describe, expect, it } from 'vitest';

import {
  EXPIRING_SOON_DAYS,
  evidenceBadge,
  evidenceDisplayBadge,
  expiringSoonWindow,
  isVerifiedStatus,
  validUntilFromInput,
} from '../src/lib/evidence-status';
import { calculateEvidenceHealthScore } from '../src/lib/evidence-health';

/**
 * TASK-MTRH86RCGVEGC — a document nothing has verified must never be shown as verified.
 *
 * The evidence list used to compute its badge from `validUntil` alone: anything that
 * had not expired got the green tick, so `status: 'UNVERIFIED'` was displayed as
 * verified and valid. `Evidence.status` is the real verification column, and these
 * tests pin it to that column rather than to a date.
 */

const NOW = new Date('2026-09-07T12:00:00Z');
const IN_A_YEAR = new Date('2027-09-07T12:00:00Z');
const IN_TEN_DAYS = new Date('2026-09-17T12:00:00Z');
const LAST_YEAR = new Date('2025-09-07T12:00:00Z');

describe('evidenceBadge — verification', () => {
  it('does not print a valid badge for an unverified document', () => {
    // The regression: a long expiry date is not evidence that anyone checked the file.
    expect(evidenceBadge({ status: 'UNVERIFIED', validUntil: IN_A_YEAR }, NOW)).toEqual({
      kind: 'UNVERIFIED',
    });
  });

  it('does not print a valid badge for a document with no expiry and no verification', () => {
    expect(evidenceBadge({ status: 'UNVERIFIED', validUntil: null }, NOW)).toEqual({
      kind: 'UNVERIFIED',
    });
  });

  it('treats a missing status as unverified, not as verified', () => {
    // "We do not know" must fall to the safe side.
    expect(evidenceBadge({}, NOW)).toEqual({ kind: 'UNVERIFIED' });
    expect(evidenceBadge({ status: null }, NOW)).toEqual({ kind: 'UNVERIFIED' });
    expect(evidenceBadge({ status: '' }, NOW)).toEqual({ kind: 'UNVERIFIED' });
  });

  it('treats an unrecognised status as unverified', () => {
    expect(evidenceBadge({ status: 'PROBABLY_FINE' }, NOW)).toEqual({ kind: 'UNVERIFIED' });
  });

  it('reports a refusal as a refusal rather than as unverified', () => {
    expect(evidenceBadge({ status: 'REJECTED', validUntil: IN_A_YEAR }, NOW)).toEqual({
      kind: 'REJECTED',
    });
  });

  it('prints the valid badge only for a verified document', () => {
    expect(evidenceBadge({ status: 'VALID', validUntil: IN_A_YEAR }, NOW)).toEqual({
      kind: 'VALID',
    });
  });

  it('warns about a verified document that is about to expire', () => {
    expect(evidenceBadge({ status: 'VALID', validUntil: IN_TEN_DAYS }, NOW)).toEqual({
      kind: 'EXPIRING_SOON',
      daysLeft: 10,
    });
  });

  it('does not offer the expiry warning as a substitute for verification', () => {
    // An unverified document close to its expiry stays unverified: "10 days left"
    // would imply the certificate behind it had been accepted.
    expect(evidenceBadge({ status: 'UNVERIFIED', validUntil: IN_TEN_DAYS }, NOW)).toEqual({
      kind: 'UNVERIFIED',
    });
  });

  it('reports expiry even for an unverified document', () => {
    // Expiry is a fact carried by the date column, so it outranks verification state.
    expect(evidenceBadge({ status: 'UNVERIFIED', validUntil: LAST_YEAR }, NOW)).toEqual({
      kind: 'EXPIRED',
    });
  });

  it('ignores an unparseable expiry date instead of treating it as expired', () => {
    expect(evidenceBadge({ status: 'VALID', validUntil: 'not-a-date' }, NOW)).toEqual({
      kind: 'VALID',
    });
  });
});

/**
 * TASK-MXUX01JCPCHBM — a bare date ("valid until 19.12.2026") is the whole of that day.
 * It is stored as 00:00 UTC of the day; the badge must not turn it EXPIRED before the
 * day has ended in Türkiye (Europe/Istanbul, UTC+3 with no DST).
 */
describe('evidenceBadge — a bare expiry date covers its whole last day', () => {
  // What the date input writes: `new Date('2026-12-19')` is 00:00 UTC of that day.
  const LAST_DAY = new Date('2026-12-19');
  const verified = (now: string) =>
    evidenceBadge({ status: 'VALID', validUntil: LAST_DAY }, new Date(now));

  it('is not EXPIRED at the start of the last day in Türkiye (00:00 Istanbul = 21:00 UTC of the day before)', () => {
    expect(verified('2026-12-18T21:00:00Z')).toEqual({ kind: 'EXPIRING_SOON', daysLeft: 0 });
  });

  it('is not EXPIRED at noon of the last day in Türkiye', () => {
    expect(verified('2026-12-19T09:00:00Z')).toEqual({ kind: 'EXPIRING_SOON', daysLeft: 0 });
  });

  it('is not EXPIRED in the last minute of the last day in Türkiye (23:59 Istanbul)', () => {
    expect(verified('2026-12-19T20:59:00Z')).toEqual({ kind: 'EXPIRING_SOON', daysLeft: 0 });
  });

  it('is EXPIRED from 00:00 Istanbul on the next day', () => {
    expect(verified('2026-12-19T21:00:00Z')).toEqual({ kind: 'EXPIRED' });
  });

  it('keeps the UTC reading of the last day valid too (00:00 and 12:00 UTC)', () => {
    expect(verified('2026-12-19T00:00:00Z')).toEqual({ kind: 'EXPIRING_SOON', daysLeft: 0 });
    expect(verified('2026-12-19T12:00:00Z')).toEqual({ kind: 'EXPIRING_SOON', daysLeft: 0 });
  });

  it('is EXPIRED from 00:00 UTC of the next day', () => {
    expect(verified('2026-12-20T00:00:00Z')).toEqual({ kind: 'EXPIRED' });
  });

  it('counts EXPIRING_SOON days by calendar day in Türkiye, not by elapsed hours', () => {
    // 10 Dec 15:00 Istanbul → last day 19 Dec: nine calendar days left, whatever the hour.
    const at = (now: string) => evidenceBadge({ status: 'VALID', validUntil: LAST_DAY }, new Date(now));
    expect(at('2026-12-10T12:00:00Z')).toEqual({ kind: 'EXPIRING_SOON', daysLeft: 9 });
    expect(at('2026-12-10T20:30:00Z')).toEqual({ kind: 'EXPIRING_SOON', daysLeft: 9 }); // 23:30 Istanbul
    expect(at('2026-12-10T21:30:00Z')).toEqual({ kind: 'EXPIRING_SOON', daysLeft: 8 }); // 00:30 on 11 Dec
  });

  it('warns exactly up to EXPIRING_SOON_DAYS calendar days ahead and no further', () => {
    const now = new Date('2026-12-10T12:00:00Z');
    const days = (last: string) =>
      evidenceBadge({ status: 'VALID', validUntil: new Date(last) }, now);
    expect(days('2027-01-09')).toEqual({ kind: 'EXPIRING_SOON', daysLeft: EXPIRING_SOON_DAYS });
    expect(days('2027-01-10')).toEqual({ kind: 'VALID' });
  });

  it('gives the same answer for a stored instant that is not midnight', () => {
    // A timestamp on the last day at 10:00 UTC still belongs to that day.
    expect(
      evidenceBadge(
        { status: 'VALID', validUntil: new Date('2026-12-19T10:00:00Z') },
        new Date('2026-12-19T09:00:00Z'),
      ),
    ).toEqual({ kind: 'EXPIRING_SOON', daysLeft: 0 });
  });
});

describe('expiringSoonWindow — the notification scan and the badge cover the same rows', () => {
  it('starts at the Türkiye calendar day of now and ends after the warning window', () => {
    // 19 Dec 21:30 UTC is 20 Dec 00:30 in Istanbul: "today" is 20 Dec.
    const { from, to } = expiringSoonWindow(new Date('2026-12-19T21:30:00Z'));
    expect(from.toISOString()).toBe('2026-12-20T00:00:00.000Z');
    // 20 Dec + 31 days (the 30-day window plus the day it ends on, exclusive).
    expect(to.toISOString()).toBe('2027-01-20T00:00:00.000Z');
  });

  it('includes exactly the stored dates the badge calls EXPIRING_SOON', () => {
    const now = new Date('2026-12-19T21:30:00Z'); // Istanbul 20 Dec 00:30
    const { from, to } = expiringSoonWindow(now);
    for (let offset = -3; offset <= EXPIRING_SOON_DAYS + 3; offset++) {
      const stored = new Date(Date.UTC(2026, 11, 20 + offset));
      const inWindow = stored.getTime() >= from.getTime() && stored.getTime() < to.getTime();
      const soon = evidenceBadge({ status: 'VALID', validUntil: stored }, now).kind === 'EXPIRING_SOON';
      expect(inWindow, `offset ${offset}`).toBe(soon);
    }
  });
});

describe('isVerifiedStatus', () => {
  it('accepts only the states that mean verification passed', () => {
    expect(isVerifiedStatus('VALID')).toBe(true);
    expect(isVerifiedStatus('EXPIRING_SOON')).toBe(true);

    expect(isVerifiedStatus('UNVERIFIED')).toBe(false);
    expect(isVerifiedStatus('REJECTED')).toBe(false);
    expect(isVerifiedStatus('EXPIRED')).toBe(false);
    expect(isVerifiedStatus(undefined)).toBe(false);
    expect(isVerifiedStatus(null)).toBe(false);
  });
});

describe('calculateEvidenceHealthScore — verification', () => {
  it('does not count an unverified document towards the valid total', () => {
    // The readiness figure on the evidence page ("1 Geçerli Belge", "60/100") is shown
    // to the user, so it may not be built out of documents nobody has checked.
    const result = calculateEvidenceHealthScore([
      { id: 'a', status: 'UNVERIFIED', validUntil: null },
    ]);

    expect(result.validCount).toBe(0);
  });

  it('counts a verified document towards the valid total', () => {
    const result = calculateEvidenceHealthScore([
      { id: 'a', status: 'VALID', validUntil: null },
    ]);

    expect(result.validCount).toBe(1);
  });

  it('scores a library of unverified documents below the same library once verified', () => {
    const items = [
      { id: 'a', category: 'CAT-01', validUntil: null },
      { id: 'b', category: 'CAT-02', validUntil: null },
    ];

    const unverified = calculateEvidenceHealthScore(
      items.map((i) => ({ ...i, status: 'UNVERIFIED' })),
    );
    const verified = calculateEvidenceHealthScore(
      items.map((i) => ({ ...i, status: 'VALID' })),
    );

    expect(unverified.score).toBeLessThan(verified.score);
  });
});

/**
 * NG-603 R-1 (decision A): the screen paints a verified status nobody is on record for as
 * unverified. Only the display changes: evidenceBadge, the health score and the bell keep
 * reading the status column.
 */
describe('evidenceDisplayBadge — NG-603 R-1', () => {
  it('a VALID row with no verifiedAt is shown as unverified', () => {
    expect(evidenceDisplayBadge({ status: 'VALID', validUntil: IN_A_YEAR, verifiedAt: null }, NOW)).toEqual({ kind: 'UNVERIFIED' });
    expect(evidenceDisplayBadge({ status: 'VALID', validUntil: null }, NOW)).toEqual({ kind: 'UNVERIFIED' });
  });

  it('an EXPIRING_SOON-range row with no verifiedAt is shown as unverified too', () => {
    expect(evidenceDisplayBadge({ status: 'VALID', validUntil: IN_TEN_DAYS, verifiedAt: null }, NOW)).toEqual({ kind: 'UNVERIFIED' });
  });

  it('a verified row keeps its badge', () => {
    expect(evidenceDisplayBadge({ status: 'VALID', validUntil: IN_A_YEAR, verifiedAt: NOW }, NOW)).toEqual({ kind: 'VALID' });
    expect(evidenceDisplayBadge({ status: 'VALID', validUntil: IN_TEN_DAYS, verifiedAt: NOW.toISOString() }, NOW)).toEqual({
      kind: 'EXPIRING_SOON',
      daysLeft: 10,
    });
  });

  it('expiry and refusal are shown as they are, verifiedAt or not', () => {
    expect(evidenceDisplayBadge({ status: 'VALID', validUntil: LAST_YEAR, verifiedAt: null }, NOW).kind).toBe('EXPIRED');
    expect(evidenceDisplayBadge({ status: 'REJECTED', validUntil: IN_A_YEAR, verifiedAt: null }, NOW)).toEqual({ kind: 'REJECTED' });
  });

  it('does not change evidenceBadge itself (health score and bell read that)', () => {
    expect(evidenceBadge({ status: 'VALID', validUntil: IN_A_YEAR }, NOW)).toEqual({ kind: 'VALID' });
  });
});

/** NG-602: the one helper every writer uses to turn a user's day into the stored value. */
describe('validUntilFromInput — NG-602 validUntil contract', () => {
  it('a YYYY-MM-DD day is stored as 00:00 UTC of that day', () => {
    expect(validUntilFromInput('2027-01-19')?.toISOString()).toBe('2027-01-19T00:00:00.000Z');
  });

  it('a datetime keeps its written day, not the UTC shift of it', () => {
    expect(validUntilFromInput('2027-01-19T23:30:00+03:00')?.toISOString()).toBe('2027-01-19T00:00:00.000Z');
  });

  it('nothing given means no expiry', () => {
    expect(validUntilFromInput('')).toBeNull();
    expect(validUntilFromInput('   ')).toBeNull();
    expect(validUntilFromInput(null)).toBeNull();
    expect(validUntilFromInput(undefined)).toBeNull();
  });

  it('an unreadable value stays an Invalid Date, so the write fails loudly as before', () => {
    expect(Number.isNaN(validUntilFromInput('not a date')!.getTime())).toBe(true);
  });

  it('the stored day reads back as daysLeft 0 on that same day', () => {
    const stored = validUntilFromInput('2026-09-07');
    expect(evidenceBadge({ status: 'VALID', validUntil: stored }, NOW)).toEqual({ kind: 'EXPIRING_SOON', daysLeft: 0 });
  });
});
