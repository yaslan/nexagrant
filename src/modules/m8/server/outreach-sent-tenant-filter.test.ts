import { describe, expect, it, vi } from 'vitest';
import type { TenantTx } from '@/lib/db';
import { markOutreachStepSent } from './outreach-sent';

/**
 * NG-541: the application-layer tenant filter of markOutreachStepSent, locked without RLS.
 *
 * tests/m8-outreach-sent-tenant.live.test.ts proves isolation on a real database as `fabrika_app`
 * (NOBYPASSRLS), so RLS does the work there and a removed `tenantId` in the code goes unnoticed.
 * This file is the second line: it runs against an in-memory table that applies `where` the way
 * Prisma does (a key that is absent or undefined does not filter). If a `tenantId` is dropped from
 * any of the three queries, tenant B reaches tenant A's row and the expectations below fail.
 *
 * Why this path and not a live superuser run: the rule to pin is "the query names the tenant",
 * which a unit test checks deterministically without a database, and the live test already covers
 * the RLS side. A mocked Prisma client that only inspects call args was rejected: it would pass
 * even when the fake ignores `where`, the same blind spot the live test has.
 */

type Row = Record<string, unknown>;
type Where = Record<string, unknown>;

/** Prisma-like equality match: undefined values are dropped, absent keys do not filter. */
function matches(row: Row, where: Where): boolean {
  return Object.entries(where).every(([key, value]) => value === undefined || row[key] === value);
}

const TENANT_A = 'tenant-a';
const TENANT_B = 'tenant-b';
const ACTOR = 'user-1';
const NOW = new Date('2026-12-10T09:00:00Z');

function makeDb() {
  const steps: Row[] = [
    {
      id: 'st-a',
      tenantId: TENANT_A,
      seatId: 'seat-a',
      seriesId: 'series-a',
      organizationId: 'org-a',
      day: 1,
      dueAt: new Date('2026-12-09T09:00:00Z'),
      status: 'DRAFTED',
      doneAt: null,
    },
    // Tenant B's own step, but its seatId points at tenant A's seat: a corrupt or hostile reference.
    {
      id: 'st-b-bad-seat',
      tenantId: TENANT_B,
      seatId: 'seat-a',
      seriesId: 'series-b',
      // Same organisation as the seat, so only the tenant scope of the seat lookup can refuse it.
      organizationId: 'org-a',
      day: 1,
      dueAt: new Date('2026-12-09T09:00:00Z'),
      status: 'DRAFTED',
      doneAt: null,
    },
    // Tenant B's closing row (NG-538 closedSeriesIds: DONE closes the series) on tenant A's seriesId.
    // Only the tenantId in the series read keeps it out; without it tenant A's step turns not_markable.
    {
      id: 'st-b-closer',
      tenantId: TENANT_B,
      seatId: 'seat-b-other',
      seriesId: 'series-a',
      organizationId: 'org-b',
      day: 3,
      dueAt: new Date('2026-12-09T09:00:00Z'),
      status: 'DONE',
      doneAt: NOW,
    },
  ];
  const seats: Row[] = [{ id: 'seat-a', tenantId: TENANT_A, status: 'INVITED', organizationId: 'org-a' }];

  const outreachStep = {
    findFirst: vi.fn(async ({ where }: { where: Where }) => steps.find((r) => matches(r, where)) ?? null),
    // NG-538: the series state is read with findMany({ where: { tenantId, seriesId } }). Same rule as
    // findFirst: every key in `where` must match, so dropping tenantId here widens the read.
    findMany: vi.fn(async ({ where }: { where: Where }) => steps.filter((r) => matches(r, where))),
    updateMany: vi.fn(async ({ where, data }: { where: Where; data: Row }) => {
      const hit = steps.filter((r) => matches(r, where));
      for (const r of hit) Object.assign(r, data);
      return { count: hit.length };
    }),
  };
  const consortiumSeat = {
    findFirst: vi.fn(async ({ where }: { where: Where }) => seats.find((r) => matches(r, where)) ?? null),
  };
  // NG-539: the mark writes one AuditEvent row in the same transaction; the fake accepts it.
  const auditEvent = { create: vi.fn(async () => ({})) };
  // NG-553: the seat and the series rows are locked with a tagged raw query before they are read.
  const $queryRaw = vi.fn(async () => []);
  const tx = { outreachStep, consortiumSeat, auditEvent, $queryRaw } as unknown as TenantTx;
  return { tx, steps, outreachStep, consortiumSeat };
}

describe('markOutreachStepSent tenant filter, RLS-independent (NG-541)', () => {
  it('control: tenant A marks its own step; every query names tenant A', async () => {
    const { tx, steps, outreachStep, consortiumSeat } = makeDb();
    const result = await markOutreachStepSent(tx, { tenantId: TENANT_A, stepId: 'st-a', actorId: ACTOR, now: NOW });
    expect(result).toBe('marked');
    expect(steps[0]?.status).toBe('SENT');

    expect(outreachStep.findFirst.mock.calls[0]?.[0].where).toEqual({ id: 'st-a', tenantId: TENANT_A });
    expect(consortiumSeat.findFirst.mock.calls[0]?.[0].where).toEqual({ id: 'seat-a', tenantId: TENANT_A });
    expect(outreachStep.updateMany.mock.calls[0]?.[0].where).toEqual({
      id: 'st-a',
      tenantId: TENANT_A,
      status: 'DRAFTED',
    });
  });

  it('tenant B cannot mark tenant A\'s step: not_found, row stays DRAFTED, no write', async () => {
    const { tx, steps, outreachStep } = makeDb();
    const result = await markOutreachStepSent(tx, { tenantId: TENANT_B, stepId: 'st-a', actorId: ACTOR, now: NOW });
    expect(result).toBe('not_found');
    expect(steps[0]).toMatchObject({ status: 'DRAFTED', doneAt: null });
    expect(outreachStep.updateMany).not.toHaveBeenCalled();
  });

  it('the seat lookup is tenant-scoped: tenant B\'s step pointing at tenant A\'s seat is not markable', async () => {
    const { tx, steps, outreachStep } = makeDb();
    const result = await markOutreachStepSent(tx, { tenantId: TENANT_B, stepId: 'st-b-bad-seat', actorId: ACTOR, now: NOW });
    expect(result).toBe('not_markable');
    expect(steps[1]).toMatchObject({ status: 'DRAFTED', doneAt: null });
    expect(outreachStep.updateMany).not.toHaveBeenCalled();
  });

  it('the write carries tenantId even after the reads passed (the conditional update is scoped)', async () => {
    const { tx, outreachStep } = makeDb();
    await markOutreachStepSent(tx, { tenantId: TENANT_A, stepId: 'st-a', actorId: ACTOR, now: NOW });
    for (const [args] of outreachStep.updateMany.mock.calls) {
      expect(args.where).toHaveProperty('tenantId', TENANT_A);
    }
    expect(outreachStep.updateMany).toHaveBeenCalledTimes(1);
  });
});
