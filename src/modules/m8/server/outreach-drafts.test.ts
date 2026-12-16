import { describe, expect, it, vi } from 'vitest';
import type { TenantTx } from '@/lib/db';
import {
  closedSeriesIds,
  groupDraftedStepsBySeat,
  loadDraftedOutreachSteps,
  visibleDraftedSteps,
  type DraftedOutreachStep,
  type DraftSeat,
  type SeriesStepState,
} from './outreach-drafts';

const NO_CLOSED = new Set<string>();

const seat = (over: Partial<DraftSeat> = {}): DraftSeat => ({
  id: 'seat-a',
  status: 'INVITED',
  organizationId: 'org-1',
  ...over,
});

const step = (over: Partial<DraftedOutreachStep>): DraftedOutreachStep => ({
  id: 'st-1',
  seatId: 'seat-a',
  seriesId: 'series-1',
  organizationId: 'org-1',
  day: 1,
  dueAt: new Date('2026-12-01T09:00:00Z'),
  status: 'DRAFTED',
  ...over,
});

describe('groupDraftedStepsBySeat (NG-422 K2-3)', () => {
  it('keeps only DRAFTED steps, so a PENDING, SENT or CANCELLED step never reads as a draft', () => {
    const grouped = groupDraftedStepsBySeat([
      step({ id: 'a', status: 'DRAFTED' }),
      step({ id: 'b', status: 'PENDING', day: 5 }),
      step({ id: 'c', status: 'SENT', day: 10 }),
      step({ id: 'd', status: 'CANCELLED', day: 5 }),
    ]);
    expect(grouped['seat-a']?.map((s) => s.id)).toEqual(['a']);
  });

  it('groups by seat and keeps the order it was given (earliest first, from the query)', () => {
    const grouped = groupDraftedStepsBySeat([
      step({ id: 'a1', seatId: 'seat-a', day: 1 }),
      step({ id: 'b1', seatId: 'seat-b', day: 1 }),
      step({ id: 'a5', seatId: 'seat-a', day: 5 }),
    ]);
    expect(Object.keys(grouped).sort()).toEqual(['seat-a', 'seat-b']);
    expect(grouped['seat-a']?.map((s) => s.id)).toEqual(['a1', 'a5']);
    expect(grouped['seat-b']?.map((s) => s.id)).toEqual(['b1']);
  });

  it('returns an empty map for no steps', () => {
    expect(groupDraftedStepsBySeat([])).toEqual({});
  });
});

describe('visibleDraftedSteps (NG-422 K1-1, NG-538)', () => {
  it('keeps a DRAFTED step of an INVITED seat that still holds the step organisation', () => {
    expect(visibleDraftedSteps([step({ id: 'ok' })], [seat()], NO_CLOSED).map((s) => s.id)).toEqual(['ok']);
  });

  it('drops the draft of a DECLINED seat (the invite row was DRAFTED before the decline)', () => {
    expect(visibleDraftedSteps([step({ id: 'x' })], [seat({ status: 'DECLINED' })], NO_CLOSED)).toEqual([]);
  });

  it('drops the draft of a seat that is no longer INVITED (CONFIRMED, OPEN, CANDIDATE)', () => {
    for (const status of ['CONFIRMED', 'OPEN', 'CANDIDATE']) {
      expect(visibleDraftedSteps([step({ id: 'x' })], [seat({ status })], NO_CLOSED)).toEqual([]);
    }
  });

  it('drops the old organisation draft of a reassigned seat (step org ≠ seat org)', () => {
    const steps = [step({ id: 'old', organizationId: 'org-old' })];
    expect(visibleDraftedSteps(steps, [seat({ organizationId: 'org-new' })], NO_CLOSED)).toEqual([]);
  });

  it('drops a draft whose seat is not in the given list', () => {
    expect(visibleDraftedSteps([step({ seatId: 'seat-z' })], [seat()], NO_CLOSED)).toEqual([]);
  });

  it('keeps only the matching steps of a mixed list', () => {
    const steps = [
      step({ id: 'keep', seatId: 'seat-a', organizationId: 'org-1' }),
      step({ id: 'reassigned', seatId: 'seat-b', organizationId: 'org-old' }),
      step({ id: 'declined', seatId: 'seat-c' }),
    ];
    const seats = [
      seat({ id: 'seat-a' }),
      seat({ id: 'seat-b', organizationId: 'org-new' }),
      seat({ id: 'seat-c', status: 'DECLINED' }),
    ];
    expect(visibleDraftedSteps(steps, seats, NO_CLOSED).map((s) => s.id)).toEqual(['keep']);
  });

  it('NG-538: drops the draft of a closed series even when the seat is INVITED to the same organisation (re-invitation)', () => {
    const old = step({ id: 'old-day1', seriesId: 'series-old' });
    expect(visibleDraftedSteps([old], [seat()], new Set(['series-old']))).toEqual([]);
  });

  it('NG-538: keeps the draft of an open series when another series of the seat is closed', () => {
    const steps = [step({ id: 'new-day1', seriesId: 'series-new' })];
    expect(visibleDraftedSteps(steps, [seat()], new Set(['series-old'])).map((s) => s.id)).toEqual(['new-day1']);
  });
});

describe('closedSeriesIds (NG-538)', () => {
  const row = (over: Partial<SeriesStepState>): SeriesStepState => ({
    seriesId: 'series-1',
    status: 'PENDING',
    outcome: null,
    ...over,
  });

  it.each([
    ['ACCEPTED', row({ status: 'CANCELLED', outcome: 'ACCEPTED' })],
    ['DECLINED', row({ status: 'CANCELLED', outcome: 'DECLINED' })],
    ['SUPERSEDED', row({ status: 'CANCELLED', outcome: 'SUPERSEDED' })],
    ['the close step ended (DONE, NO_RESPONSE)', row({ status: 'DONE', outcome: 'NO_RESPONSE' })],
  ])('a series with %s is closed', (_name, r) => {
    expect([...closedSeriesIds([r])]).toEqual(['series-1']);
  });

  it('a series whose reminders were only cancelled as MISSED stays open (the latest due step is still drafted)', () => {
    expect(closedSeriesIds([row({ status: 'CANCELLED', outcome: 'MISSED' }), row({ status: 'DRAFTED' })]).size).toBe(0);
  });

  it('a series with only PENDING, DRAFTED or SENT steps is open', () => {
    expect(closedSeriesIds([row({}), row({ status: 'DRAFTED' }), row({ status: 'SENT' })]).size).toBe(0);
  });

  it('the closed set is per series: another series of the same seat stays open', () => {
    const closed = closedSeriesIds([
      row({ seriesId: 'series-old', status: 'CANCELLED', outcome: 'DECLINED' }),
      row({ seriesId: 'series-new', status: 'DRAFTED' }),
    ]);
    expect([...closed]).toEqual(['series-old']);
  });
});

describe('loadDraftedOutreachSteps (NG-422 K2-3)', () => {
  function fakeTx() {
    const findMany = vi.fn().mockResolvedValue([]);
    const tx = { outreachStep: { findMany } } as unknown as TenantTx;
    return { tx, findMany };
  }

  it('reads DRAFTED steps of the given seats, scoped to the tenant', async () => {
    const { tx, findMany } = fakeTx();
    await loadDraftedOutreachSteps(tx, 'tenant-1', ['seat-a', 'seat-b']);
    expect(findMany).toHaveBeenCalledTimes(1);
    const args = findMany.mock.calls[0]?.[0];
    expect(args.where).toEqual({ tenantId: 'tenant-1', seatId: { in: ['seat-a', 'seat-b'] }, status: 'DRAFTED' });
    expect(args.orderBy).toEqual([{ dueAt: 'asc' }, { day: 'asc' }]);
    expect(args.select).toMatchObject({ seriesId: true });
  });

  it('refuses an empty tenant id: the tenant filter must never drop out', async () => {
    const { tx, findMany } = fakeTx();
    await expect(loadDraftedOutreachSteps(tx, '', ['seat-a'])).rejects.toThrow(/tenantId is required/);
    expect(findMany).not.toHaveBeenCalled();
  });

  it('runs no query when there are no seats', async () => {
    const { tx, findMany } = fakeTx();
    await expect(loadDraftedOutreachSteps(tx, 'tenant-1', [])).resolves.toEqual([]);
    expect(findMany).not.toHaveBeenCalled();
  });
});
