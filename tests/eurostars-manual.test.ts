import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// Keep the DB out of unit tests: alerts are the only DB touch on these paths.
const systemAlertCreate = vi.fn().mockResolvedValue({});
vi.mock('../src/lib/db', () => ({
  prisma: { systemAlert: { create: (...args: unknown[]) => systemAlertCreate(...args) } },
}));

import { EurostarsAdapter } from '../src/lib/adapters/eurostars';
import { ManualEurostarsCallSchema } from '../src/lib/adapters/schemas/eurostars';

const OFFICIAL = 'https://tubitak.gov.tr/tr/duyuru/1709-eureka-eurostars-2026-yili-2-cagrisi-acildi';

describe('Eurostars manual entry (NG-652)', () => {
  const originalFetch = globalThis.fetch;

  beforeEach(() => {
    systemAlertCreate.mockClear();
  });

  afterEach(() => {
    globalThis.fetch = originalFetch;
  });

  it('normalises a hand-entered call with the exact deadline instant and the official source', () => {
    const topic = new EurostarsAdapter().topicFromManualCall(
      { callNumber: 11, deadlineAt: '2026-09-10T14:00:00+02:00', sourceUrl: OFFICIAL },
      new Date('2026-09-06T12:00:00Z')
    );

    expect(topic).not.toBeNull();
    expect(topic!.identifier).toBe('EUROSTARS-CALL-11');
    // 14:00 CEST is 12:00 UTC: the stored instant must not drift by an hour.
    expect(topic!.nextDeadlineAt).toBe('2026-09-10T12:00:00.000Z');
    expect(topic!.deadlines[0]!.tz).toBe('Europe/Brussels');
    expect(topic!.sourceUrl).toBe(OFFICIAL);
    expect(topic!.status).toBe('OPEN');
  });

  it('marks a hand-entered call CLOSED once its deadline has passed', () => {
    const topic = new EurostarsAdapter().topicFromManualCall(
      { callNumber: 11, deadlineAt: '2026-09-10T14:00:00+02:00', sourceUrl: OFFICIAL },
      new Date('2026-12-28T12:00:00Z')
    );

    expect(topic!.status).toBe('CLOSED');
  });

  it('rejects a deadline with no explicit offset instead of guessing the zone', () => {
    const parsed = ManualEurostarsCallSchema.safeParse({
      callNumber: 11,
      deadlineAt: '2026-09-10T14:00:00',
      sourceUrl: OFFICIAL,
    });
    expect(parsed.success).toBe(false);
  });

  it('rejects a deadline with no clock time (never invent the hour)', () => {
    const parsed = ManualEurostarsCallSchema.safeParse({
      callNumber: 11,
      deadlineAt: '2026-09-10',
      sourceUrl: OFFICIAL,
    });
    expect(parsed.success).toBe(false);
  });

  it('rejects a non-https source and a non-positive call number', () => {
    expect(
      ManualEurostarsCallSchema.safeParse({
        callNumber: 11,
        deadlineAt: '2026-09-10T14:00:00+02:00',
        sourceUrl: 'http://tubitak.gov.tr/x',
      }).success
    ).toBe(false);
    expect(
      ManualEurostarsCallSchema.safeParse({
        callNumber: 0,
        deadlineAt: '2026-09-10T14:00:00+02:00',
        sourceUrl: OFFICIAL,
      }).success
    ).toBe(false);
  });

  it('keeps the 403 alert on a stable dedupe key, so daily failures fold into one row', async () => {
    globalThis.fetch = vi.fn().mockResolvedValue({
      ok: false,
      status: 403,
      statusText: 'Forbidden',
      text: async () => '',
    }) as unknown as typeof fetch;

    const first = await new EurostarsAdapter().fetchEurostarsTopics();
    const second = await new EurostarsAdapter().fetchEurostarsTopics();

    expect(first.status).toBe('error');
    expect(second.status).toBe('error');
    expect(systemAlertCreate).toHaveBeenCalledTimes(2);
    const keys = systemAlertCreate.mock.calls.map((c) => JSON.stringify(c[0]));
    expect(keys[0]).toContain('eurostars:fetch-failed');
    // Same message, same key on every run: the alert folds, it does not multiply.
    expect(keys[1]).toBe(keys[0]);
  });
});
