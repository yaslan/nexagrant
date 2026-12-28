/**
 * NG-644 — a SEDIA deadline is Brussels wall-clock time. A bare date (or `T00:00`) means the day is
 * known and the call closes at 17:00 Brussels: 16:00 UTC in winter, 15:00 UTC in summer. The old code
 * stored 17:00 UTC, one or two hours late.
 */
import { describe, expect, it, vi } from 'vitest';

vi.mock('../src/lib/db', () => ({ prisma: { systemAlert: { create: vi.fn() } } }));

import { brusselsDeadlineToIso } from '../src/lib/call-deadline-time';
import { SediaAdapter } from '../src/lib/adapters/sedia';
import { effectiveTopicStatus } from '../src/lib/call-display';

const NOW = new Date('2026-12-28T12:00:00Z');

describe('brusselsDeadlineToIso', () => {
  it('a bare date in winter (CET, UTC+1) closes at 16:00 UTC', () => {
    expect(brusselsDeadlineToIso('2027-01-20')).toBe('2027-01-20T16:00:00.000Z');
  });

  it('a bare date in summer (CEST, UTC+2) closes at 15:00 UTC', () => {
    expect(brusselsDeadlineToIso('2027-06-15')).toBe('2027-06-15T15:00:00.000Z');
  });

  it('the day the clocks go forward (28 March 2027) already uses CEST', () => {
    expect(brusselsDeadlineToIso('2027-03-28')).toBe('2027-03-28T15:00:00.000Z');
  });

  it('the day the clocks go back (31 October 2027): 17:00 is after the change, so CET and 16:00 UTC', () => {
    expect(brusselsDeadlineToIso('2027-10-31')).toBe('2027-10-31T16:00:00.000Z');
  });

  it('SEDIA `T00:00:00.000+0000` is a date only: same as a bare date, 17:00 Brussels', () => {
    expect(brusselsDeadlineToIso('2027-02-24T00:00:00.000+0000')).toBe('2027-02-24T16:00:00.000Z');
    expect(brusselsDeadlineToIso('2027-09-15T00:00:00.000+0000')).toBe('2027-09-15T15:00:00.000Z');
  });

  it('a value that already names a time is read as Brussels wall-clock time, not UTC', () => {
    expect(brusselsDeadlineToIso('2027-01-20T14:00:00.000+0000')).toBe('2027-01-20T13:00:00.000Z');
    expect(brusselsDeadlineToIso('2026-09-24T17:00:00.000+0000')).toBe('2026-09-24T15:00:00.000Z');
  });

  it('returns null for text that is not a date', () => {
    expect(brusselsDeadlineToIso('')).toBeNull();
    expect(brusselsDeadlineToIso('not a date')).toBeNull();
    expect(brusselsDeadlineToIso('2027-13-40')).toBeNull();
  });
});

describe('open/closed around the last day (17:00–19:00 Brussels, winter)', () => {
  const adapter = new SediaAdapter();
  const topic = adapter.normalizeResult(
    {
      metadata: {
        identifier: ['CREA-CROSS-2027-MEDIALITERACY'],
        title: ['Media literacy'],
        status: ['31094502'],
        budgetOverview: [
          JSON.stringify({ budgetTopicActionMap: { '1': [{ deadlineDates: ['2027-01-20'] }] } }),
        ],
      },
    },
    NOW
  );
  const stored = { status: topic.status, nextDeadlineAt: new Date(topic.nextDeadlineAt!) };

  it('16:59 Brussels on the last day is still open', () => {
    expect(effectiveTopicStatus(stored, new Date('2027-01-20T15:59:00Z'))).toBe(topic.status);
    expect(effectiveTopicStatus(stored, new Date('2027-01-20T15:59:00Z'))).not.toBe('CLOSED');
  });

  it('17:30 Brussels on the last day is already closed (was open until 18:00 with the UTC-17:00 bug)', () => {
    expect(effectiveTopicStatus(stored, new Date('2027-01-20T16:30:00Z'))).toBe('CLOSED');
  });
});

describe('SediaAdapter.normalizeResult — deadline instants in Brussels time', () => {
  const adapter = new SediaAdapter();

  it('budgetOverview bare date in winter → 16:00 UTC, tz Europe/Brussels', () => {
    const item = {
      metadata: {
        identifier: ['CREA-CROSS-2027-MEDIALITERACY'],
        title: ['Media literacy'],
        status: ['31094502'],
        budgetOverview: [
          JSON.stringify({ budgetTopicActionMap: { '1': [{ deadlineDates: ['2027-01-20'] }] } }),
        ],
      },
    };
    const topic = adapter.normalizeResult(item, NOW);
    expect(topic.deadlines).toEqual([{ stage: 1, at: '2027-01-20T16:00:00.000Z', tz: 'Europe/Brussels' }]);
    expect(topic.nextDeadlineAt).toBe('2027-01-20T16:00:00.000Z');
  });

  it('top-level deadlineDate in summer, written as midnight → 15:00 UTC', () => {
    const item = {
      metadata: {
        identifier: ['CERV-2027-SUMMER'],
        title: ['Summer call'],
        status: ['31094502'],
        deadlineDate: ['2027-06-15T00:00:00.000+0000'],
      },
    };
    const topic = adapter.normalizeResult(item, NOW);
    expect(topic.nextDeadlineAt).toBe('2027-06-15T15:00:00.000Z');
  });
});
