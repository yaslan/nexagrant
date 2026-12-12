import { describe, expect, it, vi } from 'vitest';
import type { TenantTx } from '@/lib/db';
import { OUTREACH_STEP_MARKED_SENT, markOutreachStepSent } from './outreach-sent';

const TENANT = 'tenant-1';
const ACTOR = 'user-1';
const NOW = new Date('2026-12-10T09:00:00Z');

interface FakeStep {
  id: string;
  seatId: string;
  seriesId: string;
  organizationId: string;
  day: number;
  dueAt: Date;
  status: 'PENDING' | 'DRAFTED' | 'SENT' | 'CANCELLED' | 'DONE';
}

interface FakeSeriesRow {
  seriesId: string;
  status: FakeStep['status'];
  outcome: 'ACCEPTED' | 'DECLINED' | 'SUPERSEDED' | 'MISSED' | 'NO_RESPONSE' | null;
}

function fakeTx(opts: {
  step: FakeStep | null;
  seat: { status: string; organizationId: string | null } | null;
  /** The rows of the step's series (all statuses). Default: none, which is an open series. */
  seriesRows?: FakeSeriesRow[];
  updateCount?: number;
}) {
  const stepFindFirst = vi.fn(async () => opts.step);
  const seatFindFirst = vi.fn(async () => (opts.seat ? { id: opts.step?.seatId ?? 'seat-1', ...opts.seat } : null));
  // The series read returns the step's own row too, as the database does: NG-553 B3 takes the step's
  // status from this read (after the lock), not from the first findFirst.
  const ownRow = opts.step ? [{ id: opts.step.id, seriesId: opts.step.seriesId, status: opts.step.status, outcome: null }] : [];
  const seriesFindMany = vi.fn(async () => [...ownRow, ...(opts.seriesRows ?? [])]);
  // `updateCount` is what the database answers for the conditional write; by default it follows the step's status.
  const updateMany = vi.fn(async () => ({ count: opts.updateCount ?? (opts.step?.status === 'DRAFTED' ? 1 : 0) }));
  const auditCreate = vi.fn(async () => ({ id: 'ae-1' }));
  // NG-553: the seat and the series rows are locked (`SELECT … FOR UPDATE`) before they are read.
  const lockRaw = vi.fn(async () => []);
  const tx = {
    outreachStep: { findFirst: stepFindFirst, findMany: seriesFindMany, updateMany },
    consortiumSeat: { findFirst: seatFindFirst },
    auditEvent: { create: auditCreate },
    $queryRaw: lockRaw,
  };
  return { tx: tx as unknown as TenantTx, updateMany, auditCreate, lockRaw, seatFindFirst, seriesFindMany };
}

const drafted = (over: Partial<FakeStep> = {}): FakeStep => ({
  id: 'st-1',
  seatId: 'seat-1',
  seriesId: 'series-1',
  organizationId: 'org-1',
  day: 1,
  dueAt: new Date('2026-12-09T09:00:00Z'),
  status: 'DRAFTED',
  ...over,
});

describe('markOutreachStepSent (NG-19 FE-3.3 "Gönderdim")', () => {
  it('moves a visible DRAFTED step to SENT, scoped to the tenant and to DRAFTED', async () => {
    const { tx, updateMany, auditCreate } = fakeTx({
      step: drafted(),
      seat: { status: 'INVITED', organizationId: 'org-1' },
    });
    const result = await markOutreachStepSent(tx, { tenantId: TENANT, stepId: 'st-1', actorId: ACTOR, now: NOW });
    expect(result).toBe('marked');
    // NG-539: who and when — exactly one audit row, written through the same transaction client.
    expect(auditCreate).toHaveBeenCalledTimes(1);
    expect(auditCreate).toHaveBeenCalledWith({
      data: {
        tenantId: TENANT,
        actorId: ACTOR,
        type: OUTREACH_STEP_MARKED_SENT,
        target: 'st-1',
        createdAt: NOW,
        data: { from: 'DRAFTED', to: 'SENT', seatId: 'seat-1', day: 1 },
      },
    });
    expect(updateMany.mock.invocationCallOrder[0]!).toBeLessThan(auditCreate.mock.invocationCallOrder[0]!);
    expect(updateMany).toHaveBeenCalledTimes(1);
    expect(updateMany).toHaveBeenCalledWith({
      where: { id: 'st-1', tenantId: TENANT, status: 'DRAFTED' },
      data: { status: 'SENT', doneAt: NOW },
    });
  });

  it('race: the step was visible and DRAFTED on read, but the conditional write matches no row → not_markable', async () => {
    // Another request (a second tab, the scheduler, a seat change) moved the row between the read and the write.
    const { tx, updateMany, auditCreate } = fakeTx({
      step: drafted(),
      seat: { status: 'INVITED', organizationId: 'org-1' },
      updateCount: 0,
    });
    expect(await markOutreachStepSent(tx, { tenantId: TENANT, stepId: 'st-1', actorId: ACTOR, now: NOW })).toBe('not_markable');
    expect(updateMany).toHaveBeenCalledTimes(1);
    // NG-539: the lost write is not a mark, so nobody is recorded as having sent it.
    expect(auditCreate).not.toHaveBeenCalled();
  });

  it('NG-553: locks the seat and the series rows before reading them, and both before the conditional write', async () => {
    const { tx, lockRaw, seatFindFirst, seriesFindMany, updateMany } = fakeTx({
      step: drafted(),
      seat: { status: 'INVITED', organizationId: 'org-1' },
    });
    await markOutreachStepSent(tx, { tenantId: TENANT, stepId: 'st-1', actorId: ACTOR, now: NOW });
    // Two locks: the seat, then the series rows (the step row is among them).
    expect(lockRaw).toHaveBeenCalledTimes(2);
    const lockOrder = lockRaw.mock.invocationCallOrder;
    expect(lockOrder[0]!).toBeLessThan(seatFindFirst.mock.invocationCallOrder[0]!);
    expect(lockOrder[1]!).toBeLessThan(seriesFindMany.mock.invocationCallOrder[0]!);
    expect(seriesFindMany.mock.invocationCallOrder[0]!).toBeLessThan(updateMany.mock.invocationCallOrder[0]!);
  });

  it('refuses a step whose seat was declined: no write', async () => {
    const { tx, updateMany, auditCreate } = fakeTx({
      step: drafted(),
      seat: { status: 'DECLINED', organizationId: 'org-1' },
    });
    expect(await markOutreachStepSent(tx, { tenantId: TENANT, stepId: 'st-1', actorId: ACTOR, now: NOW })).toBe('not_markable');
    expect(updateMany).not.toHaveBeenCalled();
    expect(auditCreate).not.toHaveBeenCalled();
  });

  it('refuses a seat reassigned to another organisation: no write', async () => {
    const { tx, updateMany, auditCreate } = fakeTx({
      step: drafted(),
      seat: { status: 'INVITED', organizationId: 'org-2' },
    });
    expect(await markOutreachStepSent(tx, { tenantId: TENANT, stepId: 'st-1', actorId: ACTOR, now: NOW })).toBe('not_markable');
    expect(updateMany).not.toHaveBeenCalled();
    expect(auditCreate).not.toHaveBeenCalled();
  });

  it('refuses a step that is not DRAFTED (already marked, or still PENDING): no write', async () => {
    for (const status of ['SENT', 'PENDING'] as const) {
      const { tx, updateMany, auditCreate } = fakeTx({
        step: drafted({ status }),
        seat: { status: 'INVITED', organizationId: 'org-1' },
      });
      expect(await markOutreachStepSent(tx, { tenantId: TENANT, stepId: 'st-1', actorId: ACTOR, now: NOW })).toBe('not_markable');
      expect(updateMany).not.toHaveBeenCalled();
      expect(auditCreate).not.toHaveBeenCalled();
    }
  });

  // NG-538: a closed series is not markable, whatever the seat says. The re-invitation case is the
  // one the seat check alone misses: the seat is INVITED again to the same organisation.
  describe('NG-538: a step of a closed series', () => {
    const closing: Array<[string, FakeSeriesRow]> = [
      ['was ACCEPTED (the reminders cancelled as ACCEPTED)', { seriesId: 'series-1', status: 'CANCELLED', outcome: 'ACCEPTED' }],
      ['was DECLINED (the reminders cancelled as DECLINED)', { seriesId: 'series-1', status: 'CANCELLED', outcome: 'DECLINED' }],
      ['was SUPERSEDED (another series took the seat)', { seriesId: 'series-1', status: 'CANCELLED', outcome: 'SUPERSEDED' }],
      ['ended with NO_RESPONSE (the close step is DONE)', { seriesId: 'series-1', status: 'DONE', outcome: 'NO_RESPONSE' }],
    ];

    it.each(closing)('a series that %s → not_markable, the row is not written', async (_name, closingRow) => {
      const { tx, updateMany } = fakeTx({
        step: drafted(),
        seat: { status: 'INVITED', organizationId: 'org-1' },
        seriesRows: [closingRow, { seriesId: 'series-1', status: 'DRAFTED', outcome: null }],
      });
      expect(await markOutreachStepSent(tx, { tenantId: TENANT, stepId: 'st-1', actorId: ACTOR, now: NOW })).toBe('not_markable');
      expect(updateMany).not.toHaveBeenCalled();
    });

    it('a declined series whose seat was invited again to the same organisation → not_markable (the old draft)', async () => {
      const { tx, updateMany } = fakeTx({
        step: drafted(),
        seat: { status: 'INVITED', organizationId: 'org-1' },
        seriesRows: [{ seriesId: 'series-1', status: 'CANCELLED', outcome: 'DECLINED' }],
      });
      expect(await markOutreachStepSent(tx, { tenantId: TENANT, stepId: 'st-1', actorId: ACTOR, now: NOW })).toBe('not_markable');
      expect(updateMany).not.toHaveBeenCalled();
    });

    it('a series whose reminders were only cancelled as MISSED stays open → marked', async () => {
      const { tx, updateMany } = fakeTx({
        step: drafted({ day: 10 }),
        seat: { status: 'INVITED', organizationId: 'org-1' },
        seriesRows: [
          { seriesId: 'series-1', status: 'CANCELLED', outcome: 'MISSED' },
          { seriesId: 'series-1', status: 'DRAFTED', outcome: null },
        ],
      });
      expect(await markOutreachStepSent(tx, { tenantId: TENANT, stepId: 'st-1', actorId: ACTOR, now: NOW })).toBe('marked');
      expect(updateMany).toHaveBeenCalledTimes(1);
    });
  });

  it('reports not_found for a step outside the tenant (the lookup carries the tenant)', async () => {
    const { tx, updateMany, auditCreate } = fakeTx({ step: null, seat: null });
    expect(await markOutreachStepSent(tx, { tenantId: TENANT, stepId: 'st-1', actorId: ACTOR, now: NOW })).toBe('not_found');
    expect(updateMany).not.toHaveBeenCalled();
    expect(auditCreate).not.toHaveBeenCalled();
  });

  it('throws on an empty tenant id instead of writing without a tenant filter', async () => {
    const { tx, updateMany, auditCreate } = fakeTx({ step: drafted(), seat: { status: 'INVITED', organizationId: 'org-1' } });
    await expect(markOutreachStepSent(tx, { tenantId: '', stepId: 'st-1', actorId: ACTOR, now: NOW })).rejects.toThrow(/required/);
    expect(updateMany).not.toHaveBeenCalled();
    expect(auditCreate).not.toHaveBeenCalled();
  });

  it('NG-539: throws on an empty actor id before any write: a mark without "who" is not recorded', async () => {
    const { tx, updateMany, auditCreate } = fakeTx({ step: drafted(), seat: { status: 'INVITED', organizationId: 'org-1' } });
    await expect(markOutreachStepSent(tx, { tenantId: TENANT, stepId: 'st-1', actorId: '', now: NOW })).rejects.toThrow(/actorId/);
    expect(updateMany).not.toHaveBeenCalled();
    expect(auditCreate).not.toHaveBeenCalled();
  });

  it('NG-539: a failed audit write fails the mark (the transaction then rolls the status back)', async () => {
    const { tx, auditCreate } = fakeTx({ step: drafted(), seat: { status: 'INVITED', organizationId: 'org-1' } });
    auditCreate.mockRejectedValueOnce(new Error('audit down'));
    await expect(markOutreachStepSent(tx, { tenantId: TENANT, stepId: 'st-1', actorId: ACTOR, now: NOW })).rejects.toThrow('audit down');
  });
});
