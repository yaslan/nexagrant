// @vitest-environment jsdom
import React from 'react';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { NextIntlClientProvider } from 'next-intl';

import trMessages from '../messages/tr.json';
import enMessages from '../messages/en.json';

/**
 * NG-700 correction: a refused create is shown INSIDE the open create form (role=alert, next to the
 * submit button), not as a board toast. The toast sits behind the <dialog>'s backdrop, so a refusal
 * was not readable while the form was open.
 *
 * Three refusals, each on its own:
 *  - a closed call (CALL_CLOSED): "Bu çağrı kapandı." — nothing was written;
 *  - a database outage (DATABASE_UNAVAILABLE): its own sentence, NOT the "no permission" refusal;
 *  - any other refusal (e.g. WORKSPACE_NOT_FOUND): the generic refusal sentence.
 * A success keeps its toast.
 */

vi.mock('../src/app/[locale]/(app)/[workspace]/pipeline/actions', () => ({
  moveOpportunityStage: vi.fn(),
  createOpportunity: vi.fn(),
  assignOpportunityOwner: vi.fn(),
  addOpportunityNote: vi.fn(),
  getOpportunityFormMembers: vi.fn(async () => ({ success: true, members: [], currentMember: null })),
  getSuggestedTopics: vi.fn(async () => ({ success: true, topics: [] })),
}));

import { createOpportunity } from '../src/app/[locale]/(app)/[workspace]/pipeline/actions';
import KanbanBoard from '../src/app/[locale]/(app)/[workspace]/pipeline/board';

// jsdom has no <dialog> support: the board opens its form with showModal() and closes it with close().
beforeEach(() => {
  const proto = HTMLDialogElement.prototype as unknown as { showModal?: () => void; close?: () => void };
  proto.showModal = function (this: HTMLDialogElement) {
    this.open = true;
  };
  proto.close = function (this: HTMLDialogElement) {
    this.open = false;
  };
});

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

function renderBoard(locale: 'tr' | 'en') {
  const messages = locale === 'tr' ? trMessages : enMessages;
  render(
    <NextIntlClientProvider locale={locale} messages={messages}>
      <KanbanBoard opportunities={[]} workspace="ng700-e2e" locale={locale} />
    </NextIntlClientProvider>
  );
  return messages;
}

async function submitCreate(locale: 'tr' | 'en') {
  const messages = renderBoard(locale);
  fireEvent.click(screen.getByTestId('pipeline-add-G0'));
  fireEvent.change(screen.getByTestId('pipeline-create-title'), { target: { value: 'NG-700 kapanmış çağrı' } });
  const form = screen.getByTestId('pipeline-create-form');
  fireEvent.click(within(form).getByRole('button', { name: messages.pipeline.board.create }));
  return { messages, form };
}

describe('NG-700 create refusal shows inside the form, not as a toast', () => {
  test('a closed call: the closed-call sentence is in the form alert, no toast', async () => {
    for (const locale of ['tr', 'en'] as const) {
      vi.mocked(createOpportunity).mockResolvedValueOnce({ success: false, error: 'CALL_CLOSED' } as never);
      const { messages, form } = await submitCreate(locale);

      const alert = await within(form).findByRole('alert');
      expect(alert.textContent).toContain(messages.pipeline.createClosedCall);
      expect(screen.queryByTestId('pipeline-toast')).toBeNull();
      cleanup();
    }
  });

  test('a database outage: its own sentence, not the permission refusal', async () => {
    for (const locale of ['tr', 'en'] as const) {
      vi.mocked(createOpportunity).mockResolvedValueOnce({ success: false, error: 'DATABASE_UNAVAILABLE' } as never);
      const { messages, form } = await submitCreate(locale);

      const alert = await within(form).findByRole('alert');
      expect(alert.textContent).toContain(messages.pipeline.createDatabaseUnavailable);
      expect(alert.textContent).not.toContain(messages.pipeline.createRefused);
      expect(alert.textContent).not.toContain(messages.pipeline.createClosedCall);
      expect(screen.queryByTestId('pipeline-toast')).toBeNull();
      cleanup();
    }
  });

  test('another refusal keeps the generic refusal sentence in the form', async () => {
    vi.mocked(createOpportunity).mockResolvedValueOnce({ success: false, error: 'WORKSPACE_NOT_FOUND' } as never);
    const { messages, form } = await submitCreate('tr');

    const alert = await within(form).findByRole('alert');
    expect(alert.textContent).toContain(messages.pipeline.createRefused);
    expect(screen.queryByTestId('pipeline-toast')).toBeNull();
  });

  test('the message clears when the form is cancelled and reopened', async () => {
    vi.mocked(createOpportunity).mockResolvedValueOnce({ success: false, error: 'CALL_CLOSED' } as never);
    const { messages, form } = await submitCreate('tr');
    await within(form).findByRole('alert');

    fireEvent.click(within(form).getByRole('button', { name: messages.pipeline.board.cancel }));
    fireEvent.click(screen.getByTestId('pipeline-add-G0'));

    await waitFor(() => expect(screen.queryByText(messages.pipeline.createClosedCall)).toBeNull());
    expect(screen.queryByTestId('pipeline-create-error')).toBeNull();
  });
});
