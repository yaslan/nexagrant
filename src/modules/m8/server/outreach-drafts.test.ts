import { describe, expect, it, vi } from 'vitest';
import type { TenantTx } from '@/lib/db';
import {
  groupDraftedStepsBySeat,
  loadDraftedOutreachSteps,
  type DraftedOutreachStep,
} from './outreach-drafts';

const step = (over: Partial<DraftedOutreachStep>): DraftedOutreachStep => ({
  id: 'st-1',
  seatId: 'seat-a',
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
