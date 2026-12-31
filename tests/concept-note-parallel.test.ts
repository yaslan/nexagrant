import { beforeEach, describe, expect, test, vi } from 'vitest';

/**
 * NG-474: concept-note sections are drafted in parallel (at most 3 in flight).
 *
 * Checks, against the real draft action with the model and the DB mocked:
 * - the in-flight ceiling is 3 and is actually reached (it is parallel, not serial);
 * - the saved note keeps template order whatever order the calls finish in;
 * - one section failing leaves the others saved (NG-466 partial contract);
 * - every section failing saves nothing;
 * - the wall time with a fake model delay (before/after evidence).
 */

const h = vi.hoisted(() => ({
  generateText: vi.fn(),
  conceptNoteCreate: vi.fn(),
  opportunityFindFirst: vi.fn(),
  findAccessibleTemplate: vi.fn(),
}));

vi.mock('@/lib/llm', () => ({
  generateText: h.generateText,
  // NG-698: the drafts go through generateCompletion (settleByCaller); no reservation is opened here.
  generateCompletion: async (options: { text?: never }) => ({
    text: await h.generateText(options as never),
    openReservation: undefined,
    inputTokens: 0,
    outputTokens: 0,
    credits: 0,
  }),
  embeddingConfigured: () => false,
}));
vi.mock('@/lib/rag', () => ({ retrieveChunks: vi.fn(async () => []) }));
vi.mock('@/lib/tenant', () => ({
  requireTenantAction: vi.fn(async () => ({ tenantId: 'tenant-1', userId: 'user-1' })),
}));
vi.mock('@/lib/modules/access', () => ({ assertModuleAccess: vi.fn(async () => undefined), assertModuleWrite: vi.fn(async () => undefined) }));
vi.mock('@/lib/ai/prompts/locale', () => ({ promptLocale: vi.fn(async () => 'en') }));
vi.mock('@/lib/db', () => ({
  assertTenantScope: vi.fn(),
  prisma: { topic: { findUnique: vi.fn(async () => null) } },
  withTenant: async (_tenantId: string, cb: (tx: unknown) => unknown) =>
    cb({
      opportunity: { findFirst: h.opportunityFindFirst },
      conceptNote: { create: h.conceptNoteCreate },
    }),
}));
vi.mock('@/modules/m2/server/templates', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/modules/m2/server/templates')>();
  return { ...actual, findAccessibleTemplate: h.findAccessibleTemplate };
});
vi.mock('next/cache', () => ({ revalidatePath: vi.fn() }));

import { generateConceptNoteDraft } from '@/modules/m2/server/actions';

const KEYS = ['s1', 's2', 's3', 's4', 's5', 's6', 's7'];
const SECTIONS = KEYS.map((key) => ({ key, labelKey: key, promptKey: key, maxWords: 300 }));

const tick = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/** Model stub: each call waits `delay(section)` ms; records the in-flight peak. */
function installModel(delayFor: (key: string) => number, fail: Set<string> = new Set()) {
  let inFlight = 0;
  let peak = 0;
  h.generateText.mockImplementation(async (opts: { section: string }) => {
    inFlight += 1;
    peak = Math.max(peak, inFlight);
    try {
      await tick(delayFor(opts.section));
      if (fail.has(opts.section)) throw new Error('Insufficient AI credits for this call');
      return `text ${opts.section}`;
    } finally {
      inFlight -= 1;
    }
  });
  return { peak: () => peak };
}

beforeEach(() => {
  vi.clearAllMocks();
  h.opportunityFindFirst.mockResolvedValue({ id: 'opp-1', title: 'Opportunity', topicId: null });
  h.findAccessibleTemplate.mockResolvedValue({ id: 'tpl-1', schema: SECTIONS });
  h.conceptNoteCreate.mockResolvedValue({ id: 'note-1' });
});

describe('generateConceptNoteDraft parallel drafting (NG-474)', () => {
  test('runs sections in parallel with at most 3 in flight, and reaches 3', async () => {
    const model = installModel(() => 20);

    const result = await generateConceptNoteDraft('opp-1', 'tpl-1', {});

    expect(result).toMatchObject({ ok: true, missingSections: [] });
    expect(h.generateText).toHaveBeenCalledTimes(7);
    expect(model.peak()).toBe(3);
  });

  test('the saved content keeps template order, even when calls finish out of order', async () => {
    // Earlier sections are slower, so they finish last.
    installModel((key) => (7 - Number(key.slice(1))) * 8);

    await generateConceptNoteDraft('opp-1', 'tpl-1', {});

    const saved = h.conceptNoteCreate.mock.calls[0]?.[0].data.content as Record<string, string>;
    expect(Object.keys(saved)).toEqual(KEYS);
    expect(saved.s1).toBe('text s1');
    expect(saved.s7).toBe('text s7');
  });

  test('one section failing: the others are saved, the failed one is blank and named', async () => {
    installModel(() => 5, new Set(['s4']));

    const result = await generateConceptNoteDraft('opp-1', 'tpl-1', {});

    expect(result).toMatchObject({
      ok: true,
      missingSections: ['s4'],
      partialReason: 'INSUFFICIENT_CREDITS',
    });
    const saved = h.conceptNoteCreate.mock.calls[0]?.[0].data.content as Record<string, string>;
    expect(saved.s4).toBe('');
    expect(saved.s3).toBe('text s3');
    expect(saved.s5).toBe('text s5');
  });

  test('every section failing: nothing is saved', async () => {
    installModel(() => 5, new Set(KEYS));

    const result = await generateConceptNoteDraft('opp-1', 'tpl-1', {});

    expect(result).toMatchObject({ ok: false, code: 'INSUFFICIENT_CREDITS' });
    expect(h.conceptNoteCreate).not.toHaveBeenCalled();
  });

  test('wall time with a fake 150 ms model delay per call (evidence: parallel vs serial bound)', async () => {
    const DELAY = 150;
    installModel(() => DELAY);

    const started = Date.now();
    await generateConceptNoteDraft('opp-1', 'tpl-1', {});
    const elapsed = Date.now() - started;

    // Serial would be 7 x 150 = 1050 ms. Three waves of 3/3/1 is about 450 ms.
    // The bound is loose so slow CI does not flake, but serial cannot pass it.
    console.info(`[NG-474] 7 sections x ${DELAY} ms fake delay: parallel wall ${elapsed} ms (serial bound ${7 * DELAY} ms)`);
    expect(elapsed).toBeLessThan(7 * DELAY * 0.8);
  });
});
