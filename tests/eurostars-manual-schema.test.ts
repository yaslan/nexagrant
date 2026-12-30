/**
 * NG-652 review B-3 and Ö-2: the hand-entered deadline and opening date.
 * A deadline is an instant the operator copied from an official notice; the offset must be the
 * Europe/Brussels offset on that day, the calendar day must exist, and no unknown field is allowed.
 */
import { describe, it, expect, vi } from 'vitest';

vi.mock('../src/lib/db', () => ({
  prisma: { systemAlert: { create: vi.fn().mockResolvedValue({}) } },
}));

import { EurostarsAdapter } from '../src/lib/adapters/eurostars';
import { ManualEurostarsCallSchema } from '../src/lib/adapters/schemas/eurostars';

const OFFICIAL = 'https://nif.government.bg/en/news/50';
const base = { callNumber: 12, deadlineAt: '2027-03-04T14:00:00+01:00', sourceUrl: OFFICIAL };

describe('manual deadline offset and calendar (B-3)', () => {
  it('accepts the Brussels winter offset for 4 March 2027', () => {
    expect(ManualEurostarsCallSchema.safeParse(base).success).toBe(true);
  });

  it('rejects the summer offset written on a winter day (the example-copy trap)', () => {
    const r = ManualEurostarsCallSchema.safeParse({ ...base, deadlineAt: '2027-03-04T14:00:00+02:00' });
    expect(r.success).toBe(false);
    expect(JSON.stringify(r)).toContain('+01:00');
  });

  it('rejects a day that does not exist (30 February)', () => {
    expect(ManualEurostarsCallSchema.safeParse({ ...base, deadlineAt: '2027-02-30T14:00:00+01:00' }).success).toBe(false);
  });

  it('rejects a UTC "Z" that is not the Brussels offset on that day', () => {
    expect(ManualEurostarsCallSchema.safeParse({ ...base, deadlineAt: '2027-03-04T14:00:00Z' }).success).toBe(false);
  });

  it('rejects an unknown field instead of dropping it silently (.strict)', () => {
    expect(ManualEurostarsCallSchema.safeParse({ ...base, openDate: '2026-12-17' }).success).toBe(false);
  });

  it('stores 14:00 Brussels winter time as 13:00Z', () => {
    const topic = new EurostarsAdapter().topicFromManualCall(
      ManualEurostarsCallSchema.parse(base),
      new Date('2026-12-30T12:00:00Z')
    );
    expect(topic!.nextDeadlineAt).toBe('2027-03-04T13:00:00.000Z');
    expect(topic!.deadlines[0]!.tz).toBe('Europe/Brussels');
  });
});

describe('manual opening date (Ö-2)', () => {
  const now = new Date('2026-12-30T12:00:00Z');

  it('an opening date in the future makes the call FORTHCOMING and fills plannedOpeningDate', () => {
    const entry = ManualEurostarsCallSchema.parse({ ...base, opensAt: '2027-01-15T10:00:00+01:00' });
    const topic = new EurostarsAdapter().topicFromManualCall(entry, now);
    expect(topic!.status).toBe('FORTHCOMING');
    expect(topic!.plannedOpeningDate).toBe('2027-01-15T09:00:00.000Z');
  });

  it('no opening date means no invented opening date and the normal OPEN status', () => {
    const topic = new EurostarsAdapter().topicFromManualCall(ManualEurostarsCallSchema.parse(base), now);
    expect(topic!.plannedOpeningDate).toBeNull();
    expect(topic!.status).toBe('OPEN');
  });

  it('an opening date at or after the deadline is rejected', () => {
    const r = ManualEurostarsCallSchema.safeParse({ ...base, opensAt: '2027-03-05T10:00:00+01:00' });
    expect(r.success).toBe(false);
  });

  it('an opening date with a wrong offset is rejected like a deadline', () => {
    const r = ManualEurostarsCallSchema.safeParse({ ...base, opensAt: '2027-01-15T10:00:00+02:00' });
    expect(r.success).toBe(false);
  });
});
