// @vitest-environment jsdom
import React from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { NextIntlClientProvider } from 'next-intl';

import messages from '../messages/en.json';

import type { PartBSectionItem } from '@/modules/m11/types';

/**
 * NG-694 review 3, autosave holds. The autosave effect must not resend a text the server
 * refused for a reason it will repeat ('locked', 'not_found'); that hold is per section, so the
 * same text in another section still saves. A 'db_error' is transient: autosave retries it on a
 * growing delay capped at 30 s, and gives up after 6 retries (a manual save still works).
 */

vi.mock('@/modules/m11/server/actions', () => ({
  acquireSectionLock: vi.fn(async () => ({ success: true, lockedAt: new Date().toISOString() })),
  releaseSectionLock: vi.fn(async () => ({ success: true })),
  updateSectionContent: vi.fn(async () => ({ success: true, timestamp: new Date().toISOString(), wordCount: 1 })),
  addSectionComment: vi.fn(async () => ({ success: true })),
  resolveSectionComment: vi.fn(async () => ({ success: true })),
  restoreSectionRevision: vi.fn(async () => ({ success: true, content: '' })),
  updatePresenceHeartbeat: vi.fn(async () => ({ success: true })),
  generateSectionDraftAi: vi.fn(async () => 'ai draft'),
}));

const { PartBCollaborativeEditor } = await import('@/modules/m11/ui/PartBCollaborativeEditor');
const { updateSectionContent } = await import('@/modules/m11/server/actions');
const saveMock = vi.mocked(updateSectionContent);

const SECTIONS: PartBSectionItem[] = [
  {
    key: '1.1_objectives',
    partGroup: '1_EXCELLENCE',
    title: '1.1 Objectives and Ambition',
    targetPages: 6,
    maxWords: 3000,
    content: 'Objectives body',
  },
  {
    key: '1.2_methodology',
    partGroup: '1_EXCELLENCE',
    title: '1.2 Methodology',
    targetPages: 8,
    maxWords: 4000,
    content: 'Methodology body',
  },
];

function renderEditor() {
  return render(
    <NextIntlClientProvider locale="en" messages={messages}>
      <PartBCollaborativeEditor
        partId="part-1"
        opportunityTitle="HORIZON-CL5-2026-D2-01"
        tenantId="tenant-1"
        initialSections={SECTIONS}
        initialRevisions={[]}
        initialComments={[]}
      />
    </NextIntlClientProvider>
  );
}

const editor = () => screen.getByRole('textbox') as HTMLTextAreaElement;
const selectSection = (title: string) => fireEvent.click(screen.getByText(title).closest('button')!);

/** Advances fake time and flushes the save promise and the React updates it triggers. */
async function advance(ms: number) {
  await act(async () => {
    await vi.advanceTimersByTimeAsync(ms);
  });
}

describe('autosave holds a refused text per section (NG-694 review 3)', () => {
  beforeEach(() => {
    vi.useFakeTimers({ shouldAdvanceTime: false });
    saveMock.mockReset();
    saveMock.mockResolvedValue({ success: true, timestamp: '', wordCount: 1 });
  });

  afterEach(() => {
    cleanup();
    vi.useRealTimers();
  });

  it('a lock refusal parks that section until an edit; the same text in another section still saves', async () => {
    saveMock.mockResolvedValueOnce({ success: false, reason: 'locked', lockedBy: 'Bora Test' });
    renderEditor();

    fireEvent.change(editor(), { target: { value: 'SAME TEXT' } });
    await advance(2500);

    expect(saveMock).toHaveBeenCalledTimes(1);
    expect(screen.getByRole('alert').textContent).toContain('Bora Test');
    expect(editor().value).toBe('SAME TEXT');

    // Parked: no resend of the refused text, however long the user waits.
    await advance(60_000);
    expect(saveMock).toHaveBeenCalledTimes(1);

    // The other section holds its own state: the identical text is saved there.
    selectSection('1.2 Methodology');
    fireEvent.change(editor(), { target: { value: 'SAME TEXT' } });
    await advance(2500);

    expect(saveMock).toHaveBeenCalledTimes(2);
    expect(saveMock.mock.calls[1]?.[0]).toBe('part-1');
    expect(saveMock.mock.calls[1]?.[1]).toBe('1.2_methodology');
    expect(saveMock.mock.calls[1]?.[2]).toBe('SAME TEXT');
  });

  it('a database error is retried on a growing delay and then succeeds', async () => {
    saveMock.mockResolvedValueOnce({ success: false, reason: 'db_error' });
    saveMock.mockResolvedValueOnce({ success: false, reason: 'db_error' });
    renderEditor();

    fireEvent.change(editor(), { target: { value: 'RETRY' } });
    await advance(2500); // first attempt, fails
    expect(saveMock).toHaveBeenCalledTimes(1);

    await advance(4999); // retry 1 waits 5 s
    expect(saveMock).toHaveBeenCalledTimes(1);
    await advance(1); // retry 1 at 7.5 s, fails
    expect(saveMock).toHaveBeenCalledTimes(2);

    await advance(9999); // retry 2 waits 10 s
    expect(saveMock).toHaveBeenCalledTimes(2);
    await advance(1); // retry 2 at 17.5 s succeeds
    expect(saveMock).toHaveBeenCalledTimes(3);

    // Saved: no further autosave for the same text.
    await advance(120_000);
    expect(saveMock).toHaveBeenCalledTimes(3);
  });

  it('gives up on a text after 6 retries; the delay is capped at 30 s', async () => {
    saveMock.mockResolvedValue({ success: false, reason: 'db_error' });
    renderEditor();

    fireEvent.change(editor(), { target: { value: 'NEVER SAVED' } });
    // Attempts land at 2.5 s, 7.5 s, 17.5 s, 37.5 s (wait 30 s, not 40 s), 67.5 s, 97.5 s, 127.5 s.
    // The window is advanced to each attempt in turn: the retry timer is armed when React flushes
    // the failed save's re-render, which happens at the attempt, not inside a longer window.
    await advance(2_500);
    await advance(5_000);
    await advance(10_000);
    expect(saveMock).toHaveBeenCalledTimes(3);
    await advance(20_000);
    expect(saveMock).toHaveBeenCalledTimes(4);
    await advance(29_999);
    expect(saveMock).toHaveBeenCalledTimes(4);
    await advance(1);
    expect(saveMock).toHaveBeenCalledTimes(5);
    await advance(30_000);
    expect(saveMock).toHaveBeenCalledTimes(6);
    await advance(30_000);
    expect(saveMock).toHaveBeenCalledTimes(7);

    // Parked after the 7th failure: autosave stops for this text.
    await advance(600_000);
    expect(saveMock).toHaveBeenCalledTimes(7);
  });
});
