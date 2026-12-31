// @vitest-environment jsdom
import React from 'react';
import { afterEach, describe, expect, test, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { NextIntlClientProvider } from 'next-intl';

import trMessages from '../messages/tr.json';
import enMessages from '../messages/en.json';

/**
 * NG-698 2nd review — the whole-note draft editor (src/modules/m2/ui/ConceptNoteEditor.tsx) shows the
 * unconfirmed sentence when the server could not confirm the save. The draft action answers with a
 * code and a digest (it does not throw), so the editor must read `result.digest` and name the save as
 * unconfirmed: never "not saved", and never the generic failure that would invite a second note.
 */

const actions = vi.hoisted(() => ({
  generateConceptNoteDraft: vi.fn(),
  saveConceptNote: vi.fn(),
  exportToDocx: vi.fn(),
}));
vi.mock('@/modules/m2/server/actions', () => actions);

import ConceptNoteEditor from '@/modules/m2/ui/ConceptNoteEditor';

const schema = [{ key: 'summary', labelKey: 'Executive Summary', maxWords: 500 }];

function renderEditor(locale: 'tr' | 'en') {
  const messages = locale === 'tr' ? trMessages : enMessages;
  return render(
    <NextIntlClientProvider locale={locale} messages={messages}>
      <ConceptNoteEditor opportunityId="opp-1" templateId="tpl-1" schema={schema} backHref="/back" />
    </NextIntlClientProvider>,
  );
}

afterEach(() => {
  cleanup();
  actions.generateConceptNoteDraft.mockReset();
});

async function clickGenerate(locale: 'tr' | 'en'): Promise<void> {
  const messages = locale === 'tr' ? trMessages : enMessages;
  fireEvent.click(screen.getByRole('button', { name: messages.ConceptNote.editor.generate }));
  await waitFor(() => expect(actions.generateConceptNoteDraft).toHaveBeenCalledTimes(1));
}

describe('ConceptNoteEditor: the save could not be confirmed (NG-698 2nd review)', () => {
  test.each(['tr', 'en'] as const)('%s: the unconfirmed sentence is shown for the AI_OUTPUT_SAVE_UNCONFIRMED digest', async (locale) => {
    actions.generateConceptNoteDraft.mockResolvedValueOnce({
      ok: false,
      code: 'UNKNOWN',
      digest: 'AI_OUTPUT_SAVE_UNCONFIRMED',
    });
    renderEditor(locale);
    await clickGenerate(locale);
    const messages = locale === 'tr' ? trMessages : enMessages;
    expect(await screen.findByText(messages.Common.aiOutputSaveUnconfirmed)).toBeTruthy();
    expect(screen.queryByText(messages.ConceptNote.editor.draftErrors.UNKNOWN)).toBeNull();
  });

  test.each(['tr', 'en'] as const)('%s: the unconfirmed sentence never says the text was not saved', async (locale) => {
    const messages = locale === 'tr' ? trMessages : enMessages;
    const unconfirmed = messages.Common.aiOutputSaveUnconfirmed;
    const notSaved = [
      messages.Common.aiOutputNotSavedRefunded,
      messages.Common.aiOutputNotSavedNotCharged,
      messages.Common.aiOutputNotSavedRefundPending,
    ];
    for (const other of notSaved) expect(unconfirmed).not.toBe(other);
    expect(unconfirmed).not.toMatch(locale === 'tr' ? /kaydedilmedi/ : /not saved/i);
  });

  test.each(['tr', 'en'] as const)('%s: a failure with no digest keeps the generic sentence', async (locale) => {
    actions.generateConceptNoteDraft.mockResolvedValueOnce({ ok: false, code: 'UNKNOWN' });
    renderEditor(locale);
    await clickGenerate(locale);
    const messages = locale === 'tr' ? trMessages : enMessages;
    expect(await screen.findByText(messages.ConceptNote.editor.draftErrors.UNKNOWN)).toBeTruthy();
  });
});
