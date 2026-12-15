/**
 * M2 concept-note row shapes.
 *
 * `prisma generate` does not run in this repo (see
 * src/types/prisma-override.d.ts), so query results arrive untyped. These are
 * the shapes the concept-note screens and actions read, mirroring
 * prisma/schema.prisma.
 */

/**
 * One section of a ConceptTemplate. The template's `schema` Json column holds
 * either a bare `ConceptTemplateSection[]` or `{ sections: [...] }`; read it
 * through `templateSections` (src/modules/m2/server/templates.ts), which
 * accepts both and drops malformed elements.
 */
export interface ConceptTemplateSection {
  key: string;
  labelKey: string;
  maxWords: number;
  promptKey?: string;
}

/** `ConceptTemplate.schema`. */
export interface ConceptTemplateSchema {
  sections: ConceptTemplateSection[];
}

/** `ConceptNote.content`: the drafted markdown, keyed by section. */
export type ConceptNoteContent = Record<string, string>;

/**
 * Why an AI draft of a concept note failed (NG-456). The draft action answers
 * with one of these instead of throwing: a thrown action error reaches the
 * browser of a production build as "Minified React error #441" with the
 * message withheld, which is what the 6 December live test saw. The editor
 * turns the code into a sentence in the viewer's language; the raw error stays
 * in the server log.
 *
 *   - AI_NOT_CONFIGURED    — a provider key (generation or embedding) is not set.
 *   - INSUFFICIENT_CREDITS — the credit reservation refused the call.
 *   - PLAN_LIMIT           — the NexaGrant monthly AI allowance is used up.
 *   - RETRIEVAL_FAILED     — the background-context search failed for another reason.
 *   - NOT_FOUND            — the opportunity or template is not this tenant's.
 *   - INVALID_SECTION      — a template section has no usable word limit (`section` names it).
 *   - EMPTY_DRAFT          — the model returned no text for any section; nothing is saved (NG-466 Ö3).
 *   - INVALID              — the call's input failed validation (NG-479); nothing is looked up or billed.
 *   - UNKNOWN              — anything else; `digest` carries a known refusal digest
 *                            (truncated or refused answer, role, pilot) when there is one.
 */
export type ConceptDraftErrorCode =
  | 'AI_NOT_CONFIGURED'
  | 'INSUFFICIENT_CREDITS'
  | 'PLAN_LIMIT'
  | 'RETRIEVAL_FAILED'
  | 'NOT_FOUND'
  | 'INVALID_SECTION'
  | 'EMPTY_DRAFT'
  | 'INVALID'
  | 'UNKNOWN';

export type ConceptDraftFailure = { ok: false; code: ConceptDraftErrorCode; section?: string; digest?: string };

/**
 * `generateConceptNoteDraft`'s answer: the saved note and its sections, or why there is none.
 *
 *   - `grounded`: at least one section had background text (kept for callers that
 *     only need a yes or no).
 *   - `groundedSections`: per section, whether it had background text (NG-456 Bulgu 2).
 *   - `needsReview`: per section, true when it had no background text and its output
 *     still contains a figure, a percentage or an amount (NG-456 B1). Not persisted:
 *     the editor shows it for the draft just generated.
 *   - `missingSections`: template section keys with no text. Empty when the whole
 *     draft was generated. Non-empty means the draft was saved as a partial draft
 *     (NG-466 Ö1): the sections drafted before a failure are kept.
 *   - `partialReason`: why generation stopped early, when it did.
 */
export type ConceptDraftResult =
  | {
      ok: true;
      noteId: string;
      content: ConceptNoteContent;
      grounded: boolean;
      groundedSections: Record<string, boolean>;
      needsReview: Record<string, boolean>;
      missingSections: string[];
      partialReason?: ConceptDraftErrorCode;
    }
  | ConceptDraftFailure;

/**
 * `saveConceptNote`'s answer: the note written (created when there was none), or why not.
 * `reason: 'TEMPLATE'` on a NOT_FOUND means the note's template is no longer
 * available to this tenant, so the update was refused and nothing was saved (NG-456 O2).
 */
export type ConceptSaveResult =
  | { ok: true; noteId: string }
  | { ok: false; code: 'NOT_FOUND'; reason?: 'TEMPLATE' }
  // EMPTY: a new note with no text in any section is not saved (NG-466 Ö3).
  | { ok: false; code: 'INVALID' | 'UNKNOWN' | 'EMPTY' };

/** `model ConceptTemplate` — platform or tenant catalogue entry. */
export interface ConceptTemplateRow {
  id: string;
  key: string;
  name: string;
  version: string;
  schema?: ConceptTemplateSchema;
}

/** `model ConceptNote`. */
export interface ConceptNoteRow {
  id: string;
  opportunityId: string;
  templateId: string;
  content: ConceptNoteContent;
  status: string;
  version: number;
  updatedAt: Date | string;
}
