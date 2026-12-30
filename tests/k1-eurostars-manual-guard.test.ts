/**
 * NG-652 review Ö-1 (a day-only scrape must not overwrite a timed manual entry) and B-4 (a manual
 * entry must not close the open 403 alert). Runs the real `syncK1Topics` against an in-memory stub.
 */
import { describe, it, expect, beforeEach, vi } from 'vitest';
import type { AdapterResult, BaseTopic } from '../src/lib/adapters/schemas/common';
import { adapterOk } from '../src/lib/adapters/schemas/common';

interface StubRow {
  [key: string]: unknown;
}

const topics = new Map<string, StubRow>();
const calls = new Map<string, StubRow>();

vi.mock('@/lib/db', () => ({
  prisma: {
    $executeRaw: vi.fn(async (_sql: TemplateStringsArray, json: string, max: number, topicId: string) => {
      for (const [identifier, row] of topics) {
        if (row.id === topicId) {
          const log = Array.isArray(row.changeLog) ? (row.changeLog as unknown[]) : [];
          topics.set(identifier, { ...row, changeLog: [...log, JSON.parse(json)].slice(-max) });
          return 1;
        }
      }
      return 0;
    }),
    $transaction: vi.fn(async (ops: Array<Promise<unknown>>) => Promise.all(ops)),
    systemAlert: { create: vi.fn(async ({ data }: { data: StubRow }) => data) },
    rawFetch: {
      findFirst: vi.fn(async () => null),
      create: vi.fn(async ({ data }: { data: StubRow }) => data),
    },
    programme: { upsert: vi.fn(async ({ create }: { create: StubRow }) => create) },
    call: {
      findUnique: vi.fn(async ({ where }: { where: { callIdentifier: string } }) => calls.get(where.callIdentifier) ?? null),
      upsert: vi.fn(async ({ where, create, update }: { where: { callIdentifier: string }; create: StubRow; update: StubRow }) => {
        const existing = calls.get(where.callIdentifier);
        if (existing) {
          const merged = { ...existing, ...update };
          calls.set(where.callIdentifier, merged);
          return merged;
        }
        const row = { id: `call-${calls.size + 1}`, ...create };
        calls.set(where.callIdentifier, row);
        return row;
      }),
    },
    topic: {
      findUnique: vi.fn(async ({ where }: { where: { identifier: string } }) => topics.get(where.identifier) ?? null),
      create: vi.fn(async ({ data }: { data: StubRow }) => {
        const row = { id: `topic-${topics.size + 1}`, ...data };
        topics.set(String(data.identifier), row);
        return row;
      }),
      update: vi.fn(async ({ where, data }: { where: { id: string }; data: StubRow }) => {
        for (const [identifier, row] of topics) {
          if (row.id === where.id) {
            const merged = { ...row, ...data };
            topics.set(identifier, merged);
            return merged;
          }
        }
        throw new Error(`no topic with id ${where.id}`);
      }),
    },
  },
}));

vi.mock('@/lib/logger', () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() } }));

const recordAlert = vi.hoisted(() => vi.fn(async (..._args: unknown[]) => undefined));
const resolveAlerts = vi.hoisted(() => vi.fn(async (..._args: unknown[]) => undefined));
vi.mock('@/lib/observability/system-alert', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/observability/system-alert')>();
  return { ...actual, recordAlert, resolveAlerts };
});

const carry = vi.hoisted(() => vi.fn(async (..._args: unknown[]) => null));
vi.mock('@/lib/calls/call-changes', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/calls/call-changes')>();
  return { ...actual, carryCallChanges: carry };
});

const { syncK1Topics } = await import('../src/lib/jobs/tasks/k1-daily-calls');

const OFFICIAL = 'https://nif.government.bg/en/news/50';
const SCRAPER_URL = 'https://eurekanetwork.org/programmes/eurostars/';
const ID = 'EUROSTARS-CALL-12';

function eurostarsTopic(at: string, overrides: Partial<BaseTopic> = {}): BaseTopic {
  return {
    identifier: ID,
    title: 'Eurostars Call 12',
    status: 'OPEN',
    callIdentifier: ID,
    callTitle: 'Eurostars Call 12',
    isLumpSum: false,
    isTwoStage: false,
    deadlines: [{ stage: 1, at, tz: 'Europe/Brussels' }],
    nextDeadlineAt: at,
    ageInDays: null,
    eligibility: { restricted: null, eligibleCountries: [], countriesExcluded: [] },
    keywords: [],
    sourceUrl: SCRAPER_URL,
    ...overrides,
  } as BaseTopic;
}

function eurostarsSource(list: BaseTopic[]): AdapterResult<BaseTopic> {
  return { source: 'eurostars', status: 'ok', topicsProcessed: list.length, topics: list, schemaDrift: [] } as AdapterResult<BaseTopic>;
}

/** The manual entry for Call 12, as the operator's file produces it: 14:00 Brussels winter = 13:00Z. */
const MANUAL_AT = '2027-03-04T13:00:00.000Z';

function seedManualTopic(): void {
  topics.set(ID, {
    id: 'topic-manual',
    identifier: ID,
    status: 'OPEN',
    title: 'Eurostars Call 12',
    changeLog: [],
    deadlines: [{ stage: 1, at: MANUAL_AT, tz: 'Europe/Brussels' }],
    nextDeadlineAt: new Date(MANUAL_AT),
    sourceUrl: OFFICIAL,
    budgetPerProjectCents: null,
    numProjects: null,
    typeOfAction: null,
    isLumpSum: false,
    isTwoStage: false,
    callId: 'call-1',
  });
}

beforeEach(() => {
  topics.clear();
  calls.clear();
  recordAlert.mockClear();
  resolveAlerts.mockClear();
});

describe('Ö-1: a day-only scrape does not overwrite a timed manual entry', () => {
  it('keeps the manual deadline and official source when the scrape names only the same day', async () => {
    seedManualTopic();
    await syncK1Topics([eurostarsSource([eurostarsTopic('2027-03-04T17:00:00.000Z')])]);

    const stored = topics.get(ID)!;
    expect(stored.nextDeadlineAt).toEqual(new Date(MANUAL_AT));
    expect(stored.sourceUrl).toBe(OFFICIAL);
    expect(stored.deadlines).toEqual([{ stage: 1, at: MANUAL_AT, tz: 'Europe/Brussels' }]);
    expect(calls.get(ID)?.url).toBe(OFFICIAL);
  });

  it('a scrape naming a DIFFERENT day is not written, and an alert names the call (kept, not guessed)', async () => {
    seedManualTopic();
    await syncK1Topics([eurostarsSource([eurostarsTopic('2027-03-05T17:00:00.000Z')])]);

    expect(topics.get(ID)!.nextDeadlineAt).toEqual(new Date(MANUAL_AT));
    expect(recordAlert).toHaveBeenCalledWith(
      expect.objectContaining({
        level: 'warn',
        source: 'k1_daily_calls',
        dedupeKey: `k1:eurostars-manual-conflict:${ID}`,
      })
    );
  });

  it('a call with no manual entry is still updated by the day-only scrape (normal behaviour)', async () => {
    topics.set(ID, { id: 'topic-scraped', identifier: ID, status: 'OPEN', title: 'x', changeLog: [], deadlines: [{ stage: 1, at: '2027-03-04T17:00:00.000Z', tz: 'Europe/Brussels' }], nextDeadlineAt: new Date('2027-03-04T17:00:00.000Z'), sourceUrl: SCRAPER_URL, callId: 'call-1' });
    await syncK1Topics([eurostarsSource([eurostarsTopic('2027-04-01T17:00:00.000Z')])]);
    expect(topics.get(ID)!.nextDeadlineAt).toEqual(new Date('2027-04-01T17:00:00.000Z'));
  });

  it('a manual entry (fromManualEntry) is written even when it is 17:00Z, so the operator is never ignored', async () => {
    seedManualTopic();
    const manual = eurostarsTopic('2027-03-04T17:00:00.000Z', { sourceUrl: OFFICIAL });
    await syncK1Topics([adapterOk('eurostars', [manual])], { fromManualEntry: true, resolveSourceAlerts: false });
    expect(topics.get(ID)!.nextDeadlineAt).toEqual(new Date('2027-03-04T17:00:00.000Z'));
  });
});

describe('B-4: a manual entry does not close the source alerts of a failing source', () => {
  it('resolveSourceAlerts: false leaves the 403 alerts open', async () => {
    await syncK1Topics([adapterOk('eurostars', [eurostarsTopic(MANUAL_AT, { sourceUrl: OFFICIAL })])], {
      fromManualEntry: true,
      resolveSourceAlerts: false,
    });
    expect(resolveAlerts).not.toHaveBeenCalled();
  });

  it('by default a source that answered still closes its own failure alerts (existing behaviour)', async () => {
    await syncK1Topics([eurostarsSource([eurostarsTopic(MANUAL_AT)])]);
    expect(resolveAlerts).toHaveBeenCalled();
  });
});

// NG-652 review Ö-1a (an unparsed scraped date keeps the manual entry), Ö-1c (the warning says what to
// do and closes when the days agree), Ö-2a (status from the stored opening and deadline), and the
// N6 mutant (the day comparison is the Brussels day, not the UTC day).
const CONFLICT_KEY = `k1:eurostars-manual-conflict:${ID}`;
const resolvedKeys = () => resolveAlerts.mock.calls.map((c) => JSON.stringify(c[0]));
const conflictAlerts = () =>
  recordAlert.mock.calls
    .map((c) => c[0] as { dedupeKey?: string; message?: string })
    .filter((a) => a.dedupeKey === CONFLICT_KEY);

describe('Ö-1a: a scrape with no parsed date does not erase a timed manual entry', () => {
  it('keeps the manual deadline and official link, and raises a warning naming the call', async () => {
    seedManualTopic();
    await syncK1Topics([eurostarsSource([{ ...eurostarsTopic(''), nextDeadlineAt: null, deadlines: [] } as BaseTopic])]);

    const stored = topics.get(ID)!;
    expect(stored.nextDeadlineAt).toEqual(new Date(MANUAL_AT));
    expect(stored.sourceUrl).toBe(OFFICIAL);
    const alerts = conflictAlerts();
    expect(alerts).toHaveLength(1);
    expect(alerts[0]?.message).toContain('yok, ay adı çözülemedi');
  });
});

describe('Ö-1c: the conflict warning says what to do and closes when the days agree', () => {
  it('names the official notice and the jobs:eurostars-manual command', async () => {
    seedManualTopic();
    await syncK1Topics([eurostarsSource([eurostarsTopic('2027-03-05T17:00:00.000Z')])]);
    const alerts = conflictAlerts();
    expect(alerts).toHaveLength(1);
    expect(alerts[0]?.message).toContain('Resmî duyuruyu kontrol edin');
    expect(alerts[0]?.message).toContain('pnpm jobs:eurostars-manual');
  });

  it('a scrape that names the same Brussels day closes the open warning (resolveAlerts with the same key)', async () => {
    seedManualTopic();
    await syncK1Topics([eurostarsSource([eurostarsTopic('2027-03-04T17:00:00.000Z')])]);
    expect(resolvedKeys().some((s) => s.includes(CONFLICT_KEY))).toBe(true);
    expect(conflictAlerts()).toHaveLength(0);
  });
});

describe('Ö-2a: the status follows the stored opening and deadline, not the stale FORTHCOMING', () => {
  it('a call whose opening date has passed becomes OPEN', async () => {
    seedManualTopic();
    topics.get(ID)!.status = 'FORTHCOMING';
    calls.set(ID, { id: 'call-1', callIdentifier: ID, openDate: new Date('2020-01-15T09:00:00.000Z') });
    await syncK1Topics([eurostarsSource([eurostarsTopic('2027-03-04T17:00:00.000Z')])]);
    expect(topics.get(ID)!.status).toBe('OPEN');
  });

  it('a call whose opening date is still ahead stays FORTHCOMING', async () => {
    seedManualTopic();
    topics.get(ID)!.status = 'OPEN';
    calls.set(ID, { id: 'call-1', callIdentifier: ID, openDate: new Date('2099-01-15T09:00:00.000Z') });
    await syncK1Topics([eurostarsSource([eurostarsTopic('2027-03-04T17:00:00.000Z')])]);
    expect(topics.get(ID)!.status).toBe('FORTHCOMING');
  });

  it('a manual entry whose deadline has passed is CLOSED (N12: a past manual record is not left open)', async () => {
    seedManualTopic();
    topics.get(ID)!.nextDeadlineAt = new Date('2020-03-04T13:00:00.000Z');
    topics.get(ID)!.status = 'OPEN';
    await syncK1Topics([eurostarsSource([eurostarsTopic('2020-03-04T17:00:00.000Z')])]);
    expect(topics.get(ID)!.status).toBe('CLOSED');
  });
});

describe('N6: the same-day test is the Brussels calendar day, not the UTC day', () => {
  it('23:30Z on 4 March is 00:30 on 5 March in Brussels, so a 5 March scrape agrees and is not a conflict', async () => {
    seedManualTopic();
    topics.get(ID)!.nextDeadlineAt = new Date('2027-03-04T23:30:00.000Z');
    topics.get(ID)!.deadlines = [{ stage: 1, at: '2027-03-04T23:30:00.000Z', tz: 'Europe/Brussels' }];
    await syncK1Topics([eurostarsSource([eurostarsTopic('2027-03-05T17:00:00.000Z')])]);
    expect(conflictAlerts()).toHaveLength(0);
    expect(topics.get(ID)!.nextDeadlineAt).toEqual(new Date('2027-03-04T23:30:00.000Z'));
    expect(resolvedKeys().some((s) => s.includes(CONFLICT_KEY))).toBe(true);
  });
});
