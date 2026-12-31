// @vitest-environment jsdom
import React from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { NextIntlClientProvider } from 'next-intl';

import messages from '../messages/en.json';

import type { PartBSectionItem } from '@/modules/m11/types';

vi.mock('@/modules/m11/server/actions', () => ({
  acquireSectionLock: vi.fn(async () => ({ success: true })),
  releaseSectionLock: vi.fn(async () => ({ success: true })),
  updateSectionContent: vi.fn(async () => ({ success: true })),
  addSectionComment: vi.fn(async () => ({ success: true })),
  resolveSectionComment: vi.fn(async () => ({ success: true })),
  restoreSectionRevision: vi.fn(async () => ({ success: true })),
  updatePresenceHeartbeat: vi.fn(async () => []),
  generateSectionDraftAi: vi.fn(async () => 'ai draft'),
}));

const { PartBCollaborativeEditor } = await import('@/modules/m11/ui/PartBCollaborativeEditor');
const { acquireSectionLock } = await import('@/modules/m11/server/actions');

/**
 * NG-675: the section lock used to be clickable before `/api/auth/session` answered. The click
 * then stored the lock under an empty user id, and the button stayed on "Lock Section" once the
 * identity arrived. The button is disabled until the identity is known, and the handler refuses
 * to send a request without one. These tests pin both halves of that.
 */
const SECTIONS: PartBSectionItem[] = [
  {
    key: '1.1_objectives',
    partGroup: '1_EXCELLENCE',
    title: '1.1 Objectives and Ambition',
    targetPages: 6,
    maxWords: 3000,
    content: 'Objectives body',
  },
];

const t = messages.PartBEditor;

function sessionResponse(body: unknown): Response {
  return { ok: true, json: async () => body } as unknown as Response;
}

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

const lockButton = () => screen.getByRole('button', { name: t.acquireLock }) as HTMLButtonElement;

describe('PartBCollaborativeEditor section lock waits for the identity', () => {
  let resolveSession: (body: unknown) => void;
  let rejectSession: (err: unknown) => void;

  beforeEach(() => {
    vi.mocked(acquireSectionLock).mockClear();
    // Hold the session lookup open: the identity is unknown until a test resolves it.
    vi.stubGlobal(
      'fetch',
      vi.fn(
        () =>
          new Promise<Response>((resolve, reject) => {
            resolveSession = (body) => resolve(sessionResponse(body));
            rejectSession = reject;
          })
      )
    );
  });

  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
  });

  it('keeps the lock button disabled and sends nothing while the identity is unknown', () => {
    renderEditor();

    expect(lockButton().disabled).toBe(true);
    fireEvent.click(lockButton());

    expect(acquireSectionLock).not.toHaveBeenCalled();
  });

  it('keeps the lock button disabled when the session lookup fails', async () => {
    renderEditor();

    await act(async () => rejectSession(new Error('network down')));

    expect(lockButton().disabled).toBe(true);
    fireEvent.click(lockButton());
    expect(acquireSectionLock).not.toHaveBeenCalled();
  });

  it('enables the button once the identity arrives, and locks under that identity', async () => {
    renderEditor();

    await act(async () =>
      resolveSession({ user: { id: 'usr-42', name: 'Ada Lovelace', email: 'ada@example.test' } })
    );
    expect(lockButton().disabled).toBe(false);

    await act(async () => {
      fireEvent.click(lockButton());
    });

    expect(acquireSectionLock).toHaveBeenCalledTimes(1);
    // NG-694: the owner is the server's session user. The browser sends no identity, only the
    // section and the (empty) org label, so the call cannot name a different owner.
    expect(vi.mocked(acquireSectionLock).mock.calls[0]).toEqual(['part-1', '1.1_objectives', '']);
    expect(screen.getByRole('button', { name: t.releaseLock })).toBeTruthy();
  });
});
