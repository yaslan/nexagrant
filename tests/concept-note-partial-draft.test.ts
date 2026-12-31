import { beforeEach, describe, expect, test, vi } from 'vitest';

/**
 * NG-466 (NG-456 Ö1, Ö3).
 *
 * Ö1: the draft is generated one section at a time and each call bills credits.
 * A section that fails after earlier ones were drafted used to throw, so the
 * drafted text was lost although it was paid for. The drafted sections are now
 * saved as a draft and the answer names the sections that are missing.
 *
 * Ö3: Save with no note yet used to create a note with every section empty.
 * An empty draft is refused, both from the model (EMPTY_DRAFT) and from Save (EMPTY).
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

import { generateConceptNoteDraft, saveConceptNote } from '@/modules/m2/server/actions';
import { hasDraftText, missingSectionKeys } from '@/modules/m2/server/draft-text';

const SECTIONS = [
  { key: 'objectives', labelKey: 'Objectives', promptKey: 'objectives', maxWords: 300 },
  { key: 'impact', labelKey: 'Impact', promptKey: 'impact', maxWords: 300 },
  { key: 'budget', labelKey: 'Budget', promptKey: 'budget', maxWords: 300 },
];

beforeEach(() => {
  vi.clearAllMocks();
  h.opportunityFindFirst.mockResolvedValue({ id: 'opp-1', title: 'Opportunity', topicId: null });
  h.findAccessibleTemplate.mockResolvedValue({ id: 'tpl-1', schema: SECTIONS });
  h.conceptNoteCreate.mockResolvedValue({ id: 'note-1' });
});

describe('hasDraftText (NG-466 Ö3)', () => {
  test('is false when every section is empty or only whitespace', () => {
    expect(hasDraftText({})).toBe(false);
    expect(hasDraftText({ a: '', b: '   \n' })).toBe(false);
  });

  test('is true when any section has text', () => {
    expect(hasDraftText({ a: '', b: 'x' })).toBe(true);
  });
});

describe('missingSectionKeys (NG-466 Ö1)', () => {
  test('lists the template sections with no text, in template order', () => {
    expect(missingSectionKeys(SECTIONS, { objectives: 'written' })).toEqual(['impact', 'budget']);
    expect(missingSectionKeys(SECTIONS, { objectives: 'a', impact: ' ', budget: 'b' })).toEqual(['impact']);
  });
});

describe('generateConceptNoteDraft partial failure (NG-466 Ö1)', () => {
  // NG-474: sections run in parallel, and a failed section no longer stops the others.
  // Each section is its own paid call, so each is attempted; the failed one is blank
  // and named in missingSections, and the rest are saved.
  test('a section failing does not drop the others: their text is saved, the failed one is blank and named', async () => {
    h.generateText
      .mockResolvedValueOnce('Objectives text')
      .mockRejectedValueOnce(new Error('Insufficient AI credits for this call'))
      .mockResolvedValueOnce('Budget text');

    const result = await generateConceptNoteDraft('opp-1', 'tpl-1', {});

    expect(result).toMatchObject({
      ok: true,
      noteId: 'note-1',
      missingSections: ['impact'],
      partialReason: 'INSUFFICIENT_CREDITS',
    });
    expect(h.conceptNoteCreate).toHaveBeenCalledTimes(1);
    const data = h.conceptNoteCreate.mock.calls[0]?.[0].data;
    expect(data.status).toBe('draft');
    expect(data.content.objectives).toBe('Objectives text');
    expect(data.content.impact).toBe('');
    expect(data.content.budget).toBe('Budget text');
  });

  test('every section is attempted once, even after one fails', async () => {
    h.generateText
      .mockResolvedValueOnce('Objectives text')
      .mockRejectedValueOnce(new Error('Insufficient AI credits for this call'))
      .mockResolvedValueOnce('Budget text');

    await generateConceptNoteDraft('opp-1', 'tpl-1', {});

    expect(h.generateText).toHaveBeenCalledTimes(3);
  });

  test('when every section fails there is nothing to keep: the failure is returned and nothing is saved', async () => {
    h.generateText.mockRejectedValue(new Error('Insufficient AI credits for this call'));

    const result = await generateConceptNoteDraft('opp-1', 'tpl-1', {});

    expect(result).toMatchObject({ ok: false, code: 'INSUFFICIENT_CREDITS' });
    expect(h.conceptNoteCreate).not.toHaveBeenCalled();
  });

  test('a full success saves every section and reports no missing sections', async () => {
    h.generateText.mockResolvedValue('text');

    const result = await generateConceptNoteDraft('opp-1', 'tpl-1', {});

    expect(result).toMatchObject({ ok: true, noteId: 'note-1', missingSections: [] });
    expect(result.ok && result.partialReason).toBeUndefined();
    expect(h.generateText).toHaveBeenCalledTimes(3);
  });
});

describe('empty draft is refused (NG-466 Ö3)', () => {
  test('the model returns only blank text: EMPTY_DRAFT and nothing is saved', async () => {
    h.generateText.mockResolvedValue('   ');

    const result = await generateConceptNoteDraft('opp-1', 'tpl-1', {});

    expect(result).toMatchObject({ ok: false, code: 'EMPTY_DRAFT' });
    expect(h.conceptNoteCreate).not.toHaveBeenCalled();
  });

  test('Save with no note and every section empty: EMPTY and nothing is created', async () => {
    const result = await saveConceptNote({
      opportunityId: 'opp-1',
      templateId: 'tpl-1',
      content: { objectives: '  ', impact: '' },
    });

    expect(result).toEqual({ ok: false, code: 'EMPTY' });
    expect(h.conceptNoteCreate).not.toHaveBeenCalled();
  });

  test('Save with no note and some text still creates the note', async () => {
    const result = await saveConceptNote({
      opportunityId: 'opp-1',
      templateId: 'tpl-1',
      content: { objectives: 'written by hand' },
    });

    expect(result).toEqual({ ok: true, noteId: 'note-1' });
    expect(h.conceptNoteCreate).toHaveBeenCalledTimes(1);
  });
});
