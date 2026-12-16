/**
 * NG-454 — "Proje Fırsatına Dönüştür" 404.
 *
 * Root cause (docs/agent-results/NG-454-coe-gnd.md): the call detail fallback asked SEDIA for the
 * topic code as free text (`searchSedia({ text: id, pageSize: 5 })`). SEDIA splits the code into
 * tokens and the stable `identifier ASC` sort puts five CREA-* topics first, so the exact topic
 * never reached the page and the route answered 404. Measured live on 2026-12-06:
 * free text → 892 hits, first five CREA-*; `terms.identifier` → 1 hit, the topic itself.
 *
 * These tests pin the exact-identifier lookup and the resolver that stores what it finds.
 */
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { resetSediaExactLookupCache, SediaAdapter } from '@/lib/adapters/sedia';
import type { SediaTopic } from '@/lib/adapters/schemas/sedia';
import { parseTopicCode, resolveTopicByCode, type ResolveTopicDeps } from '@/lib/calls/resolve-topic';
import { prefillFromLiveTopic, prefillFromStoredTopic } from '@/lib/calls/opportunity-prefill';

const CODE = 'HORIZON-CL2-2027-01-HERITAGE-03';

const hit = (identifier: string) => ({
  metadata: { identifier: [identifier], title: [`Title ${identifier}`], status: ['31094502'] },
});

beforeEach(() => {
  resetSediaExactLookupCache();
});

afterEach(() => {
  vi.unstubAllGlobals();
});

async function sentQuery(init: RequestInit): Promise<{ bool: { must: Record<string, unknown>[] } }> {
  const q = (init.body as FormData).get('query');
  return JSON.parse(await (q as Blob).text());
}

describe('SediaAdapter.findTopicByIdentifier — exact match by code', () => {
  test('asks SEDIA for the identifier as a term, quoted text, any status', async () => {
    const fetchMock = vi.fn((_url: string, _init: RequestInit) =>
      Promise.resolve(Response.json({ totalResults: 1, results: [hit(CODE)] })),
    );
    vi.stubGlobal('fetch', fetchMock);

    const found = await new SediaAdapter().findTopicByIdentifier(CODE);

    expect(found.status === 'found' && found.topic.identifier).toBe(CODE);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0]!;
    expect(new URL(url).searchParams.get('text')).toBe(`"${CODE}"`);
    const query = await sentQuery(init);
    expect(query.bool.must).toContainEqual({ terms: { identifier: [CODE] } });
    // A closed call must still resolve: no status filter on a code lookup.
    expect(query.bool.must.some((c) => 'terms' in c && 'status' in (c.terms as object))).toBe(false);
  });

  test('a lower-case code is also sent in the portal spelling (SEDIA terms are case-sensitive)', async () => {
    const fetchMock = vi.fn((_url: string, _init: RequestInit) =>
      Promise.resolve(Response.json({ totalResults: 1, results: [hit(CODE)] })),
    );
    vi.stubGlobal('fetch', fetchMock);

    const found = await new SediaAdapter().findTopicByIdentifier(CODE.toLowerCase());

    expect(found.status === 'found' && found.topic.identifier).toBe(CODE);
    const query = await sentQuery(fetchMock.mock.calls[0]![1]);
    expect(query.bool.must).toContainEqual({ terms: { identifier: [CODE.toLowerCase(), CODE] } });
  });

  test('returns only the exact topic, never the first fuzzy hit', async () => {
    // What production saw for the free-text query: CREA rows first.
    vi.stubGlobal(
      'fetch',
      vi.fn(() =>
        Promise.resolve(
          Response.json({ totalResults: 3, results: [hit('CREA-CROSS-2027-INNOVLAB'), hit('CREA-CROSS-2027-MFP')] }),
        ),
      ),
    );
    expect(await new SediaAdapter().findTopicByIdentifier(CODE)).toEqual({ status: 'not_found' });
  });

  test('SEDIA down is "unavailable", not "no such topic"', async () => {
    vi.stubGlobal('fetch', vi.fn(() => Promise.resolve(new Response('nope', { status: 503 }))));
    const r = await new SediaAdapter().findTopicByIdentifier(CODE);
    expect(r.status).toBe('unavailable');
  });

  test('the old free-text lookup misses the topic on the payload production returned (regression proof)', async () => {
    const crea = [
      'CREA-CROSS-2027-INNOVLAB',
      'CREA-CROSS-2027-JOURPART-COLLABORATIONS',
      'CREA-CROSS-2027-JOURPART-PLURALISM',
      'CREA-CROSS-2027-MEDIALITERACY',
      'CREA-CROSS-2027-MFP',
    ];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (_url: string, init: RequestInit) => {
        const exact = (await sentQuery(init)).bool.must.some((c) => 'terms' in c && 'identifier' in (c.terms as object));
        return Response.json(
          exact ? { totalResults: 1, results: [hit(CODE)] } : { totalResults: 892, results: crea.map(hit) },
        );
      }),
    );
    const adapter = new SediaAdapter();
    const freeText = await adapter.searchSedia({ text: CODE, pageSize: 5 });
    expect(freeText.topics.find((t) => t.identifier === CODE)).toBeUndefined();
    const exact = await adapter.findTopicByIdentifier(CODE);
    expect(exact.status === 'found' && exact.topic.identifier).toBe(CODE);
  });
});

describe('parseTopicCode', () => {
  test('accepts a portal code and trims it', () => {
    expect(parseTopicCode(`  ${CODE} `)).toBe(CODE);
    expect(parseTopicCode('ERC-2027-STG')).toBe('ERC-2027-STG');
  });
  test.each([['', ''], ['spaces', 'HORIZON CL2'], ['path', '../etc/passwd'], ['query', 'A-1?x=1'], ['array', ['A-1']], ['number', 7], ['long', `A-${'1'.repeat(300)}`], ['single token', 'HORIZON']])(
    'refuses %s',
    (_label, raw) => {
      expect(parseTopicCode(raw)).toBeNull();
    },
  );
});

function topic(identifier: string): SediaTopic {
  return new SediaAdapter().normalizeResult(hit(identifier));
}

function deps(over: Partial<ResolveTopicDeps> = {}): ResolveTopicDeps & { calls: string[] } {
  const calls: string[] = [];
  return {
    calls,
    findStored: vi.fn(async (code: string) => {
      calls.push(`findStored:${code}`);
      return null;
    }),
    fetchExact: vi.fn(async (code: string) => {
      calls.push(`fetchExact:${code}`);
      return { status: 'found' as const, topic: topic(CODE) };
    }),
    store: vi.fn(async (t: SediaTopic) => {
      calls.push(`store:${t.identifier}`);
      return true;
    }),
    ...over,
  };
}

describe('resolveTopicByCode', () => {
  test('a stored topic is used as-is: no SEDIA round trip', async () => {
    const d = deps({ findStored: vi.fn(async () => CODE) });
    expect(await resolveTopicByCode(CODE, d)).toEqual({ kind: 'stored', identifier: CODE });
    expect(d.fetchExact).not.toHaveBeenCalled();
  });

  test('a topic missing from the DB is fetched by exact code and stored, then read back', async () => {
    let stored = false;
    const d = deps({
      findStored: vi.fn(async () => (stored ? CODE : null)),
      store: vi.fn(async () => {
        stored = true;
        return true;
      }),
    });
    expect(await resolveTopicByCode(CODE, d)).toEqual({ kind: 'stored', identifier: CODE });
    expect(d.store).toHaveBeenCalledTimes(1);
    expect(d.findStored).toHaveBeenCalledTimes(2);
  });

  test('storing it twice is safe: a second resolve finds it stored and does not write', async () => {
    let stored = false;
    const d = deps({
      findStored: vi.fn(async () => (stored ? CODE : null)),
      store: vi.fn(async () => {
        stored = true;
        return true;
      }),
    });
    await resolveTopicByCode(CODE, d);
    await resolveTopicByCode(CODE, d);
    expect(d.store).toHaveBeenCalledTimes(1);
    expect(d.fetchExact).toHaveBeenCalledTimes(1);
  });

  test('a failed store still answers with the live topic (the page renders, nothing is invented)', async () => {
    const d = deps({ store: vi.fn(async () => false) });
    const r = await resolveTopicByCode(CODE, d);
    expect(r.kind).toBe('live');
    expect(r.kind === 'live' && r.topic.identifier).toBe(CODE);
  });

  test('SEDIA has no such topic → not_found', async () => {
    const d = deps({ fetchExact: vi.fn(async () => ({ status: 'not_found' as const })) });
    expect(await resolveTopicByCode(CODE, d)).toEqual({ kind: 'not_found' });
    expect(d.store).not.toHaveBeenCalled();
  });

  test('SEDIA unreachable → unavailable, not "does not exist"', async () => {
    const d = deps({ fetchExact: vi.fn(async () => ({ status: 'unavailable' as const, reason: 'HTTP 503' })) });
    expect(await resolveTopicByCode(CODE, d)).toEqual({ kind: 'unavailable' });
  });

  test('input that is not a code never reaches SEDIA', async () => {
    const d = deps();
    expect(await resolveTopicByCode('climate adaptation', d)).toEqual({ kind: 'not_found' });
    expect(d.fetchExact).not.toHaveBeenCalled();
  });
});

describe('opportunity prefill', () => {
  test('stored topic: next deadline with its zone, budget in minor units with the call currency', () => {
    const p = prefillFromStoredTopic({
      identifier: CODE,
      title: 'Circular craft',
      nextDeadlineAt: new Date('2027-02-10T16:00:00.000Z'),
      deadlines: [{ stage: 1, at: '2027-02-10T16:00:00.000Z', tz: 'Europe/Brussels' }],
      budgetPerProjectCents: 350_000_000n,
      call: { currency: 'EUR' },
    });
    expect(p).toEqual({
      status: 'found',
      code: CODE,
      title: 'Circular craft',
      deadlineAt: '2027-02-10T16:00:00.000Z',
      deadlineTz: 'Europe/Brussels',
      budgetPerProjectCents: 350_000_000,
      currency: 'EUR',
    });
  });

  test('stored topic without a published budget or deadline: null, never 0', () => {
    const p = prefillFromStoredTopic({
      identifier: CODE,
      title: 'T',
      nextDeadlineAt: null,
      deadlines: null,
      budgetPerProjectCents: null,
      call: null,
    });
    expect(p).toMatchObject({ deadlineAt: null, deadlineTz: null, budgetPerProjectCents: null, currency: 'EUR' });
  });

  test('a deadline SEDIA sends unreadable is "not published", never a thrown error (NG-454 bulgu 1)', () => {
    // The portal answered; the record just has no readable date. A throw here used to surface as
    // "the portal did not answer" on the create form.
    const t = { ...topic(CODE), nextDeadlineAt: 'not-a-date', deadlines: [] };
    expect(() => prefillFromLiveTopic(t as SediaTopic)).not.toThrow();
    expect(prefillFromLiveTopic(t as SediaTopic)).toMatchObject({
      status: 'found',
      code: CODE,
      deadlineAt: null,
      deadlineTz: null,
    });
  });

  test('one unreadable entry in the deadline list does not hide the readable deadline and its zone (NG-454 bulgu 1)', () => {
    const t = {
      ...topic(CODE),
      nextDeadlineAt: '2027-02-10T16:00:00.000Z',
      deadlines: [
        { stage: 1, at: 'garbage', tz: 'Europe/Lisbon' },
        { stage: 2, at: '2027-02-10T16:00:00.000Z', tz: 'Europe/Brussels' },
      ],
    };
    expect(() => prefillFromLiveTopic(t as SediaTopic)).not.toThrow();
    expect(prefillFromLiveTopic(t as SediaTopic)).toMatchObject({
      deadlineAt: '2027-02-10T16:00:00.000Z',
      deadlineTz: 'Europe/Brussels',
    });
  });

  test('live SEDIA topic: EUR, Brussels deadline', () => {
    const t = { ...topic(CODE), budgetPerProjectCents: 1_050_000_000, nextDeadlineAt: '2027-02-10T16:00:00.000Z', deadlines: [{ stage: 1, at: '2027-02-10T16:00:00.000Z', tz: 'Europe/Brussels' }] };
    expect(prefillFromLiveTopic(t as SediaTopic)).toMatchObject({
      status: 'found',
      code: CODE,
      deadlineAt: '2027-02-10T16:00:00.000Z',
      deadlineTz: 'Europe/Brussels',
      budgetPerProjectCents: 1_050_000_000,
      currency: 'EUR',
    });
  });
});
