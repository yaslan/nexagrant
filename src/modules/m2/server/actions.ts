'use server';

import { prisma, withTenant } from '@/lib/db';
import { requireTenantAction } from '@/lib/tenant';
import { isPresentId } from '@/lib/required-id';
import {
  embeddingConfigured,
  generateCompletion,
  lockTenantCredits,
  refundUndeliveredCall,
  refundUndeliveredCallOutcome,
  settleAiReservation,
} from '@/lib/llm';
import { AiOutputSaveUnconfirmedError } from '@/lib/ai-refund-note';
import { errorMessage } from '@/lib/errors';
import { separatedPrompt } from '@/lib/ai/prompts';
import { promptLocale } from '@/lib/ai/prompts/locale';
import { assertModuleWrite } from '@/lib/modules/access';
import { retrieveChunks } from '@/lib/rag';
import { Document as DocxDocument, Packer, Paragraph, TextRun } from 'docx';
import { PRODUCT_NAME } from '@/lib/brand';
import { z } from 'zod';
import { findAccessibleTemplate, firstInvalidSectionKey, sectionsWithWordLimit, templateSections } from './templates';
import { classifyDraftError, type DraftStage } from './draft-error';
import { hasDraftText, missingSectionKeys } from './draft-text';
import { needsFigureReview } from './ungrounded-figures';
import { CONCEPT_SECTION_CONCURRENCY, mapWithConcurrency } from './bounded-concurrency';
import type { ConceptDraftFailure, ConceptDraftResult, ConceptNoteContent, ConceptSaveResult } from '../types';

/**
 * M2 concept notes.
 *
 * `tenantId`/`userId` were arguments, and the opportunity and note lookups
 * keyed on `id` alone — so a guessed id could draft against, read, or overwrite
 * another tenant's concept note, and bill the AI call to whichever tenant the
 * caller named. Both now come from the session.
 *
 * `ConceptTemplate` was read off the shared `prisma` client as "platform
 * catalogue data". Only half of it is: `tenantId` is nullable, NULL means
 * "platform template" and a non-NULL row belongs to one tenant. A lookup by the
 * client-supplied `templateId` alone therefore read another tenant's template
 * (TASK-MTVTU103F11XJ). Both lookups now go through `findAccessibleTemplate`.
 */

/**
 * The Opportunity this module drafts against.
 *
 * `Opportunity.topicId` has no `topic` relation in the Prisma schema (it is a
 * plain, unenforced foreign key), so the topic is fetched separately — see
 * `generateConceptNoteDraft` below. Do not add `include: { topic: true }`
 * here; Prisma will throw `PrismaClientValidationError` since the relation
 * does not exist.
 */
interface OpportunityWithTopic {
  id: string;
  title: string;
  topicId: string | null;
}

/** The AiUsageLog columns the transparency report reads. */
interface AiUsageLogRow {
  module: string;
  purpose: string;
  model: string;
  promptHash: string;
  inputTokens: number;
  outputTokens: number;
  credits: number;
  section: string | null;
  createdAt: Date;
}

/**
 * Drafts every template section with the model and saves the note.
 *
 * NG-456: answers `{ ok: false, code }` instead of throwing. A thrown action
 * error reaches a production browser as "Minified React error #441" with its
 * message withheld, and the editor printed exactly that (6 December live
 * test). The module gate and the role check still throw: their refusals carry
 * a digest the browser can read (use-action-error-text.ts), and every gated
 * action shares that contract (tests/modules/ai-module-gate.test.ts,
 * tests/server-action-rbac.test.ts). On success the drafted sections come back
 * with the id, so the editor shows them without a reload.
 */
/**
 * NG-479: the draft action's input, checked before any call. `inputs` is the free-form
 * answers object the template prompt reads; bounded like the save payload, because
 * every value is written into a model prompt and a stored note.
 */
const generateConceptNoteDraftInput = z.object({
  opportunityId: z.string().min(1).max(64),
  templateId: z.string().min(1).max(64),
  inputs: z
    .record(z.string().max(64), z.string().max(100_000))
    .refine((value) => Object.keys(value).length <= 50),
});

export async function generateConceptNoteDraft(
  opportunityId: string,
  templateId: string,
  inputs: Record<string, string>
): Promise<ConceptDraftResult> {
  // Module gate: refuse before any side effect — an LLM call writes AiUsageLog
  // and debits CreditLedger, so a closed module checked later still costs credits.
  // NG-675: the draft is saved as a ConceptNote row, so a read-only plan is refused too.
  // NG-675 (review 4, bulgu 3): the role is checked first, so a VIEWER sees "no permission",
  // not "module closed", whatever the module state.
  const { tenantId, userId } = await requireTenantAction({ can: 'edit_proposal' });
  await assertModuleWrite('M2');

  // NG-479: a malformed call is refused before the first lookup or model call.
  const parsed = generateConceptNoteDraftInput.safeParse({ opportunityId, templateId, inputs });
  if (!parsed.success) return { ok: false, code: 'INVALID' };

  let stage: DraftStage = 'setup';
  try {
    return await draftConceptNote(opportunityId, templateId, inputs, tenantId, userId, (next) => {
      stage = next;
    });
  } catch (error) {
    // The raw reason (provider body, key name, DB error) stays here; the
    // browser gets the code only.
    console.error(`[M2] concept note draft failed at ${stage}`, error);
    return classifyDraftError(error, stage);
  }
}

async function draftConceptNote(
  opportunityId: string,
  templateId: string,
  inputs: Record<string, string>,
  tenantId: string,
  userId: string,
  enter: (stage: DraftStage) => void
): Promise<ConceptDraftResult> {
  // 1. Get the opportunity — scoped to the session tenant
  const opp = await withTenant<OpportunityWithTopic | null>(tenantId, (tx) =>
    tx.opportunity.findFirst({
      where: { id: opportunityId, tenantId }
    })
  );

  if (!opp) return { ok: false, code: 'NOT_FOUND' };

  // 1b. Topic is shared catalogue data with no Prisma relation to Opportunity
  // (see the OpportunityWithTopic comment) — fetched separately by topicId.
  const topic = opp.topicId
    ? await prisma.topic.findUnique({
        where: { id: opp.topicId },
        select: { title: true, identifier: true }
      })
    : null;

  // 2. Get the template — a platform row, or one this tenant owns. Refused
  // before the first LLM call, which would otherwise bill credits for a draft
  // built from another tenant's template.
  const template = await findAccessibleTemplate(templateId, tenantId);

  if (!template) return { ok: false, code: 'NOT_FOUND' };

  // Every section's word limit is checked before the first RAG or model call.
  // Answered, not thrown (NG-456), and the key is read off the template.
  const sections = templateSections(template.schema);
  const invalidSection = firstInvalidSectionKey(sections);
  if (invalidSection !== null) return { ok: false, code: 'INVALID_SECTION', section: invalidSection };
  const schema = sectionsWithWordLimit(sections);

  // 3. For each section, search RAG for context and generate text
  const locale = await promptLocale();
  const content: Record<string, string> = {};

  // NG-456: the background search needs an embedding key, the draft itself does
  // not. Production had the generation key and no embedding key (NG-453), and
  // every draft died in `embedText` before the model was asked. Without the key
  // the sections are drafted from the opportunity and topic alone; nothing is
  // invented in place of the missing context (rag.ts, TASK-MTUH5L8MJ6S8E).
  const useRetrieval = embeddingConfigured();
  if (!useRetrieval) {
    console.warn('[M2] embedding key not set; drafting the concept note without background search');
  }

  // NG-456 B1/Bulgu 2: per section, not per draft. `groundedSections` says which
  // sections had background text; `needsReview` marks the ones that had none and
  // still came back with a figure, so the editor can point at them.
  const groundedSections: Record<string, boolean> = {};
  const needsReview: Record<string, boolean> = {};

  type SectionOutcome =
    | { ok: true; key: string; text: string; grounded: boolean; needsReview: boolean; reservation: string | undefined }
    | { ok: false; key: string; failure: ConceptDraftFailure };

  // Where each section is now (NG-474 Ö4): read by the log lines below, so a section
  // failure names its own stage, not the draft's outer stage.
  const stageBySection = new Map<string, DraftStage>();

  // One section, errors caught and returned as a value (never thrown), so one failed
  // section cannot cancel the others in `mapWithConcurrency`.
  const draftOneSection = async (section: (typeof schema)[number]): Promise<SectionOutcome> => {
    stageBySection.set(section.key, 'retrieval');
    // The section's open reservation, from the moment the model answered (NG-698 review B-3).
    let openSectionReservation: string | undefined;
    try {
      let contextStr = '';
      if (useRetrieval) {
        const searchQuery = `${opp.title} ${topic?.title || ''} ${section.promptKey}`;
        const ragResults = await retrieveChunks(searchQuery, 3, tenantId, { userId });
        if (ragResults && Array.isArray(ragResults)) {
          contextStr = ragResults.map(r => r.text).join('\n\n');
        }
      }
      const sectionGrounded = contextStr.trim() !== '';

      // `String(...)` keeps what the template literal printed for a missing topic or
      // promptKey ("undefined"). `section` comes from a template a tenant can own, so
      // `promptKey` is data like the rest; `maxWords` was checked above.
      const request = separatedPrompt(
        'm2/concept-note-section',
        { maxWords: section.maxWords },
        {
          topic_title: String(topic?.title),
          topic_identifier: String(topic?.identifier),
          opportunity_title: opp.title,
          additional_inputs: JSON.stringify(inputs),
          background_context: contextStr,
          section_task: String(section.promptKey),
        },
        locale
      );

      stageBySection.set(section.key, 'generation');
      // NG-698: each section's credit is reserved and settled only with the saved note (see below).
      const completion = await generateCompletion({
        tenantId,
        userId,
        module: 'M2',
        purpose: `Drafting section: ${section.key}`,
        proposalId: opportunityId,
        section: section.key,
        settleByCaller: true,
        ...request
      });
      openSectionReservation = completion.openReservation;
      const generatedText = completion.text;
      // A blank section is not delivered: its credit goes back now.
      if (generatedText.trim() === '' && completion.openReservation) {
        await refundUndeliveredCall({ tenantId, module: 'M2', purpose: section.key }, completion.openReservation);
        return { ok: true, key: section.key, text: '', grounded: sectionGrounded, needsReview: false, reservation: undefined };
      }
      // NG-479 (NG-474 Ö2): the figure scan runs inside this section's guard. Outside it, a
      // throw would lose the other sections and the credits already spent on them.
      // Scanned before the note is saved: the prompt's "write no figures" rule is not
      // enforced by the model, so the output is checked here (B1).
      const needsReview = needsFigureReview(generatedText, sectionGrounded);
      return { ok: true, key: section.key, text: generatedText, grounded: sectionGrounded, needsReview, reservation: completion.openReservation };
    } catch (error) {
      // NG-698 review B-3: a throw after the model answered (the figure scan) would leave this section's
      // reservation open, and nothing settles it: its credit is refunded here, as for a blank section.
      if (openSectionReservation) {
        await refundUndeliveredCall({ tenantId, module: 'M2', purpose: section.key }, openSectionReservation);
      }
      // The raw reason stays in the server log; the answer carries the code only.
      const sectionStage = stageBySection.get(section.key) ?? 'retrieval';
      console.error(`[M2] concept note section ${section.key} failed at ${sectionStage}`, error);
      return { ok: false, key: section.key, failure: classifyDraftError(error, sectionStage) };
    }
  };

  // NG-474: sections are drafted in parallel, at most CONCEPT_SECTION_CONCURRENCY in
  // flight. Results come back in template order, so the saved note keeps the template's
  // section order whatever order the model calls finished in.
  //
  // NG-466 partial-draft contract kept: a section that fails is left blank and named in
  // `missingSections`; the sections that succeeded are saved. The first failure in
  // template order becomes `partialReason`. Every section is attempted (a failure no
  // longer stops the rest), because each one is its own call with its own debit.
  enter('generation');
  // A section whose own catch threw (NG-474 Ö1) is kept blank like any failed one, and
  // the others' text is not lost. The raw reason only reaches the server log, and the
  // code it becomes is recorded here; `failed` reads that code back, so no caught value
  // is returned from this action.
  const rejectedFailure = new Map<number, ConceptDraftFailure>();
  const outcomes = await mapWithConcurrency(
    schema,
    CONCEPT_SECTION_CONCURRENCY,
    draftOneSection,
    (index) => (reason) => {
      const key = schema[index]?.key ?? `#${index}`;
      const sectionStage = stageBySection.get(key) ?? 'retrieval';
      console.error(`[M2] concept note section ${key} failed outside its guard at ${sectionStage}`, reason);
      rejectedFailure.set(index, classifyDraftError(reason, sectionStage));
    },
    (section, index): SectionOutcome => ({
      ok: false,
      key: section.key,
      failure: rejectedFailure.get(index) ?? { ok: false, code: 'UNKNOWN' },
    })
  );

  let failure: ConceptDraftFailure | null = null;
  // NG-698: the reservations of the sections whose text is kept; each is settled with the note below.
  const openReservations: string[] = [];
  for (const outcome of outcomes) {
    if (outcome.ok) {
      // Plain writes, computed inside the section's guard above: a section that
      // succeeded is kept, and a section that failed has no key here at all.
      groundedSections[outcome.key] = outcome.grounded;
      content[outcome.key] = outcome.text;
      needsReview[outcome.key] = outcome.needsReview;
      if (outcome.reservation && outcome.text.trim() !== '') openReservations.push(outcome.reservation);
    } else if (!failure) {
      failure = outcome.failure;
    }
  }
  const draftCall = { tenantId, module: 'M2', purpose: 'concept_note_draft' };

  // NG-466 Ö3: nothing drafted means nothing to save. A failure is returned with
  // its code; a clean run whose model returned only blank text is EMPTY_DRAFT.
  if (!hasDraftText(content)) {
    for (const refId of openReservations) await refundUndeliveredCall(draftCall, refId);
    return failure ?? { ok: false, code: 'EMPTY_DRAFT' };
  }
  // A partial draft keeps every template key (blank where not written), as a full one does.
  const missingSections = missingSectionKeys(schema, content);
  for (const key of missingSections) content[key] = '';
  const grounded = Object.values(groundedSections).some(Boolean);

  // 4. Save to db
  enter('setup');
  // NG-698: the kept sections' credits are settled in the transaction that saves the note; when the
  // save fails they are refunded and the error goes on to the caller as before.
  let note: { id: string };
  // NG-698 review B-1: the id of the note this transaction created, known even if its COMMIT
  // acknowledgement is lost afterwards (the settle rows then exist too).
  // `written`: set by the transaction's last statement (NG-698 2nd review; see the catch below).
  const savedNote: { id?: string; written?: boolean } = {};
  try {
    note = await withTenant(tenantId, async (tx) => {
      const created = await tx.conceptNote.create({
        data: {
          tenantId,
          opportunityId,
          templateId,
          content,
          status: 'draft',
          version: 1,
          createdBy: userId,
        }
      });
      savedNote.id = created.id;
      if (openReservations.length > 0) {
        await lockTenantCredits(tx, tenantId);
        for (const refId of openReservations) {
          await settleAiReservation(tx, { tenantId, module: draftCall.module, refId });
        }
      }
      savedNote.written = true;
      return created;
    });
  } catch (e) {
    // NG-698 review B-1: a reservation already settled means the note COMMITTED and only the
    // acknowledgement was lost. The note exists: answer with it, never with a failure that invites a
    // second draft (a second note and a second charge).
    let committed = false;
    let refundFailed = false;
    let refunded = false;
    for (const refId of openReservations) {
      const refund = await refundUndeliveredCallOutcome(draftCall, refId);
      if (refund === 'already-settled') committed = true;
      if (refund === 'failed') refundFailed = true;
      if (refund === 'refunded') refunded = true;
    }
    if (!committed) {
      // NG-698 2nd review: every write ran and the refund could not be checked, so the commit may have
      // been lost after the note was saved. Unconfirmed, not a plain failure that invites a second note.
      // NG-698 K-2: a reservation refunded here had no settle row, and the transaction settles all of
      // them together, so it did not commit. Then the original error stands, never "unconfirmed".
      if (savedNote.written && refundFailed && !refunded) {
        throw new AiOutputSaveUnconfirmedError('concept note written but its refund could not be verified');
      }
      throw e;
    }
    const id = savedNote.id;
    const readBack = id
      ? await withTenant(tenantId, (tx) => tx.conceptNote.findFirst({ where: { id, tenantId }, select: { id: true } })).catch(() => null)
      : null;
    if (!readBack) throw new AiOutputSaveUnconfirmedError('concept note committed but could not be read back');
    console.warn(`[M2] concept note commit acknowledgement lost; the saved note is returned: ${errorMessage(e)}`);
    note = readBack;
  }

  // `grounded: false` means no section had background documents: its numbers and
  // names are not from the tenant's sources (B1). `groundedSections` gives the
  // per-section picture, and `needsReview` marks the figures to check.
  // NG-466: when `failure` is set this is a partial draft; `missingSections` names
  // the sections it does not have and `partialReason` says why generation stopped.
  return {
    ok: true,
    noteId: note.id,
    content,
    grounded,
    groundedSections,
    needsReview,
    missingSections,
    partialReason: failure?.code,
  };
}

/**
 * The note content restricted to the template's section keys (missing ones start
 * empty). Shared by the create and update paths so a client cannot store keys the
 * template does not have.
 */
function sectionContentFor(schema: unknown, content: Record<string, string>): ConceptNoteContent {
  const sectionContent: ConceptNoteContent = {};
  for (const section of templateSections(schema)) {
    sectionContent[section.key] = content[section.key] ?? '';
  }
  return sectionContent;
}

const saveConceptNoteInput = z.object({
  noteId: z.string().min(1).max(64).optional(),
  opportunityId: z.string().min(1).max(64),
  templateId: z.string().min(1).max(64),
  // Bounded in both directions: a template has a handful of sections, so a payload
  // with hundreds of keys is not an editor's.
  content: z
    .record(z.string().max(64), z.string().max(100_000))
    .refine((value) => Object.keys(value).length <= 50),
});

/**
 * NG-456: the editor's Save. Updates the note when there is one and creates it
 * when there is none, so Save is there from the first keystroke — it used to
 * appear only after a successful AI draft, and with the draft failing nobody
 * could save at all and /konsept-notlar stayed empty.
 *
 * A new note keeps only the template's section keys (missing ones start
 * empty), and both the opportunity and the template must be the session
 * tenant's: `opportunityId` and `templateId` are client-supplied.
 */
export async function saveConceptNote(input: unknown): Promise<ConceptSaveResult> {
  // NG-675: this action writes a ConceptNote row (create or update): a read-only plan is refused.
  // Role first (bulgu 3), then the module gate, then the input.
  const { tenantId, userId } = await requireTenantAction({ can: 'edit_proposal' });
  await assertModuleWrite('M2');

  const parsed = saveConceptNoteInput.safeParse(input);
  if (!parsed.success) return { ok: false, code: 'INVALID' };
  const { noteId, opportunityId, templateId, content } = parsed.data;

  try {
    if (noteId !== undefined) {
      // Client-supplied: Prisma drops an `undefined` key from `where` (TASK-MUN2KUHP1BP18).
      if (!isPresentId(noteId)) return { ok: false, code: 'INVALID' };
      // The note's own template decides which keys it keeps, same as the create path.
      const existing = await withTenant(tenantId, (tx) =>
        tx.conceptNote.findFirst({ where: { id: noteId, tenantId }, select: { templateId: true } })
      );
      if (!existing) return { ok: false, code: 'NOT_FOUND' };
      const template = await findAccessibleTemplate(existing.templateId, tenantId);
      // Still NOT_FOUND, with a reason, so the editor can say the template is the
      // problem and that nothing was saved (NG-456 O2).
      if (!template) return { ok: false, code: 'NOT_FOUND', reason: 'TEMPLATE' };
      // `updateMany` keeps tenantId in the WHERE clause (see saveConceptNoteDraft).
      const updated = await withTenant(tenantId, (tx) =>
        tx.conceptNote.updateMany({
          where: { id: noteId, tenantId },
          data: { content: sectionContentFor(template.schema, content), updatedAt: new Date() },
        })
      );
      return updated.count > 0 ? { ok: true, noteId } : { ok: false, code: 'NOT_FOUND' };
    }

    const opportunity = await withTenant(tenantId, (tx) =>
      tx.opportunity.findFirst({ where: { id: opportunityId, tenantId }, select: { id: true } })
    );
    const template = await findAccessibleTemplate(templateId, tenantId);
    if (!opportunity || !template) return { ok: false, code: 'NOT_FOUND' };

    const sectionContent = sectionContentFor(template.schema, content);
    // NG-466 Ö3: Save with no note yet must not create an empty concept note.
    if (!hasDraftText(sectionContent)) return { ok: false, code: 'EMPTY' };

    const note = await withTenant(tenantId, (tx) =>
      tx.conceptNote.create({
        data: {
          tenantId,
          opportunityId,
          templateId,
          content: sectionContent,
          status: 'draft',
          version: 1,
          createdBy: userId,
        },
      })
    );
    return { ok: true, noteId: note.id };
  } catch (error) {
    console.error('[M2] concept note save failed', error);
    return { ok: false, code: 'UNKNOWN' };
  }
}

export async function saveConceptNoteDraft(noteId: string, content: ConceptNoteContent) {
  const { tenantId } = await requireTenantAction({ can: 'edit_proposal' });
  await assertModuleWrite('M2');
  // Client-supplied: Prisma drops an `undefined` key from `where` (TASK-MUN2KUHP1BP18).
  if (!isPresentId(noteId)) return { success: false };

  // `updateMany` keeps tenantId in the WHERE clause; `update` takes only a
  // unique selector and would overwrite another tenant's draft.
  const updated = await withTenant(tenantId, (tx) =>
    tx.conceptNote.updateMany({
      where: { id: noteId, tenantId },
      data: { content, updatedAt: new Date() }
    })
  );

  return { success: updated.count > 0 };
}

export async function exportToDocx(noteId: string) {
  const { tenantId } = await requireTenantAction({ readOnly: true });

  const note = await withTenant(tenantId, (tx) =>
    tx.conceptNote.findFirst({
      where: { id: noteId, tenantId }
    })
  );

  if (!note) throw new Error('Note not found');

  // ConceptNote has no `opportunity` relation in the schema (see the
  // ConceptNoteWithOpportunity comment) — fetched separately by opportunityId.
  const opportunity = await withTenant(tenantId, (tx) =>
    tx.opportunity.findFirst({
      where: { id: note.opportunityId, tenantId },
      select: { title: true }
    })
  );

  if (!opportunity) throw new Error('Opportunity not found for concept note');

  // `note` is this tenant's, but its `templateId` is still only as trustworthy
  // as whatever created it — so the same rule applies on the way out.
  const template = await findAccessibleTemplate(note.templateId, tenantId);

  const schema = templateSections(template?.schema);

  const children = [
    new Paragraph({
      children: [new TextRun({ text: `Concept Note: ${opportunity.title}`, bold: true, size: 32 })]
    })
  ];

  for (const section of schema || []) {
    const text = (note.content as Record<string, string>)[section.key] || '';
    children.push(new Paragraph({
      children: [new TextRun({ text: section.labelKey, bold: true, size: 24 })],
      spacing: { before: 400, after: 200 }
    }));
    children.push(new Paragraph({
      children: [new TextRun(text)]
    }));
  }

  const doc = new DocxDocument({
    sections: [{
      properties: {},
      children
    }]
  });

  const buffer = await Packer.toBuffer(doc);
  return buffer.toString('base64');
}

export async function generateAiUsageDeclaration(opportunityId: string) {
  // Reads only (TASK-MUN80UOUPB2A4): nothing here is written, so an expired
  // pilot may still see it and no edit permission is needed.
  const { tenantId } = await requireTenantAction({ readOnly: true });

  const logs = await withTenant<AiUsageLogRow[]>(tenantId, (tx) =>
    tx.aiUsageLog.findMany({
      where: { tenantId, proposalId: opportunityId },
      orderBy: { createdAt: 'asc' }
    })
  );

  const totalInputs = logs.reduce((acc: number, l) => acc + l.inputTokens, 0);
  const totalOutputs = logs.reduce((acc: number, l) => acc + l.outputTokens, 0);
  const totalCredits = logs.reduce((acc: number, l) => acc + l.credits, 0);

  const sectionsUsed = Array.from(new Set(logs.map((l) => l.section).filter(Boolean)));

  const declarationMarkdown = `
# Artificial Intelligence Usage & Transparency Declaration

**Opportunity ID:** ${opportunityId}  
**Tenant ID:** ${tenantId}  
**Declaration Date:** ${new Date().toISOString().split('T')[0]}  

---

## 1. Compliance Statement
This document provides full transparency regarding the use of Artificial Intelligence (AI) tools in drafting and refining proposal concept notes and narratives. In accordance with EU Horizon Europe and European Commission AI Ethics Guidelines, AI tools were utilized strictly as writing assistants under direct human design, oversight, and verification.

## 2. Summary of AI Assistance
- **Total AI Interactions:** ${logs.length}
- **Total Input Tokens:** ${totalInputs.toLocaleString()}
- **Total Output Tokens:** ${totalOutputs.toLocaleString()}
- **Total AI Credits Consumed:** ${totalCredits}
- **Proposal Sections Assisted:** ${sectionsUsed.join(', ') || 'N/A'}

## 3. Log of AI Operations

| Timestamp (UTC) | Module | Section / Purpose | Model | Prompt Hash | Tokens (In/Out) | Credits |
|---|---|---|---|---|---|---|
${logs.map((l) => `| ${l.createdAt.toISOString()} | ${l.module} | ${l.section || l.purpose} | ${l.model} | \`${l.promptHash.slice(0, 10)}...\` | ${l.inputTokens}/${l.outputTokens} | ${l.credits} |`).join('\n')}

---
*Generated automatically by ${PRODUCT_NAME} SaaS Platform Compliance Engine.*
`.trim();

  return {
    logsCount: logs.length,
    totalInputTokens: totalInputs,
    totalOutputTokens: totalOutputs,
    totalCredits,
    declarationMarkdown
  };
}
