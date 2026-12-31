'use server';

import { withTenant } from '@/lib/db';
import { requireTenantAction } from '@/lib/tenant';
import { isPresentId } from '@/lib/required-id';
import { generateCompletion, lockTenantCredits, settleAiReservation } from '@/lib/llm';
import { AiOutputSaveUnconfirmedError } from '@/lib/ai-refund-note';
import { notKeptRefusal, refundNotKeptAnswer } from '@/lib/ai-output-refund';
import { assertModuleWrite } from '@/lib/modules/access';
import { buildRagContext } from '@/lib/rag';
import { isInstructionCount, separatedPrompt } from '@/lib/ai/prompts';
import { promptLocale } from '@/lib/ai/prompts/locale';
import { revalidatePath } from 'next/cache';
import { findAccessibleTemplate, templateSections } from '@/modules/m2/server/templates';
import { InvalidTemplateSectionError } from '@/modules/m2/invalid-section';
import { ConceptNoteNotFoundError } from '@/modules/m2/concept-note-not-found';

/**
 * NG-698 review B-1: whether the note, read back, holds `text` in `sectionKey`. Not exported: a
 * server-action module exports only actions. False when the note cannot be read.
 */
async function noteHoldsSection(tenantId: string, noteId: string, sectionKey: string, text: string): Promise<boolean> {
  try {
    const note = await withTenant(tenantId, (tx) =>
      tx.conceptNote.findFirst({ where: { id: noteId, tenantId }, select: { content: true } })
    );
    return (note?.content as Record<string, string> | undefined)?.[sectionKey] === text;
  } catch {
    return false;
  }
}

/**
 * `tenantId` was read as `session.tenantId` with no null check. Prisma
 * treats an `undefined` field in a `where` clause as absent, so
 * `findFirst({ where: { id, tenantId: undefined } })` matched a note in *any*
 * tenant — and the follow-up `update({ where: { id } })` then wrote to it.
 */

/**
 * Create a new Concept Note from a template for an opportunity.
 */
export async function createConceptNote(
  opportunityId: string,
  templateId: string
) {
  const { tenantId, userId } = await requireTenantAction({ can: 'edit_proposal' });
  // NG-666: the module gate (M2, the module that owns ConceptNote), after the role check and before any write.
  await assertModuleWrite('M2');

  // A platform template or one this tenant owns — `templateId` is a server
  // action argument, so an unscoped lookup by id read another tenant's row
  // (TASK-MTVTU103F11XJ).
  const template = await findAccessibleTemplate(templateId, tenantId);
  if (!template) throw new Error('Template not found');

  // NG-672: `opportunityId` is client-supplied. The note may only bind to an
  // opportunity of the session tenant. The check and the create share one
  // tenant-scoped transaction; a missing, empty or foreign id is refused and
  // nothing is written.
  if (!isPresentId(opportunityId)) throw new Error('Opportunity not found');

  // Initialize empty content from template schema
  const content: Record<string, string> = {};
  for (const section of templateSections(template.schema)) {
    content[section.key] = '';
  }

  const note = await withTenant(tenantId, async (tx) => {
    const opp = await tx.opportunity.findFirst({
      where: { id: opportunityId, tenantId },
      select: { id: true },
    });
    if (!opp) return null;
    return tx.conceptNote.create({
      data: {
        tenantId,
        opportunityId: opp.id,
        templateId,
        content,
        status: 'draft',
        version: 1,
        createdBy: userId,
      },
    });
  });
  if (!note) throw new Error('Opportunity not found');

  revalidatePath('/[locale]/(app)/[workspace]/concept-notes', 'page');
  return note;
}

/**
 * Save section content manually.
 */
export async function saveSectionContent(
  noteId: string,
  sectionKey: string,
  markdown: string
) {
  const { tenantId } = await requireTenantAction({ can: 'edit_proposal' });
  await assertModuleWrite('M2'); // NG-666
  // Client-supplied: Prisma drops an `undefined` key from `where` (TASK-MUN2KUHP1BP18),
  // so a missing noteId would match the tenant's first note (NG-672).
  if (!isPresentId(noteId)) return { success: false };

  await withTenant(tenantId, async (tx) => {
    const note = await tx.conceptNote.findFirst({
      where: { id: noteId, tenantId },
    });
    if (!note) throw new Error('Note not found');

    const content = note.content as Record<string, string>;
    content[sectionKey] = markdown;

    await tx.conceptNote.update({
      where: { id: note.id },
      data: { content, version: note.version + 1 },
    });
  });

  return { success: true };
}

/**
 * AI-generate a draft for a specific section of a concept note.
 * Uses RAG to pull relevant evidence and topic context.
 */
export async function generateSectionDraft(
  noteId: string,
  sectionKey: string,
  sectionLabel: string,
  maxWords: number,
  opportunityTitle: string
) {
  // Module gate: refuse before any side effect — an LLM call writes AiUsageLog
  // and debits CreditLedger, so a closed module checked later still costs credits.
  // NG-675: the draft is auto-saved into the ConceptNote, so a read-only plan is refused too.
  // Role first (NG-675 review 4, bulgu 3), then the module gate, before the LLM call.
  const { tenantId, userId } = await requireTenantAction({ can: 'edit_proposal' });
  await assertModuleWrite('M2');

  // An action is a public POST, so `maxWords` can arrive as any type. Only a number
  // or digits-only text counts: `Number(true)` is 1 and `Number("1e3")` is 1000, so
  // plain `Number` would let those through. Checked before the RAG lookup and the
  // model; `editorSections` shows a section whose limit is a fraction or over the
  // ceiling, so its button does reach here.
  const wordLimit =
    typeof maxWords === 'number'
      ? maxWords
      : typeof maxWords === 'string' && /^\d+$/.test(maxWords)
        ? Number(maxWords)
        : Number.NaN;
  if (!isInstructionCount(wordLimit)) throw new InvalidTemplateSectionError(sectionKey);

  // NG-672 S-1: the note must be this tenant's before the RAG lookup or the model
  // runs (the model is billed). `isPresentId` first: a missing id would drop the
  // `id` filter and `findFirst` would return the tenant's first note.
  if (!isPresentId(noteId)) throw new ConceptNoteNotFoundError();
  const ownNote = await withTenant(tenantId, (tx) =>
    tx.conceptNote.findFirst({ where: { id: noteId, tenantId }, select: { id: true } })
  );
  if (!ownNote) throw new ConceptNoteNotFoundError();

  // Build RAG-augmented context
  const ragQuery = `${opportunityTitle} — section: ${sectionLabel}`;
  const locale = await promptLocale();
  const retrievedContext = await buildRagContext(ragQuery, tenantId, undefined, { userId });

  const request = separatedPrompt(
    'm2/section-draft',
    { maxWords: wordLimit },
    { section_label: sectionLabel, opportunity_title: opportunityTitle, retrieved_context: retrievedContext },
    locale
  );

  // NG-698: the credit is settled only in the transaction that saves the text into the note; a text
  // that is not saved is refunded through the same reservation before the error is thrown.
  const call = { tenantId, module: 'M2', purpose: 'concept_note_draft' };
  const result = await generateCompletion({
    ...call,
    userId,
    settleByCaller: true,
    ...request,
    proposalId: noteId,
    section: sectionKey,
  });
  const openReservation = result.openReservation;
  // The answer the caller gets when the section is saved (NG-698 review B-1: also when the save
  // committed and only its acknowledgement was lost).
  const draft = {
    text: result.text,
    inputTokens: result.inputTokens,
    outputTokens: result.outputTokens,
    // The credits the ledger actually moved by, not a second copy of the
    // formula: this screen used to re-derive the old adapter's price inline, so
    // the figure it showed drifted from the `AiUsageLog` row behind it.
    creditsUsed: result.credits,
  };
  // NG-698 B-2: the note vanishing during the call is a save failure like any other; the credit's
  // outcome decides the sentence, so the refusal is the outcome digest, not the pre-call NOTE_NOT_FOUND.
  const refuse = async (error: Error): Promise<never> => {
    const outcome = await refundNotKeptAnswer(call, openReservation);
    console.error(`[M2 generateSectionDraft] draft not saved (credit ${outcome}): ${error.message}`);
    throw notKeptRefusal(outcome, error.message);
  };

  // NG-698: a blank answer is not a draft. Refused before the note is touched, so its text and
  // version stay as they were, and the credit goes back.
  if (result.text.trim() === '') return refuse(new Error('M2 section draft came back empty'));

  // Auto-save the generated draft into the note, settled in the same transaction.
  // `writesDone` is set by the transaction's last statement (NG-698 2nd review).
  const writes = { done: false };
  try {
    await withTenant(tenantId, async (tx) => {
      const note = await tx.conceptNote.findFirst({
        where: { id: noteId, tenantId },
      });
      if (!note) throw new ConceptNoteNotFoundError();

      const content = note.content as Record<string, string>;
      content[sectionKey] = result.text;
      await tx.conceptNote.update({
        where: { id: note.id },
        data: { content, version: note.version + 1 },
      });
      if (openReservation) {
        await lockTenantCredits(tx, tenantId);
        await settleAiReservation(tx, { tenantId, module: call.module, refId: openReservation });
      }
      writes.done = true;
    });
  } catch (e) {
    const error = e instanceof Error ? e : new Error(String(e));
    const outcome = await refundNotKeptAnswer(call, openReservation, writes.done);
    if (outcome === 'already-saved') {
      // The save committed; only its acknowledgement was lost. The note is the record: it must hold
      // this text in this section, or the save cannot be confirmed.
      const saved = await noteHoldsSection(tenantId, noteId, sectionKey, result.text);
      if (!saved) throw new AiOutputSaveUnconfirmedError('section committed but the note could not be read back');
      console.warn(`[M2 generateSectionDraft] commit acknowledgement lost; the saved section is returned: ${error.message}`);
      revalidatePath('/[locale]/(app)/[workspace]/concept-notes', 'page');
      return draft;
    }
    console.error(`[M2 generateSectionDraft] draft not saved (credit ${outcome}): ${error.message}`);
    throw notKeptRefusal(outcome, error.message);
  }

  revalidatePath('/[locale]/(app)/[workspace]/concept-notes', 'page');

  return draft;
}

/**
 * Update the status of a concept note (draft → review → approved).
 */
export async function updateNoteStatus(noteId: string, status: string) {
  const { tenantId } = await requireTenantAction({ can: 'edit_proposal' });
  await assertModuleWrite('M2'); // NG-666
  // Client-supplied: Prisma drops an `undefined` key from `where` (TASK-MUN2KUHP1BP18).
  if (!isPresentId(noteId)) return { success: false };

  // `updateMany` so the tenant is a real filter rather than an extra column on
  // a unique selector.
  await withTenant(tenantId, (tx) =>
    tx.conceptNote.updateMany({
      where: { id: noteId, tenantId },
      data: { status },
    })
  );

  revalidatePath('/[locale]/(app)/[workspace]/concept-notes', 'page');
  return { success: true };
}
