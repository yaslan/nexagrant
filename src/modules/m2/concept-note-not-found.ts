/**
 * NG-672 S-1 — a concept note the session tenant cannot draft into: the id is
 * missing, or it names no note of this tenant. `generateSectionDraft` throws this
 * before the RAG lookup and the model call, so a refused draft is never billed.
 *
 * In production a thrown action's message is withheld and its digest is all the
 * browser receives (see src/lib/pilot-expired.ts), so the digest carries the
 * refusal. No server-only import here: the editor imports this too.
 */
const DIGEST = 'CONCEPT_NOTE_NOT_FOUND';

export class ConceptNoteNotFoundError extends Error {
  readonly digest = DIGEST;

  constructor() {
    super('Concept note not found for this tenant');
    this.name = 'ConceptNoteNotFoundError';
  }
}

/** True for the note-not-found refusal (by digest, since the browser never sees the class). */
export function isConceptNoteNotFound(error: unknown): boolean {
  if (typeof error !== 'object' || error === null) return false;
  const { digest } = error as { digest?: unknown };
  return digest === DIGEST;
}
