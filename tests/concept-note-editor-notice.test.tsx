// @vitest-environment jsdom
import React from 'react';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { NextIntlClientProvider } from 'next-intl';

import trMessages from '../messages/tr.json';
import enMessages from '../messages/en.json';
import { PILOT_EXPIRED_DIGEST } from '@/lib/pilot-expired';

const actions = vi.hoisted(() => ({
  generateConceptNoteDraft: vi.fn(),
  saveConceptNote: vi.fn(),
  exportToDocx: vi.fn(),
}));
vi.mock('@/modules/m2/server/actions', () => actions);

import ConceptNoteEditor from '@/modules/m2/ui/ConceptNoteEditor';

/**
 * TASK-MVBE4DG89QJMS (FO-11) — the M2 editor reported every result with
 * `alert()`, in fixed English, on a Turkish screen. The result is now an
 * in-page band (`role="status"` for success, `role="alert"` for failure) in
 * the viewer's language, and no browser dialog opens.
 */

const schema = [{ key: 'summary', labelKey: 'Executive Summary', maxWords: 500 }];

function renderEditor(
  locale: 'tr' | 'en',
  noteId?: string,
  editorSchema: { key: string; labelKey: string; maxWords: number }[] = schema
) {
  const messages = locale === 'tr' ? trMessages : enMessages;
  return render(
    <NextIntlClientProvider locale={locale} messages={messages}>
      <ConceptNoteEditor
        opportunityId="opp-1"
        templateId="tpl-1"
        schema={editorSchema}
        noteId={noteId}
        backHref="/tr/default/pipeline/opp-1"
      />
    </NextIntlClientProvider>
  );
}

let alertSpy: ReturnType<typeof vi.fn>;

beforeEach(() => {
  alertSpy = vi.fn();
  vi.stubGlobal('alert', alertSpy);
  Object.values(actions).forEach((fn) => fn.mockReset());
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe('ConceptNoteEditor — result band instead of alert()', () => {
  test('Turkish chrome: title, section label, word counter, generate button', () => {
    renderEditor('tr');
    const t = trMessages.ConceptNote.editor;
    expect(screen.getByRole('heading', { name: t.title })).toBeTruthy();
    expect(screen.getByText('Executive Summary (en fazla 500 kelime)')).toBeTruthy();
    expect(screen.getByText('Kelime: 0 / 500')).toBeTruthy();
    expect(screen.getByRole('button', { name: t.generate })).toBeTruthy();
    expect(screen.queryByText(/Concept Note Editor|AI Generate Draft|Words:/)).toBeNull();
  });

  test('a generated draft shows a status band, no dialog', async () => {
    actions.generateConceptNoteDraft.mockResolvedValue({
      ok: true,
      missingSections: [],
      noteId: 'note-1',
      content: { summary: 'x' },
      grounded: true,
      groundedSections: { summary: true },
      needsReview: { summary: false },
    });
    renderEditor('tr');
    fireEvent.click(screen.getByRole('button', { name: trMessages.ConceptNote.editor.generate }));

    const band = await screen.findByRole('status');
    expect(band.textContent).toBe(trMessages.ConceptNote.editor.generated);
    expect(alertSpy).not.toHaveBeenCalled();
  });

  // B1: a draft with no background documents says its figures need checking.
  test('a draft without background documents shows the ungrounded warning', async () => {
    actions.generateConceptNoteDraft.mockResolvedValue({
      ok: true,
      missingSections: [],
      noteId: 'note-1',
      content: { summary: 'x' },
      grounded: false,
      groundedSections: { summary: false },
      needsReview: { summary: false },
    });
    renderEditor('tr');
    fireEvent.click(screen.getByRole('button', { name: trMessages.ConceptNote.editor.generate }));

    const band = await screen.findByRole('status');
    expect(band.textContent).toBe(trMessages.ConceptNote.editor.generatedUngrounded);
  });

  // NG-456 Bulgu 2: "some sections had no source" is a different warning from "none had one".
  test('a draft where only some sections had background documents says so, not that none did', async () => {
    actions.generateConceptNoteDraft.mockResolvedValue({
      ok: true,
      missingSections: [],
      noteId: 'note-1',
      content: { summary: 'x', impact: 'y' },
      grounded: true,
      groundedSections: { summary: true, impact: false },
      needsReview: { summary: false, impact: false },
    });
    renderEditor('tr');
    fireEvent.click(screen.getByRole('button', { name: trMessages.ConceptNote.editor.generate }));

    const band = await screen.findByRole('status');
    expect(band.textContent).toBe(trMessages.ConceptNote.editor.generatedPartlyUngrounded);
    expect(band.textContent).not.toBe(trMessages.ConceptNote.editor.generatedUngrounded);
  });

  // NG-456 B1: a section without background text that came back with a figure is marked in the editor.
  test('a section the scan flagged is marked in the editor, in the viewer language', async () => {
    actions.generateConceptNoteDraft.mockResolvedValue({
      ok: true,
      missingSections: [],
      noteId: 'note-1',
      content: { summary: 'Three partners will deliver 35%.' },
      grounded: false,
      groundedSections: { summary: false },
      needsReview: { summary: true },
    });
    renderEditor('en');
    expect(screen.queryByTestId('needs-review')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: enMessages.ConceptNote.editor.generate }));

    await screen.findByRole('status');
    const marker = screen.getByTestId('needs-review');
    expect(marker.textContent).toContain(enMessages.ConceptNote.editor.sectionNeedsReview);
  });

  test.each([
    ['tr', trMessages.ConceptNote.editor.generate],
    ['en', enMessages.ConceptNote.editor.generate],
  ] as const)('a template section without a word limit is named in the band (%s)', async (locale, button) => {
    // NG-456: answered by the action, not thrown — the section key still arrives.
    actions.generateConceptNoteDraft.mockResolvedValue({ ok: false, code: 'INVALID_SECTION', section: 'summary' });
    renderEditor(locale);
    fireEvent.click(screen.getByRole('button', { name: button }));

    const band = await screen.findByRole('alert');
    expect(band.textContent).toContain('"Executive Summary"');
    expect(band.textContent).not.toContain('withheld');
  });

  test('a partial draft is an alert that names the sections not written and why (NG-466 Ö1)', async () => {
    actions.generateConceptNoteDraft.mockResolvedValue({
      ok: true,
      noteId: 'note-1',
      content: { summary: 'x', impact: '' },
      grounded: false,
      groundedSections: { summary: false, impact: false },
      needsReview: { summary: false, impact: false },
      missingSections: ['impact'],
      partialReason: 'INSUFFICIENT_CREDITS',
    });
    renderEditor('en', undefined, [
      { key: 'summary', labelKey: 'Executive Summary', maxWords: 500 },
      { key: 'impact', labelKey: 'Impact', maxWords: 500 },
    ]);
    fireEvent.click(screen.getByRole('button', { name: enMessages.ConceptNote.editor.generate }));

    const band = await screen.findByRole('alert');
    expect(band.textContent).toContain(enMessages.ConceptNote.editor.partialDraft.replace('{sections}', 'Impact'));
    expect(band.textContent).toContain(enMessages.ConceptNote.editor.draftErrors.INSUFFICIENT_CREDITS);
    expect(screen.queryByRole('status')).toBeNull();
  });

  test('a section key missing from the schema is shown raw, and the editor does not crash', async () => {
    actions.generateConceptNoteDraft.mockResolvedValue({ ok: false, code: 'INVALID_SECTION', section: 'ghostKey' });
    renderEditor('en');
    fireEvent.click(screen.getByRole('button', { name: enMessages.ConceptNote.editor.generate }));

    const band = await screen.findByRole('alert');
    expect(band.textContent).toContain('"ghostKey"');
    expect(screen.getByRole('button', { name: enMessages.ConceptNote.editor.generate })).toBeTruthy();
  });

  test('an empty labelKey falls back to the section key in the band', async () => {
    actions.generateConceptNoteDraft.mockResolvedValue({ ok: false, code: 'INVALID_SECTION', section: 'summary' });
    renderEditor('en', undefined, [{ key: 'summary', labelKey: '', maxWords: 500 }]);
    fireEvent.click(screen.getByRole('button', { name: enMessages.ConceptNote.editor.generate }));

    const band = await screen.findByRole('alert');
    expect(band.textContent).toContain('"summary"');
    expect(band.textContent).not.toContain('""');
  });

  test('saving an existing note shows a status band, no dialog', async () => {
    actions.saveConceptNote.mockResolvedValue({ ok: true, noteId: 'note-1' });
    renderEditor('en', 'note-1');
    fireEvent.click(screen.getByRole('button', { name: enMessages.ConceptNote.editor.save }));

    const band = await screen.findByRole('status');
    expect(band.textContent).toBe(enMessages.ConceptNote.editor.saved);
    expect(actions.saveConceptNote).toHaveBeenCalledWith({
      noteId: 'note-1',
      opportunityId: 'opp-1',
      templateId: 'tpl-1',
      content: {},
    });
    expect(alertSpy).not.toHaveBeenCalled();
  });

  test('an export refused for an ended pilot says so, like generate and save', async () => {
    actions.exportToDocx.mockRejectedValue(Object.assign(new Error('x'), { digest: PILOT_EXPIRED_DIGEST }));
    renderEditor('tr', 'note-1');
    fireEvent.click(screen.getByRole('button', { name: trMessages.ConceptNote.editor.export }));

    const band = await screen.findByRole('alert');
    expect(band.textContent).toBe(trMessages.Common.pilotExpired);
  });

  test('any other export failure keeps the "action failed" text', async () => {
    actions.exportToDocx.mockRejectedValue(new Error('docx broke'));
    renderEditor('en', 'note-1');
    fireEvent.click(screen.getByRole('button', { name: enMessages.ConceptNote.editor.export }));

    const band = await screen.findByRole('alert');
    expect(band.textContent).toBe('Action failed: docx broke');
  });
});

/**
 * TASK-MVE19AQ06FF6J (FO-93) — the counter split on a literal "\s" instead of
 * whitespace, so four words read as "1".
 */
describe('ConceptNoteEditor — word counter', () => {
  const typeInto = (value: string) =>
    fireEvent.change(screen.getByRole('textbox'), { target: { value } });

  test('counts whitespace-separated words', () => {
    renderEditor('tr');
    typeInto('dört kelimelik bir metin');
    expect(screen.getByText('Kelime: 4 / 500')).toBeTruthy();
  });

  test('tabs, newlines and repeated spaces separate words too', () => {
    renderEditor('en');
    typeInto('  one\ttwo\n\nthree    four five  ');
    expect(screen.getByText('Words: 5 / 500')).toBeTruthy();
  });

  test('empty or blank text counts 0', () => {
    renderEditor('en');
    typeInto('   \n ');
    expect(screen.getByText('Words: 0 / 500')).toBeTruthy();
    typeInto('');
    expect(screen.getByText('Words: 0 / 500')).toBeTruthy();
  });
});

/**
 * NG-456 — the 6 December live test: "YZ ile Taslak Üret" printed
 * "İşlem başarısız: Minified React error #441", a successful draft left the
 * three sections empty, Save appeared only after a draft, and there was no way
 * back to the opportunity.
 */
describe('ConceptNoteEditor — NG-456 draft, save and way back', () => {
  const three = [
    { key: 'summary', labelKey: 'Executive Summary', maxWords: 500 },
    { key: 'objectives', labelKey: 'Objectives', maxWords: 1000 },
    { key: 'impact', labelKey: 'Expected Impact', maxWords: 1000 },
  ];
  const tr = trMessages.ConceptNote.editor;
  const en = enMessages.ConceptNote.editor;

  test('a successful draft fills all three sections without a reload', async () => {
    actions.generateConceptNoteDraft.mockResolvedValue({
      ok: true,
      missingSections: [],
      noteId: 'note-9',
      content: { summary: 'Özet metni', objectives: 'Hedef metni', impact: 'Etki metni' },
      grounded: false,
      groundedSections: { summary: false, objectives: false, impact: false },
      needsReview: { summary: false, objectives: false, impact: false },
    });
    renderEditor('tr', undefined, three);
    fireEvent.click(screen.getByRole('button', { name: tr.generate }));

    await screen.findByRole('status');
    const boxes = screen.getAllByRole('textbox') as HTMLTextAreaElement[];
    expect(boxes.map((b) => b.value)).toEqual(['Özet metni', 'Hedef metni', 'Etki metni']);
    expect(screen.getByRole('button', { name: tr.export })).toBeTruthy();
  });

  test.each([
    ['AI_NOT_CONFIGURED', tr.draftErrors.AI_NOT_CONFIGURED],
    ['INSUFFICIENT_CREDITS', tr.draftErrors.INSUFFICIENT_CREDITS],
    ['PLAN_LIMIT', tr.draftErrors.PLAN_LIMIT],
    ['RETRIEVAL_FAILED', tr.draftErrors.RETRIEVAL_FAILED],
    ['NOT_FOUND', tr.draftErrors.NOT_FOUND],
    ['UNKNOWN', tr.draftErrors.UNKNOWN],
  ])('a failed draft (%s) shows its Turkish sentence', async (code, sentence) => {
    actions.generateConceptNoteDraft.mockResolvedValue({ ok: false, code });
    renderEditor('tr', undefined, three);
    fireEvent.click(screen.getByRole('button', { name: tr.generate }));

    const band = await screen.findByRole('alert');
    expect(band.textContent).toBe(sentence);
    expect(band.textContent).not.toMatch(/React error|#441|İşlem başarısız/);
  });

  test('a known refusal digest in the answer gets the shared sentence', async () => {
    actions.generateConceptNoteDraft.mockResolvedValue({ ok: false, code: 'UNKNOWN', digest: PILOT_EXPIRED_DIGEST });
    renderEditor('tr', undefined, three);
    fireEvent.click(screen.getByRole('button', { name: tr.generate }));

    expect((await screen.findByRole('alert')).textContent).toBe(trMessages.Common.pilotExpired);
  });

  test('a thrown error is never printed raw (production shows it as React error #441)', async () => {
    actions.generateConceptNoteDraft.mockRejectedValue(new Error('Minified React error #441'));
    renderEditor('tr', undefined, three);
    fireEvent.click(screen.getByRole('button', { name: tr.generate }));

    const band = await screen.findByRole('alert');
    expect(band.textContent).toBe(tr.draftErrors.UNKNOWN);
  });

  test('Save is visible before any note exists and creates one', async () => {
    actions.saveConceptNote.mockResolvedValue({ ok: true, noteId: 'note-new' });
    renderEditor('en', undefined, three);
    expect(screen.queryByRole('button', { name: en.export })).toBeNull();

    fireEvent.change(screen.getAllByRole('textbox')[0]!, { target: { value: 'typed by hand' } });
    fireEvent.click(screen.getByRole('button', { name: en.save }));

    expect((await screen.findByRole('status')).textContent).toBe(en.saved);
    expect(actions.saveConceptNote).toHaveBeenCalledWith({
      noteId: undefined,
      opportunityId: 'opp-1',
      templateId: 'tpl-1',
      content: { summary: 'typed by hand' },
    });
    // the note now exists: export is offered, and the next save updates it
    expect(screen.getByRole('button', { name: en.export })).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: en.save }));
    await vi.waitFor(() => expect(actions.saveConceptNote).toHaveBeenCalledTimes(2));
    expect(actions.saveConceptNote.mock.calls[1]?.[0]).toMatchObject({ noteId: 'note-new' });
  });

  test('a refused save says why in the viewer language', async () => {
    actions.saveConceptNote.mockResolvedValue({ ok: false, code: 'NOT_FOUND' });
    renderEditor('tr', undefined, three);
    fireEvent.click(screen.getByRole('button', { name: tr.save }));

    expect((await screen.findByRole('alert')).textContent).toBe(tr.saveErrors.NOT_FOUND);
  });

  // NG-456 O2: the template of an existing note is no longer usable. The code stays
  // NOT_FOUND; the editor shows a message that names the template and says nothing was saved.
  test.each([
    ['tr', trMessages],
    ['en', enMessages],
  ] as const)('a note whose template is unavailable says nothing was saved (%s)', async (locale, messages) => {
    actions.saveConceptNote.mockResolvedValue({ ok: false, code: 'NOT_FOUND', reason: 'TEMPLATE' });
    renderEditor(locale, 'note-existing', three);
    fireEvent.click(screen.getByRole('button', { name: messages.ConceptNote.editor.save }));

    const alert = await screen.findByRole('alert');
    expect(alert.textContent).toBe(messages.ConceptNote.editor.saveErrors.templateUnavailable);
    expect(alert.textContent).not.toBe(messages.ConceptNote.editor.saveErrors.NOT_FOUND);
  });

  test('a link leads back to the opportunity', () => {
    renderEditor('tr', undefined, three);
    const link = screen.getByRole('link', { name: tr.backToOpportunity });
    expect(link.getAttribute('href')).toBe('/tr/default/pipeline/opp-1');
  });
});
