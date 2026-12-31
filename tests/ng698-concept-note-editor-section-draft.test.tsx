// @vitest-environment jsdom
import React from 'react';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { NextIntlClientProvider } from 'next-intl';

import trMessages from '../messages/tr.json';
import enMessages from '../messages/en.json';

/**
 * NG-698 — the concept-note editor (concept-notes/[id]/editor.tsx) shows each section-draft refusal in
 * the viewer's language. A thrown action's message is withheld in production, so the editor reads the
 * digest only: CONCEPT_NOTE_NOT_FOUND names the missing note, and the AI_OUTPUT_NOT_SAVED_* digests
 * say what happened to the credit. The refund sentence appears only when the refund was verified.
 */

const actions = vi.hoisted(() => ({
  saveSectionContent: vi.fn(),
  generateSectionDraft: vi.fn(),
  updateNoteStatus: vi.fn(),
}));
vi.mock('@/app/[locale]/(app)/[workspace]/concept-notes/actions', () => actions);
vi.mock('@/components/editor/RichTextEditor', () => ({ RichTextEditor: () => null }));
vi.mock('@/components/evidence/EvidenceDrawer', () => ({ EvidenceDrawer: () => null }));

import ConceptNoteSectionEditor from '@/app/[locale]/(app)/[workspace]/concept-notes/[id]/editor';

const sections = [{ key: 'summary', labelKey: 'Executive Summary', maxWords: 500 }];

/** An error as the browser sees it in production: the message is withheld, the digest survives. */
function refusedWithDigest(digest: string): Error {
  return Object.assign(new Error('withheld in production'), { digest });
}

function renderEditor(locale: 'tr' | 'en') {
  const messages = locale === 'tr' ? trMessages : enMessages;
  return render(
    <NextIntlClientProvider locale={locale} messages={messages}>
      <ConceptNoteSectionEditor
        noteId="note-1"
        opportunityTitle="Opp"
        sections={sections}
        initialContent={{ summary: 'Existing text.' }}
        status="draft"
        version={3}
      />
    </NextIntlClientProvider>
  );
}

let alertSpy: ReturnType<typeof vi.fn>;

beforeEach(() => {
  alertSpy = vi.fn();
  vi.stubGlobal('alert', alertSpy);
  actions.generateSectionDraft.mockReset();
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

async function clickAiDraftAndWait(locale: 'tr' | 'en'): Promise<string> {
  const messages = locale === 'tr' ? trMessages : enMessages;
  fireEvent.click(screen.getByRole('button', { name: messages.ConceptNote.workspaceEditor.aiDraft }));
  await waitFor(() => expect(alertSpy).toHaveBeenCalledTimes(1));
  return String(alertSpy.mock.calls[0]?.[0]);
}

describe('concept-note editor: section-draft refusals in the viewer language (NG-698)', () => {
  test.each(['tr', 'en'] as const)('%s: a note that is not found says so (CONCEPT_NOTE_NOT_FOUND)', async (locale) => {
    actions.generateSectionDraft.mockRejectedValueOnce(refusedWithDigest('CONCEPT_NOTE_NOT_FOUND'));
    renderEditor(locale);
    const text = await clickAiDraftAndWait(locale);
    const messages = locale === 'tr' ? trMessages : enMessages;
    expect(text).toBe(messages.ConceptNote.editor.draftErrors.NOTE_NOT_FOUND);
  });

  test.each(['tr', 'en'] as const)('%s: a verified refund is named as refunded', async (locale) => {
    actions.generateSectionDraft.mockRejectedValueOnce(refusedWithDigest('AI_OUTPUT_NOT_SAVED_REFUNDED'));
    renderEditor(locale);
    const text = await clickAiDraftAndWait(locale);
    const messages = locale === 'tr' ? trMessages : enMessages;
    expect(text).toBe(messages.Common.aiOutputNotSavedRefunded);
    expect(text).toContain(locale === 'tr' ? 'iade edildi' : 'was refunded');
  });

  test.each(['tr', 'en'] as const)('%s: an unverified refund makes no refund claim', async (locale) => {
    actions.generateSectionDraft.mockRejectedValueOnce(refusedWithDigest('AI_OUTPUT_NOT_SAVED_REFUND_PENDING'));
    renderEditor(locale);
    const text = await clickAiDraftAndWait(locale);
    const messages = locale === 'tr' ? trMessages : enMessages;
    expect(text).toBe(messages.Common.aiOutputNotSavedRefundPending);
    expect(text).not.toContain(locale === 'tr' ? 'iade edildi' : 'was refunded');
  });
});
