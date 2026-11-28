// @vitest-environment jsdom
/**
 * NG-391 (NG-33 R-2) — the G1 budget-share condition on the consortium screen.
 *
 * The rule is a code constant (`requireAgreedBudgetShareForCriticalSeats`, off by default), so the
 * e2e spec only ever sees the "information" branch. This renders the screen with the inputs
 * `loadG1ConsortiumInputs` gives in both settings: with the rule on, the band names the gate's own
 * refusal (`G1_NO_AGREED_BUDGET_SHARE` through `useGateReasonText`) and the seat chip blocks; with it
 * off, the same seat is information. The row also says whether its share is agreed or only proposed.
 */
import React from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, render, within } from '@testing-library/react';
import type { G1ConsortiumInputs } from '@/lib/gates/g1-consortium';
import type { BudgetShareView } from '@/lib/gates/readiness-records';

// The screen's strings come from the real English catalog, as in the other component tests here.
vi.mock('next-intl', async () => {
  const en = (await import('../messages/en.json')).default as unknown as Record<string, unknown>;
  const lookup = (ns: string, key: string): string | undefined => {
    let node: unknown = en[ns];
    for (const part of key.split('.')) node = (node as Record<string, unknown> | undefined)?.[part];
    return typeof node === 'string' ? node : undefined;
  };
  const fill = (text: string, values?: Record<string, unknown>) =>
    values ? text.replace(/\{(\w+)\}/g, (m, k: string) => (k in values ? String(values[k]) : m)) : text;
  const translator = (ns: string) =>
    Object.assign((key: string, values?: Record<string, unknown>) => fill(lookup(ns, key) ?? key, values), {
      has: (key: string) => lookup(ns, key) !== undefined,
    });
  return {
    useTranslations: translator,
    useLocale: () => 'en',
    useFormatter: () => ({ number: (n: number) => String(n) }),
  };
});
vi.mock('@/lib/hooks/use-action-error-text', () => ({ useActionErrorText: () => () => null }));
vi.mock('@/app/[locale]/(app)/[workspace]/pipeline/[id]/consortium/actions', () => ({
  addSeat: vi.fn(),
  findCandidates: vi.fn(),
  assignSeat: vi.fn(),
  confirmSeat: vi.fn(),
  getConflicts: vi.fn(),
}));

import ConsortiumManager, { type ConsortiumSeat } from '@/app/[locale]/(app)/[workspace]/pipeline/[id]/consortium/manager';

afterEach(cleanup);

// Two critical seats: research has a share that is only proposed, industry an agreed one.
const seats: ConsortiumSeat[] = [
  { id: 's-r', tenantId: 't-1', opportunityId: 'o-1', roleKey: 'research', required: true, organizationId: 'org-1', status: 'CONFIRMED' },
  { id: 's-i', tenantId: 't-1', opportunityId: 'o-1', roleKey: 'industry', required: true, organizationId: 'org-2', status: 'CONFIRMED' },
];
const shares: BudgetShareView[] = [
  { seatId: 's-r', minCents: 10_000_000, maxCents: 20_000_000, currency: 'EUR', agreedAt: null, agreedById: null },
  { seatId: 's-i', minCents: 5_000_000, maxCents: 8_000_000, currency: 'EUR', agreedAt: '2026-11-02T00:00:00.000Z', agreedById: 'u-1' },
];

function g1(budgetShareRequired: boolean): G1ConsortiumInputs {
  return {
    criticalSeatsCount: 2,
    unfilledCriticalRoles: [],
    criticalRolesWithoutBackup: [],
    criticalRolesWithoutLoi: [],
    letterOfIntentRequired: false,
    criticalRolesWithoutAgreedShare: ['research'],
    budgetShareRequired,
    seats: [],
  };
}

function renderScreen(budgetShareRequired: boolean) {
  return render(
    <ConsortiumManager opportunityId="o-1" seats={seats} candidates={[]} orgMap={{}} g1={g1(budgetShareRequired)} budgetShares={shares} />,
  );
}

describe('consortium screen — agreed budget share (NG-391)', () => {
  it('rule on: the band gives the G1 reason, the seat chip blocks, and the band is not "clear"', () => {
    const { queryByTestId, getByTestId, getAllByTestId } = renderScreen(true);

    expect(getByTestId('consortium-g1-share-blocker')).toBeTruthy();
    expect(queryByTestId('consortium-g1-share-info')).toBeNull();
    expect(queryByTestId('consortium-g1-clear')).toBeNull();
    expect(getAllByTestId('consortium-g1-share-reason').map((li) => li.textContent)).toEqual([
      'No agreed budget share is on file for the critical role (Research Partner).',
    ]);

    const research = within(getByTestId('m8-builder-seat-research'));
    expect(research.getByTestId('seat-share-unagreed').getAttribute('data-blocking')).toBe('true');
    expect(research.getByTestId('seat-share-unagreed').textContent).toBe('Share not agreed: blocks G1');
    expect(within(getByTestId('m8-builder-seat-industry')).queryByTestId('seat-share-unagreed')).toBeNull();
  });

  it('rule off: the same seat is information, and the band stays clear', () => {
    const { queryByTestId, getByTestId } = renderScreen(false);

    expect(queryByTestId('consortium-g1-share-blocker')).toBeNull();
    expect(getByTestId('consortium-g1-share-info')).toBeTruthy();
    expect(getByTestId('consortium-g1-clear')).toBeTruthy();

    const research = within(getByTestId('m8-builder-seat-research'));
    expect(research.getByTestId('seat-share-unagreed').getAttribute('data-blocking')).toBe('false');
  });

  it('shares not read (null): no share notice or chip; with the rule on the band is not called clear', () => {
    const { queryByTestId, getByTestId } = render(
      <ConsortiumManager
        opportunityId="o-1"
        seats={seats}
        candidates={[]}
        orgMap={{}}
        g1={{ ...g1(true), criticalRolesWithoutAgreedShare: null }}
        budgetShares={null}
      />,
    );

    expect(queryByTestId('consortium-g1-share-blocker')).toBeNull();
    expect(queryByTestId('consortium-g1-share-info')).toBeNull();
    // Unknown is not "met": the rule is on and the shares could not be read.
    expect(queryByTestId('consortium-g1-clear')).toBeNull();
    expect(within(getByTestId('m8-builder-seat-research')).queryByTestId('seat-share-unagreed')).toBeNull();
  });

  it('each row says whether its share is agreed or only proposed', () => {
    const { getByTestId } = renderScreen(false);

    const proposed = within(getByTestId('m8-builder-seat-research')).getByTestId('seat-budget-agreement');
    expect(proposed.getAttribute('data-agreed')).toBe('false');
    expect(proposed.textContent).toBe('Proposed');
    const agreed = within(getByTestId('m8-builder-seat-industry')).getByTestId('seat-budget-agreement');
    expect(agreed.getAttribute('data-agreed')).toBe('true');
    expect(agreed.textContent).toBe('Agreed');
  });
});
