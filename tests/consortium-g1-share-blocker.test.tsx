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
// NG-390: the screen reads the router to refresh after an NDA or a withdrawal; no app router here.
vi.mock('next/navigation', () => ({ useRouter: () => ({ refresh: () => {} }) }));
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
    criticalSeatsWithoutAgreedShare: [{ seatId: 's-r', roleKey: 'research' }],
    budgetShareRequired,
    criticalRolesWithoutNda: [],
    criticalSeatsWithoutNda: [],
    ndaRequired: false,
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
      'No agreed budget share is on file for the critical role (Research Partner).Seat 1',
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
        g1={{ ...g1(true), criticalRolesWithoutAgreedShare: null, criticalSeatsWithoutAgreedShare: null }}
        budgetShares={null}
      />,
    );

    expect(queryByTestId('consortium-g1-share-blocker')).toBeNull();
    expect(queryByTestId('consortium-g1-share-info')).toBeNull();
    // Unknown is not "met": the rule is on and the shares could not be read.
    expect(queryByTestId('consortium-g1-clear')).toBeNull();
    expect(within(getByTestId('m8-builder-seat-research')).queryByTestId('seat-share-unagreed')).toBeNull();
    // NG-401 K3-3: the unread state is said in words, not left as a silent gap.
    expect(getByTestId('consortium-g1-share-unread').textContent).toContain('Budget shares could not be read');
  });

  it('NG-401 K3-3: shares not read also shows the note with the rule off', () => {
    const { getByTestId, queryByTestId } = render(
      <ConsortiumManager
        opportunityId="o-1"
        seats={seats}
        candidates={[]}
        orgMap={{}}
        g1={{ ...g1(false), criticalRolesWithoutAgreedShare: null, criticalSeatsWithoutAgreedShare: null }}
        budgetShares={null}
      />,
    );

    expect(getByTestId('consortium-g1-share-unread').textContent).toContain('Budget shares could not be read');
    expect(queryByTestId('consortium-g1-share-info')).toBeNull();
  });

  it('NG-401 K3-3: a readable share list shows no unread note', () => {
    const { queryByTestId } = renderScreen(true);
    expect(queryByTestId('consortium-g1-share-unread')).toBeNull();
  });

  // NG-391 K2-1: two critical seats with the SAME role. Only the seat without an agreed share may
  // carry the blocker; the agreed one must not, even though its role is in the unagreed list.
  it('two seats in one role: only the seat without an agreed share carries the blocker (K2-1)', () => {
    const sameRoleSeats: ConsortiumSeat[] = [
      { id: 's-1', tenantId: 't-1', opportunityId: 'o-1', roleKey: 'industry', required: true, organizationId: 'org-1', status: 'CONFIRMED' },
      { id: 's-2', tenantId: 't-1', opportunityId: 'o-1', roleKey: 'industry', required: true, organizationId: 'org-2', status: 'CONFIRMED' },
    ];
    const sameRoleShares: BudgetShareView[] = [
      { seatId: 's-1', minCents: 5_000_000, maxCents: 8_000_000, currency: 'EUR', agreedAt: '2026-11-02T00:00:00.000Z', agreedById: 'u-1' },
      { seatId: 's-2', minCents: 6_000_000, maxCents: 9_000_000, currency: 'EUR', agreedAt: null, agreedById: null },
    ];
    const inputs: G1ConsortiumInputs = {
      ...g1(true),
      criticalSeatsCount: 2,
      criticalRolesWithoutAgreedShare: ['industry'],
      criticalSeatsWithoutAgreedShare: [{ seatId: 's-2', roleKey: 'industry' }],
    };
    const { getByTestId, getAllByTestId, queryAllByTestId } = render(
      <ConsortiumManager opportunityId="o-1" seats={sameRoleSeats} candidates={[]} orgMap={{}} g1={inputs} budgetShares={sameRoleShares} />,
    );

    // Both rows carry the same testid (the role key); they are told apart by order (s-1, then s-2).
    expect(getAllByTestId('seat-share-unagreed')).toHaveLength(1);
    const rows = getAllByTestId('m8-builder-seat-industry');
    expect(rows).toHaveLength(2);
    expect(within(rows[1] as HTMLElement).getByTestId('seat-share-unagreed')).toBeTruthy();
    expect(within(rows[0] as HTMLElement).queryByTestId('seat-share-unagreed')).toBeNull();
    // The band counts seats: one unagreed seat, one refusal line.
    expect(getByTestId('consortium-g1-share-blocker')).toBeTruthy();
    expect(queryAllByTestId('consortium-g1-share-reason')).toHaveLength(1);
    // NG-401 K3-4: the line names its seat by place among the role's seats (no org name on the map).
    expect(getAllByTestId('consortium-g1-share-seat').map((el) => el.textContent)).toEqual(['Seat 2']);
  });

  // NG-401 K3-4: with the organisation known, the seat line names the organisation.
  it('NG-401 K3-4: two unagreed seats in one role are told apart by organisation name', () => {
    const sameRoleSeats: ConsortiumSeat[] = [
      { id: 's-1', tenantId: 't-1', opportunityId: 'o-1', roleKey: 'industry', required: true, organizationId: 'org-1', status: 'CONFIRMED' },
      { id: 's-2', tenantId: 't-1', opportunityId: 'o-1', roleKey: 'industry', required: true, organizationId: 'org-2', status: 'CONFIRMED' },
    ];
    const noneAgreed: BudgetShareView[] = [
      { seatId: 's-1', minCents: 5_000_000, maxCents: 8_000_000, currency: 'EUR', agreedAt: null, agreedById: null },
      { seatId: 's-2', minCents: 6_000_000, maxCents: 9_000_000, currency: 'EUR', agreedAt: null, agreedById: null },
    ];
    const orgMap = {
      'org-1': { id: 'org-1', name: 'Alpha Universitat', shortName: 'AUNI', country: 'DE', isSme: false },
      'org-2': { id: 'org-2', name: 'Beta Ltd', shortName: null, country: 'FR', isSme: true },
    };
    const inputs: G1ConsortiumInputs = {
      ...g1(true),
      criticalRolesWithoutAgreedShare: ['industry'],
      criticalSeatsWithoutAgreedShare: [
        { seatId: 's-1', roleKey: 'industry' },
        { seatId: 's-2', roleKey: 'industry' },
      ],
    };
    const { getAllByTestId } = render(
      <ConsortiumManager opportunityId="o-1" seats={sameRoleSeats} candidates={[]} orgMap={orgMap} g1={inputs} budgetShares={noneAgreed} />,
    );

    const reasons = getAllByTestId('consortium-g1-share-reason');
    expect(reasons).toHaveLength(2);
    expect(getAllByTestId('consortium-g1-share-seat').map((el) => el.textContent)).toEqual(['Seat: AUNI', 'Seat: Beta Ltd']);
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
