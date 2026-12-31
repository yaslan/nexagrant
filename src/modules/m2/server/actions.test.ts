import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import type { ConceptNote, ConceptTemplate, Opportunity, Topic } from '@prisma/client';
import { partialRow } from '../../../../tests/helpers/partial-row';

/**
 * Regression tests for TASK-MTRKV25PNBHPX: `Opportunity.topic` and
 * `ConceptNote.opportunity` are not relations in prisma/schema.prisma (only
 * the plain `topicId` / `opportunityId` scalar columns exist), so
 * `include: { topic: true }` / `include: { opportunity: true }` throw
 * PrismaClientValidationError at runtime. When these were written `pnpm
 * typecheck` passed anyway, because src/types/prisma-override.d.ts widened the
 * delegates to `any`; that override is gone (TASK-MTSJHTJZSCILI) and the
 * generated types now reject a phantom include on their own. The tests stay:
 * they assert the queries never request those includes, and that the separate
 * lookups they were replaced with are wired correctly.
 */

const mockPrisma = vi.hoisted(() => ({
  opportunity: { findFirst: vi.fn() },
  topic: { findUnique: vi.fn() },
  // `findFirst`, not `findUnique`: the template lookup carries a tenant arm as
  // of TASK-MTVTU103F11XJ, and a unique selector cannot (see
  // src/modules/m2/server/templates.ts).
  conceptTemplate: { findFirst: vi.fn() },
  conceptNote: { findFirst: vi.fn(), create: vi.fn(), updateMany: vi.fn() },
  aiUsageLog: { findMany: vi.fn() },
}));

vi.mock('@/lib/db', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/db')>();
  return {
    // `assertTenantScope` is the real one: `findAccessibleTemplate` calls it, and
    // a stub would hide the refusal it exists to produce.
    assertTenantScope: actual.assertTenantScope,
    MissingTenantScopeError: actual.MissingTenantScopeError,
    prisma: mockPrisma,
    withTenant: (_tenantId: string, callback: (tx: typeof mockPrisma) => unknown) =>
      callback(mockPrisma),
  };
});

vi.mock('@/lib/tenant', () => ({
  requireTenantAction: vi.fn().mockResolvedValue({ tenantId: 'tenant_1', userId: 'user_1' }),
}));

vi.mock('@/lib/llm', async () => {
  const { vi: viFn } = await import('vitest');
  const generateText = viFn.fn().mockResolvedValue('generated section text');
  return {
    generateText,
    // NG-698: drafts go through generateCompletion (settleByCaller); no reservation is opened here.
    generateCompletion: viFn.fn(async (options: unknown) => ({
      text: await generateText(options),
      openReservation: undefined,
      inputTokens: 0,
      outputTokens: 0,
      credits: 0,
    })),
    embeddingConfigured: viFn.fn().mockReturnValue(true),
  };
});

vi.mock('@/lib/modules/access', async () => {
  const m = await import('../../../../tests/helpers/tenant-scope-mock');
  return m.moduleAccessStub();
});

vi.mock('@/lib/rag', () => ({
  retrieveChunks: vi.fn().mockResolvedValue([]),
}));

// NG-479: pass-through wrappers with a switch, so a test can make the error classifier or
// the figure scan throw without depending on the order concurrent sections finish in.
const seams = vi.hoisted(() => ({ classifyThrowsOnce: false, figureScanFailsOn: undefined as string | undefined }));
vi.mock('./draft-error', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./draft-error')>();
  return {
    ...actual,
    classifyDraftError: (error: unknown, stage: import('./draft-error').DraftStage) => {
      if (seams.classifyThrowsOnce) {
        seams.classifyThrowsOnce = false;
        throw new Error('classifier broke');
      }
      return actual.classifyDraftError(error, stage);
    },
  };
});
vi.mock('./ungrounded-figures', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./ungrounded-figures')>();
  return {
    ...actual,
    needsFigureReview: (text: string, grounded: boolean) => {
      if (seams.figureScanFailsOn !== undefined && text === seams.figureScanFailsOn) throw new Error('figure scan broke');
      return actual.needsFigureReview(text, grounded);
    },
  };
});

import { generateConceptNoteDraft, saveConceptNote, exportToDocx } from './actions';
import { prisma } from '@/lib/db';
import { retrieveChunks } from '@/lib/rag';
import { embeddingConfigured, generateText } from '@/lib/llm';

describe('m2 actions — phantom relation regression', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  describe('generateConceptNoteDraft', () => {
    it('fetches the opportunity without `include: { topic: true }` and looks up the topic separately', async () => {
      vi.mocked(prisma.opportunity.findFirst).mockResolvedValue(
        partialRow<Opportunity>({
          id: 'opp_1',
          title: 'Smart Grids for Rural Regions',
          topicId: 'topic_1',
        })
      );
      vi.mocked(prisma.topic.findUnique).mockResolvedValue(
        partialRow<Topic>({
          title: 'HORIZON-CL5-2026',
          identifier: 'HORIZON-CL5-2026-09-D4-01',
        })
      );
      vi.mocked(prisma.conceptTemplate.findFirst).mockResolvedValue(
        partialRow<ConceptTemplate>({
          id: 'tpl_1',
          schema: [
            { key: 'summary', labelKey: 'Summary', maxWords: 100, promptKey: 'Write a summary' },
          ],
        })
      );
      vi.mocked(prisma.conceptNote.create).mockResolvedValue(
        partialRow<ConceptNote>({ id: 'note_1' })
      );

      const result = await generateConceptNoteDraft('opp_1', 'tpl_1', {});

      // NG-456: the drafted sections come back with the id, so the editor can fill them.
      // retrieveChunks is mocked to [], so the draft has no background documents.
      expect(result).toEqual({
        ok: true,
        noteId: 'note_1',
        content: { summary: 'generated section text' },
        grounded: false,
        groundedSections: { summary: false },
        needsReview: { summary: false },
        missingSections: [],
      });

      const findFirstArgs = vi.mocked(prisma.opportunity.findFirst).mock.calls[0]?.[0];
      expect(findFirstArgs).not.toHaveProperty('include');
      expect(findFirstArgs?.where).toEqual({ id: 'opp_1', tenantId: 'tenant_1' });

      expect(prisma.topic.findUnique).toHaveBeenCalledWith({
        where: { id: 'topic_1' },
        select: { title: true, identifier: true },
      });

      // the topic's title reached the RAG search and the generated prompt
      const ragCall = vi.mocked(retrieveChunks).mock.calls[0];
      expect(ragCall, 'retrieveChunks was never called').toBeDefined();
      expect(ragCall?.[0]).toContain('HORIZON-CL5-2026');
    });

    it('skips the topic lookup and still drafts when the opportunity has no topicId', async () => {
      vi.mocked(prisma.opportunity.findFirst).mockResolvedValue(
        partialRow<Opportunity>({
          id: 'opp_2',
          title: 'Untitled idea',
          topicId: null,
        })
      );
      vi.mocked(prisma.conceptTemplate.findFirst).mockResolvedValue(
        partialRow<ConceptTemplate>({
          id: 'tpl_1',
          schema: [
            { key: 'summary', labelKey: 'Summary', maxWords: 100, promptKey: 'Write a summary' },
          ],
        })
      );
      vi.mocked(prisma.conceptNote.create).mockResolvedValue(
        partialRow<ConceptNote>({ id: 'note_2' })
      );

      const result = await generateConceptNoteDraft('opp_2', 'tpl_1', {});

      expect(result).toMatchObject({ ok: true, noteId: 'note_2' });
      expect(prisma.topic.findUnique).not.toHaveBeenCalled();
    });

    it('answers NOT_FOUND when the opportunity does not exist, without ever calling Prisma with a phantom include', async () => {
      vi.mocked(prisma.opportunity.findFirst).mockResolvedValue(null);

      await expect(generateConceptNoteDraft('missing', 'tpl_1', {})).resolves.toEqual({ ok: false, code: 'NOT_FOUND' });
      expect(generateText).not.toHaveBeenCalled();
    });
  });

  // NG-40 (PR #304 review, P2-3): the column is tenant-owned Json, so a word limit
  // can be anything. Every section is checked before the first paid call.
  describe('generateConceptNoteDraft — a section without a usable word limit', () => {
    const useSchema = (schema: unknown[]) => {
      vi.mocked(prisma.opportunity.findFirst).mockResolvedValue(
        partialRow<Opportunity>({ id: 'opp_1', title: 'T', topicId: null })
      );
      vi.mocked(prisma.conceptTemplate.findFirst).mockResolvedValue(
        partialRow<ConceptTemplate>({ id: 'tpl_1', schema: schema as ConceptTemplate['schema'] })
      );
      vi.mocked(prisma.conceptNote.create).mockResolvedValue(partialRow<ConceptNote>({ id: 'note_1' }));
    };

    it.each([
      ['missing', undefined],
      ['null', null],
      ['empty text', ''],
      ['zero', 0],
      ['negative', -5],
      ['too large', 1e21],
      ['text', 'many'],
      ['hex', '0x10'],
      ['boolean', true],
      ['array', [7]],
    ])('refuses %s before any model call or credit', async (_label, maxWords) => {
      useSchema([{ key: 'summary', labelKey: 'Summary', promptKey: 'p', maxWords }]);

      const result = await generateConceptNoteDraft('opp_1', 'tpl_1', {});

      // NG-456: answered, not thrown — the section key still reaches the editor.
      expect(result).toEqual({ ok: false, code: 'INVALID_SECTION', section: 'summary' });
      expect(generateText).not.toHaveBeenCalled();
      expect(retrieveChunks).not.toHaveBeenCalled();
      expect(prisma.conceptNote.create).not.toHaveBeenCalled();
    });

    it('a bad section after a good one still costs nothing', async () => {
      useSchema([
        { key: 'first', labelKey: 'F', promptKey: 'p', maxWords: 100 },
        { key: 'second', labelKey: 'S', promptKey: 'p' },
      ]);

      await expect(generateConceptNoteDraft('opp_1', 'tpl_1', {})).resolves.toEqual({
        ok: false,
        code: 'INVALID_SECTION',
        section: 'second',
      });
      expect(generateText).not.toHaveBeenCalled();
      expect(retrieveChunks).not.toHaveBeenCalled();
    });

    it('a word limit stored as digits keeps working', async () => {
      useSchema([{ key: 'summary', labelKey: 'S', promptKey: 'p', maxWords: '250' }]);

      await expect(generateConceptNoteDraft('opp_1', 'tpl_1', {})).resolves.toMatchObject({ ok: true, noteId: 'note_1' });
      expect(vi.mocked(generateText).mock.calls[0]?.[0].system).toContain('250');
    });
  });

  // NG-456: a failed draft is an answer the editor can put into words, never a thrown
  // error (which a production build shows as "Minified React error #441").
  describe('generateConceptNoteDraft — typed failure instead of a throw', () => {
    const TEMPLATE_SCHEMA = [
      { key: 'summary', labelKey: 'Executive Summary', maxWords: 100, promptKey: 'p' },
      { key: 'objectives', labelKey: 'Objectives', maxWords: 100, promptKey: 'p' },
      { key: 'impact', labelKey: 'Expected Impact', maxWords: 100, promptKey: 'p' },
    ];

    beforeEach(() => {
      vi.mocked(prisma.opportunity.findFirst).mockResolvedValue(
        partialRow<Opportunity>({ id: 'opp_1', title: 'T', topicId: null })
      );
      vi.mocked(prisma.conceptTemplate.findFirst).mockResolvedValue(
        partialRow<ConceptTemplate>({
          id: 'tpl_1',
          schema: TEMPLATE_SCHEMA,
        })
      );
      vi.mocked(prisma.conceptNote.create).mockResolvedValue(partialRow<ConceptNote>({ id: 'note_1' }));
    });

    it('fills all three sections on success', async () => {
      vi.mocked(generateText)
        .mockResolvedValueOnce('S text')
        .mockResolvedValueOnce('O text')
        .mockResolvedValueOnce('I text');

      await expect(generateConceptNoteDraft('opp_1', 'tpl_1', {})).resolves.toEqual({
        ok: true,
        noteId: 'note_1',
        content: { summary: 'S text', objectives: 'O text', impact: 'I text' },
        grounded: false,
        groundedSections: { summary: false, objectives: false, impact: false },
        needsReview: { summary: false, objectives: false, impact: false },
        missingSections: [],
      });
    });

    it('flags only the ungrounded section that came back with a figure (B1, Bulgu 2)', async () => {
      vi.mocked(prisma.opportunity.findFirst).mockResolvedValue(
        partialRow<Opportunity>({ id: 'opp_1', title: 'T', topicId: null })
      );
      vi.mocked(prisma.conceptTemplate.findFirst).mockResolvedValue(
        partialRow<ConceptTemplate>({
          id: 'tpl_1',
          schema: [
            { key: 'summary', labelKey: 'Summary', maxWords: 100, promptKey: 'p' },
            { key: 'objectives', labelKey: 'Objectives', maxWords: 100, promptKey: 'p' },
            { key: 'impact', labelKey: 'Impact', maxWords: 100, promptKey: 'p' },
          ],
        })
      );
      vi.mocked(prisma.conceptNote.create).mockResolvedValue(partialRow<ConceptNote>({ id: 'note_p' }));
      // Only the summary had a document; objectives and impact had none.
      vi.mocked(retrieveChunks)
        .mockResolvedValueOnce([{ text: 'Pilot on 40 farms.' }] as never)
        .mockResolvedValueOnce([] as never)
        .mockResolvedValueOnce([] as never);
      vi.mocked(generateText)
        .mockResolvedValueOnce('Pilot on 40 farms in two regions.')
        .mockResolvedValueOnce('Three partners will deliver 35% of the work.')
        .mockResolvedValueOnce('The impact is described in general terms.');

      const result = await generateConceptNoteDraft('opp_1', 'tpl_1', {});

      expect(result).toMatchObject({
        ok: true,
        grounded: true,
        groundedSections: { summary: true, objectives: false, impact: false },
        needsReview: { summary: false, objectives: true, impact: false },
      });
    });

    it('marks the draft grounded when background search finds a document (B1)', async () => {
      vi.mocked(prisma.opportunity.findFirst).mockResolvedValue(
        partialRow<Opportunity>({ id: 'opp_1', title: 'T', topicId: null })
      );
      vi.mocked(prisma.conceptTemplate.findFirst).mockResolvedValue(
        partialRow<ConceptTemplate>({
          id: 'tpl_1',
          schema: [{ key: 'summary', labelKey: 'Summary', maxWords: 100, promptKey: 'Write a summary' }],
        })
      );
      vi.mocked(prisma.conceptNote.create).mockResolvedValue(partialRow<ConceptNote>({ id: 'note_g' }));
      vi.mocked(retrieveChunks).mockResolvedValueOnce([{ text: 'Pilot on 40 farms.' }] as never);

      const result = await generateConceptNoteDraft('opp_1', 'tpl_1', {});

      expect(result).toMatchObject({
        ok: true,
        noteId: 'note_g',
        grounded: true,
        groundedSections: { summary: true },
        needsReview: { summary: false },
      });
    });

    it.each([
      // a key that vanished mid-run still answers a code rather than a throw
      ['an embedding key rejected as unset', 'retrieval', new Error('OPENAI_API_KEY not set'), 'AI_NOT_CONFIGURED'],
      ['an embedding outage', 'retrieval', new Error('OpenAI embeddings error 503: down'), 'RETRIEVAL_FAILED'],
      ['an unset generation key', 'generation', new Error('ANTHROPIC_API_KEY not set'), 'AI_NOT_CONFIGURED'],
      [
        'a refused credit reservation',
        'generation',
        new Error('Insufficient AI credits. Please purchase more credits or upgrade your plan.'),
        'INSUFFICIENT_CREDITS',
      ],
      ['anything else', 'generation', new Error('socket hang up'), 'UNKNOWN'],
    ] as const)('%s answers its code and saves no note', async (_label, stage, error, code) => {
      // NG-474: sections run in parallel and a failed one no longer stops the others, so
      // "no note" needs every section of the template to fail the same way.
      for (let i = 0; i < TEMPLATE_SCHEMA.length; i++) {
        if (stage === 'retrieval') vi.mocked(retrieveChunks).mockRejectedValueOnce(error);
        else vi.mocked(generateText).mockRejectedValueOnce(error);
      }
      const log = vi.spyOn(console, 'error').mockImplementation(() => undefined);

      const result = await generateConceptNoteDraft('opp_1', 'tpl_1', {});

      expect(result).toEqual({ ok: false, code });
      expect(JSON.stringify(result)).not.toContain(error.message);
      expect(prisma.conceptNote.create).not.toHaveBeenCalled();
      // the raw reason stays in the server log
      expect(log).toHaveBeenCalled();
      log.mockRestore();
    });

    // NG-456: production has a generation key but no embedding key (NG-453). The
    // background search is supplementary, so a missing embedding key drafts
    // without it instead of refusing the whole draft.
    it('drafts all three sections without background search when no embedding key is set', async () => {
      vi.mocked(embeddingConfigured).mockReturnValueOnce(false);
      vi.mocked(generateText)
        .mockResolvedValueOnce('S text')
        .mockResolvedValueOnce('O text')
        .mockResolvedValueOnce('I text');
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);

      const result = await generateConceptNoteDraft('opp_1', 'tpl_1', {});

      expect(result).toEqual({
        ok: true,
        noteId: 'note_1',
        content: { summary: 'S text', objectives: 'O text', impact: 'I text' },
        grounded: false,
        groundedSections: { summary: false, objectives: false, impact: false },
        needsReview: { summary: false, objectives: false, impact: false },
        missingSections: [],
      });
      expect(retrieveChunks).not.toHaveBeenCalled();
      expect(generateText).toHaveBeenCalledTimes(3);
      expect(warn).toHaveBeenCalledTimes(1);
      warn.mockRestore();
    });

    it('a template this tenant cannot use answers NOT_FOUND before any model call', async () => {
      vi.mocked(prisma.conceptTemplate.findFirst).mockResolvedValue(null);

      await expect(generateConceptNoteDraft('opp_1', 'tpl_x', {})).resolves.toEqual({ ok: false, code: 'NOT_FOUND' });
      expect(retrieveChunks).not.toHaveBeenCalled();
      expect(generateText).not.toHaveBeenCalled();
    });
  });

  // NG-479: the partial-draft contract (NG-466 Ö1, NG-474 Ö1/Ö2) and the draft input check.
  describe('generateConceptNoteDraft — partial draft and input check (NG-479)', () => {
    // Distinct promptKeys, so each section's RAG query is told apart by its end.
    const SCHEMA = [
      { key: 'summary', labelKey: 'Summary', maxWords: 100, promptKey: 'sum' },
      { key: 'objectives', labelKey: 'Objectives', maxWords: 100, promptKey: 'obj' },
      { key: 'impact', labelKey: 'Impact', maxWords: 100, promptKey: 'imp' },
    ];

    beforeEach(() => {
      vi.mocked(prisma.opportunity.findFirst).mockResolvedValue(
        partialRow<Opportunity>({ id: 'opp_1', title: 'T', topicId: null })
      );
      vi.mocked(prisma.conceptTemplate.findFirst).mockResolvedValue(
        partialRow<ConceptTemplate>({ id: 'tpl_1', schema: SCHEMA })
      );
      vi.mocked(prisma.conceptNote.create).mockResolvedValue(partialRow<ConceptNote>({ id: 'note_1' }));
      vi.spyOn(console, 'error').mockImplementation(() => undefined);
    });

    afterEach(() => {
      seams.classifyThrowsOnce = false;
      seams.figureScanFailsOn = undefined;
      vi.mocked(retrieveChunks).mockReset().mockResolvedValue([]);
      vi.mocked(generateText).mockReset().mockResolvedValue('generated section text');
      vi.mocked(console.error).mockRestore();
    });

    it('a section whose background search fails is blank and named, with partialReason RETRIEVAL_FAILED; the others keep their text and grounding', async () => {
      vi.mocked(retrieveChunks).mockImplementation(async (query: string) => {
        if (query.endsWith(' obj')) throw new Error('OpenAI embeddings error 503: down');
        return [{ text: 'Pilot on 40 farms.' }] as never;
      });
      vi.mocked(generateText).mockResolvedValueOnce('S text').mockResolvedValueOnce('I text');

      const result = await generateConceptNoteDraft('opp_1', 'tpl_1', {});

      expect(result).toEqual({
        ok: true,
        noteId: 'note_1',
        content: { summary: 'S text', objectives: '', impact: 'I text' },
        grounded: true,
        // the failed section has no key here at all: it was never drafted
        groundedSections: { summary: true, impact: true },
        needsReview: { summary: false, impact: false },
        missingSections: ['objectives'],
        partialReason: 'RETRIEVAL_FAILED',
      });
      // the failed section never reached the model, so it cost nothing
      expect(generateText).toHaveBeenCalledTimes(2);
    });

    it('a section the model answered blank is named in missingSections with no partialReason, and the note is still saved', async () => {
      vi.mocked(generateText)
        .mockResolvedValueOnce('S text')
        .mockResolvedValueOnce('   ')
        .mockResolvedValueOnce('I text');

      const result = await generateConceptNoteDraft('opp_1', 'tpl_1', {});

      expect(result).toEqual({
        ok: true,
        noteId: 'note_1',
        content: { summary: 'S text', objectives: '', impact: 'I text' },
        grounded: false,
        groundedSections: { summary: false, objectives: false, impact: false },
        needsReview: { summary: false, objectives: false, impact: false },
        missingSections: ['objectives'],
      });
      expect(result.ok && result.partialReason).toBeUndefined();
      expect(prisma.conceptNote.create).toHaveBeenCalledTimes(1);
    });

    it('a model failure on one section keeps the others, and the failed section has no groundedSections key', async () => {
      vi.mocked(generateText)
        .mockResolvedValueOnce('S text')
        .mockRejectedValueOnce(new Error('socket hang up'))
        .mockResolvedValueOnce('I text');

      const result = await generateConceptNoteDraft('opp_1', 'tpl_1', {});

      expect(result).toMatchObject({ ok: true, missingSections: ['objectives'], partialReason: 'UNKNOWN' });
      expect(result.ok && result.groundedSections).toEqual({ summary: false, impact: false });
    });

    it('rejected branch (NG-474 Ö1): a section whose own guard throws is kept blank and named, the others are saved', async () => {
      // Only the objectives section fails; the first classifier call is its guard, which throws,
      // so the section promise rejects and `mapWithConcurrency` hands the reason to the loop.
      seams.classifyThrowsOnce = true;
      vi.mocked(generateText)
        .mockResolvedValueOnce('S text')
        .mockRejectedValueOnce(new Error('boom'))
        .mockResolvedValueOnce('I text');

      const result = await generateConceptNoteDraft('opp_1', 'tpl_1', {});

      expect(result).toEqual({
        ok: true,
        noteId: 'note_1',
        content: { summary: 'S text', objectives: '', impact: 'I text' },
        grounded: false,
        groundedSections: { summary: false, impact: false },
        needsReview: { summary: false, impact: false },
        missingSections: ['objectives'],
        partialReason: 'UNKNOWN',
      });
    });

    it('a throw from the figure scan stays inside its section: the other sections and their text are kept (NG-474 Ö2)', async () => {
      seams.figureScanFailsOn = 'O text';
      vi.mocked(generateText)
        .mockResolvedValueOnce('S text')
        .mockResolvedValueOnce('O text')
        .mockResolvedValueOnce('I text');

      const result = await generateConceptNoteDraft('opp_1', 'tpl_1', {});

      expect(result).toEqual({
        ok: true,
        noteId: 'note_1',
        content: { summary: 'S text', objectives: '', impact: 'I text' },
        grounded: false,
        groundedSections: { summary: false, impact: false },
        needsReview: { summary: false, impact: false },
        missingSections: ['objectives'],
        partialReason: 'UNKNOWN',
      });
      expect(prisma.conceptNote.create).toHaveBeenCalledTimes(1);
    });

    it.each([
      ['an empty opportunity id', { opportunityId: '', templateId: 'tpl_1', inputs: {} }],
      ['an empty template id', { opportunityId: 'opp_1', templateId: '', inputs: {} }],
      ['an oversized id', { opportunityId: 'x'.repeat(65), templateId: 'tpl_1', inputs: {} }],
      ['an input value over the size limit', { opportunityId: 'opp_1', templateId: 'tpl_1', inputs: { note: 'x'.repeat(100_001) } }],
      [
        'more input keys than any template takes',
        { opportunityId: 'opp_1', templateId: 'tpl_1', inputs: Object.fromEntries(Array.from({ length: 51 }, (_, i) => [`k${i}`, 'x'])) },
      ],
    ])('%s is INVALID before any lookup or model call', async (_label, args) => {
      const result = await generateConceptNoteDraft(args.opportunityId, args.templateId, args.inputs);

      expect(result).toEqual({ ok: false, code: 'INVALID' });
      expect(prisma.opportunity.findFirst).not.toHaveBeenCalled();
      expect(generateText).not.toHaveBeenCalled();
      expect(prisma.conceptNote.create).not.toHaveBeenCalled();
    });
  });

  describe('saveConceptNote — Save works with or without a note', () => {
    const template = partialRow<ConceptTemplate>({
      id: 'tpl_1',
      schema: [
        { key: 'summary', labelKey: 'Executive Summary', maxWords: 100 },
        { key: 'impact', labelKey: 'Expected Impact', maxWords: 100 },
      ],
    });

    it('creates the note when there is none yet, keeping only template sections', async () => {
      vi.mocked(prisma.opportunity.findFirst).mockResolvedValue(
        partialRow<Opportunity>({ id: 'opp_1', title: 'T', topicId: null })
      );
      vi.mocked(prisma.conceptTemplate.findFirst).mockResolvedValue(template);
      vi.mocked(prisma.conceptNote.create).mockResolvedValue(partialRow<ConceptNote>({ id: 'note_new' }));

      const result = await saveConceptNote({
        opportunityId: 'opp_1',
        templateId: 'tpl_1',
        content: { summary: 'hand written', ghost: 'dropped' },
      });

      expect(result).toEqual({ ok: true, noteId: 'note_new' });
      expect(prisma.opportunity.findFirst).toHaveBeenCalledWith({
        where: { id: 'opp_1', tenantId: 'tenant_1' },
        select: { id: true },
      });
      expect(vi.mocked(prisma.conceptNote.create).mock.calls[0]?.[0].data).toMatchObject({
        tenantId: 'tenant_1',
        opportunityId: 'opp_1',
        templateId: 'tpl_1',
        content: { summary: 'hand written', impact: '' },
        createdBy: 'user_1',
        status: 'draft',
      });
    });

    it('updates an existing note within the tenant', async () => {
      vi.mocked(prisma.conceptNote.findFirst).mockResolvedValue(partialRow<ConceptNote>({ templateId: 'tpl_1' }));
      vi.mocked(prisma.conceptTemplate.findFirst).mockResolvedValue(template);
      vi.mocked(prisma.conceptNote.updateMany).mockResolvedValue({ count: 1 });

      const result = await saveConceptNote({
        noteId: 'note_1',
        opportunityId: 'opp_1',
        templateId: 'tpl_1',
        content: { summary: 'edited' },
      });

      expect(result).toEqual({ ok: true, noteId: 'note_1' });
      expect(vi.mocked(prisma.conceptNote.updateMany).mock.calls[0]?.[0].where).toEqual({
        id: 'note_1',
        tenantId: 'tenant_1',
      });
      expect(prisma.conceptNote.create).not.toHaveBeenCalled();
    });

    it('a note whose template this tenant can no longer use is NOT_FOUND with reason TEMPLATE, and nothing is written (O2)', async () => {
      vi.mocked(prisma.conceptNote.findFirst).mockResolvedValue(partialRow<ConceptNote>({ templateId: 'tpl_1' }));
      vi.mocked(prisma.conceptTemplate.findFirst).mockResolvedValue(null);

      await expect(
        saveConceptNote({
          noteId: 'note_1',
          opportunityId: 'opp_1',
          templateId: 'tpl_1',
          content: { summary: 'edited' },
        })
      ).resolves.toEqual({ ok: false, code: 'NOT_FOUND', reason: 'TEMPLATE' });
      expect(prisma.conceptNote.updateMany).not.toHaveBeenCalled();
    });

    it('update keeps only the note template sections (ghost keys dropped, missing ones empty)', async () => {
      vi.mocked(prisma.conceptNote.findFirst).mockResolvedValue(partialRow<ConceptNote>({ templateId: 'tpl_1' }));
      vi.mocked(prisma.conceptTemplate.findFirst).mockResolvedValue(template);
      vi.mocked(prisma.conceptNote.updateMany).mockResolvedValue({ count: 1 });

      await saveConceptNote({
        noteId: 'note_1',
        opportunityId: 'opp_1',
        templateId: 'tpl_1',
        content: { summary: 'edited', ghost: 'injected' },
      });

      expect(vi.mocked(prisma.conceptNote.updateMany).mock.calls[0]?.[0].data).toMatchObject({
        content: { summary: 'edited', impact: '' },
      });
    });

    it("another tenant's note id, or an opportunity outside the tenant, is NOT_FOUND", async () => {
      vi.mocked(prisma.conceptNote.updateMany).mockResolvedValue({ count: 0 });
      await expect(
        saveConceptNote({ noteId: 'note_b', opportunityId: 'opp_1', templateId: 'tpl_1', content: {} })
      ).resolves.toEqual({ ok: false, code: 'NOT_FOUND' });

      vi.mocked(prisma.opportunity.findFirst).mockResolvedValue(null);
      vi.mocked(prisma.conceptTemplate.findFirst).mockResolvedValue(template);
      await expect(
        saveConceptNote({ opportunityId: 'opp_b', templateId: 'tpl_1', content: {} })
      ).resolves.toEqual({ ok: false, code: 'NOT_FOUND' });
      expect(prisma.conceptNote.create).not.toHaveBeenCalled();
    });

    it('a malformed payload is INVALID', async () => {
      await expect(
        saveConceptNote({ opportunityId: '', templateId: 'tpl_1', content: { summary: 3 } })
      ).resolves.toEqual({ ok: false, code: 'INVALID' });
      expect(prisma.conceptNote.create).not.toHaveBeenCalled();
    });

    it('a payload with more keys than any template has is INVALID', async () => {
      const content = Object.fromEntries(Array.from({ length: 51 }, (_, i) => [`k${i}`, 'x']));
      await expect(
        saveConceptNote({ noteId: 'note_1', opportunityId: 'opp_1', templateId: 'tpl_1', content })
      ).resolves.toEqual({ ok: false, code: 'INVALID' });
      expect(prisma.conceptNote.updateMany).not.toHaveBeenCalled();
    });
  });

  describe('exportToDocx', () => {
    it('fetches the note without `include: { opportunity: true }` and looks up the opportunity separately', async () => {
      vi.mocked(prisma.conceptNote.findFirst).mockResolvedValue(
        partialRow<ConceptNote>({
          id: 'note_1',
          templateId: 'tpl_1',
          opportunityId: 'opp_1',
          content: { summary: 'Draft text' },
        })
      );
      vi.mocked(prisma.opportunity.findFirst).mockResolvedValue(
        partialRow<Opportunity>({ title: 'Smart Grids for Rural Regions' })
      );
      vi.mocked(prisma.conceptTemplate.findFirst).mockResolvedValue(
        partialRow<ConceptTemplate>({
          id: 'tpl_1',
          schema: [{ key: 'summary', labelKey: 'Summary', maxWords: 100, promptKey: 'x' }],
        })
      );

      const base64 = await exportToDocx('note_1');

      expect(typeof base64).toBe('string');
      expect(base64.length).toBeGreaterThan(0);

      const noteFindCall = vi.mocked(prisma.conceptNote.findFirst).mock.calls[0];
      expect(noteFindCall, 'conceptNote.findFirst was never called').toBeDefined();
      const noteFindArgs = noteFindCall?.[0];
      // Without this the next assertion would pass on `undefined` — nothing has
      // the property "include", least of all a call that never happened.
      expect(noteFindArgs).toBeDefined();
      expect(noteFindArgs).not.toHaveProperty('include');

      expect(prisma.opportunity.findFirst).toHaveBeenCalledWith({
        where: { id: 'opp_1', tenantId: 'tenant_1' },
        select: { title: true },
      });
    });

    it('throws a clear error when the note references an opportunity that no longer resolves', async () => {
      vi.mocked(prisma.conceptNote.findFirst).mockResolvedValue(
        partialRow<ConceptNote>({
          id: 'note_1',
          templateId: 'tpl_1',
          opportunityId: 'gone',
          content: {},
        })
      );
      vi.mocked(prisma.opportunity.findFirst).mockResolvedValue(null);

      await expect(exportToDocx('note_1')).rejects.toThrow('Opportunity not found for concept note');
    });

    it('throws when the note does not exist', async () => {
      vi.mocked(prisma.conceptNote.findFirst).mockResolvedValue(null);

      await expect(exportToDocx('missing')).rejects.toThrow('Note not found');
    });
  });
});
