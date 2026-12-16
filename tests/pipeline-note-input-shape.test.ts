import { describe, expect, it, vi } from 'vitest';

/**
 * board.tsx is a client component; importing it pulls in its server-action
 * module, which reaches next-auth and fails to resolve under vitest. Only the
 * pure updater is under test here, so the action surface is stubbed away.
 */
vi.mock('@/app/[locale]/(app)/[workspace]/pipeline/actions', () => ({
  moveOpportunityStage: vi.fn(),
  createOpportunity: vi.fn(),
  assignOpportunityOwner: vi.fn(),
  addOpportunityNote: vi.fn(),
  getOpportunityFormMembers: vi.fn(),
  getSuggestedTopics: vi.fn(),
}));

import { clearNoteText, type NoteInput } from '@/app/[locale]/(app)/[workspace]/pipeline/board';

/**
 * TASK-NG-450 — the note draft carries only its text. The author is the signed-in
 * user, set by the server, so there is no author field left to lose or to
 * re-attribute the next note with (TASK-MTVPOR2CMV1RT used to guard exactly that).
 */
describe('clearNoteText', () => {
  it('empties the draft of the card that was posted', () => {
    const prev: Record<string, NoteInput> = {
      'opp-1': { text: 'draft note' },
    };
    const next = clearNoteText(prev, 'opp-1');

    expect(next['opp-1']).toEqual({ text: '' });
  });

  it('creates an empty draft when the card had none yet', () => {
    const next = clearNoteText({}, 'opp-1');

    expect(next['opp-1']).toEqual({ text: '' });
  });

  it('leaves other cards untouched', () => {
    const prev: Record<string, NoteInput> = {
      'opp-1': { text: 'a' },
      'opp-2': { text: 'b' },
    };
    const next = clearNoteText(prev, 'opp-1');

    expect(next['opp-2']).toEqual({ text: 'b' });
  });
});
