import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, test } from 'vitest';
import { AiOutputNotSavedError, aiOutputNotSavedOutcome } from '@/lib/ai-refund-note';
import { isConceptNoteNotFound } from '@/modules/m2/concept-note-not-found';

/**
 * NG-698: the digest a refused AI text carries, and the sentence the browser shows for it. The
 * live cases in ng698-ai-output-save-refund.live.test.ts prove which digest each action throws.
 */

type Messages = { Common: Record<string, string>; ConceptNote: { editor: { draftErrors: Record<string, string> } } };

function messagesFor(locale: 'en' | 'tr'): Messages {
  return JSON.parse(readFileSync(join(__dirname, '..', 'messages', `${locale}.json`), 'utf8')) as Messages;
}

describe('AiOutputNotSavedError digest', () => {
  test.each([
    ['refunded', 'AI_OUTPUT_NOT_SAVED_REFUNDED'],
    ['not-charged', 'AI_OUTPUT_NOT_SAVED_NOT_CHARGED'],
    ['refund-pending', 'AI_OUTPUT_NOT_SAVED_REFUND_PENDING'],
  ] as const)('%s carries %s and maps back to its outcome', (outcome, digest) => {
    const error = new AiOutputNotSavedError(outcome, 'test');
    expect(error.digest).toBe(digest);
    expect(aiOutputNotSavedOutcome(error)).toBe(outcome);
  });

  test('any other error, or a value without a digest, maps to no outcome', () => {
    expect(aiOutputNotSavedOutcome(new Error('plain'))).toBeNull();
    expect(aiOutputNotSavedOutcome({ digest: 'SOMETHING_ELSE' })).toBeNull();
    expect(aiOutputNotSavedOutcome(null)).toBeNull();
    expect(aiOutputNotSavedOutcome('AI_OUTPUT_NOT_SAVED_REFUNDED')).toBeNull();
  });
});

describe('browser sentences for an AI text that was not kept', () => {
  const keys = ['aiOutputNotSavedRefunded', 'aiOutputNotSavedNotCharged', 'aiOutputNotSavedRefundPending'];

  test.each(['en', 'tr'] as const)('%s has every key', (locale) => {
    const common = messagesFor(locale).Common;
    for (const key of keys) expect(common[key], `${locale} Common.${key}`).toBeTruthy();
  });

  test('only the verified-refund sentence claims a refund (TR "iade edildi", EN "was refunded")', () => {
    const en = messagesFor('en').Common;
    const tr = messagesFor('tr').Common;
    expect(en.aiOutputNotSavedRefunded).toContain('was refunded');
    expect(tr.aiOutputNotSavedRefunded).toContain('iade edildi');
    // The pending sentence says the refund did NOT happen automatically; it must not claim one.
    expect(en.aiOutputNotSavedRefundPending).not.toMatch(/was refunded/);
    expect(tr.aiOutputNotSavedRefundPending).not.toMatch(/iade edildi/);
  });

  test('the unconfirmed sentence fits both states (the save committed, or its refund could not be verified): no "not saved", no "credit stands"', () => {
    const en = messagesFor('en').Common.aiOutputSaveUnconfirmed;
    const tr = messagesFor('tr').Common.aiOutputSaveUnconfirmed;
    expect(en).toMatch(/may have been saved/);
    expect(en).toMatch(/whether the credit was refunded/);
    expect(en).not.toMatch(/not saved|credit stands/i);
    expect(tr).toMatch(/kaydedilmiş olabilir/);
    expect(tr).toMatch(/iadesini doğrulayamadık/);
    expect(tr).not.toMatch(/kaydedilmedi|kredi düşülmüş durumda/);
  });

  test('the concept-note editor has the NOTE_NOT_FOUND sentence in both locales', () => {
    expect(messagesFor('en').ConceptNote.editor.draftErrors.NOTE_NOT_FOUND).toBeTruthy();
    expect(messagesFor('tr').ConceptNote.editor.draftErrors.NOTE_NOT_FOUND).toBeTruthy();
  });

  test('the note-not-found refusal is recognised by its digest alone (what the editor branches on)', () => {
    const error = Object.assign(new Error('hidden in production'), { digest: 'CONCEPT_NOTE_NOT_FOUND' });
    expect(isConceptNoteNotFound(error)).toBe(true);
    expect(isConceptNoteNotFound(new AiOutputNotSavedError('refunded', 'x'))).toBe(false);
  });
});
