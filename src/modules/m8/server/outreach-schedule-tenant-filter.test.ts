import { describe, expect, it, vi } from 'vitest';
import type { TenantTx } from '@/lib/db';
import { runTenantOutreachSteps } from './outreach-schedule';
import { sendOutreachSteps } from './outreach-send';

/**
 * NG-548 (NG-541 follow-up): the four writes of runTenantOutreachSteps (cancel, close, send, draft)
 * all use one `where` built from the tenant: `{ id, tenantId, status: 'PENDING' }`. The RLS live
 * test passes even when that tenantId filter is removed (NG-541), so the filter is locked here with
 * a fake table that applies `where` the way Prisma does. An unknown `where` key throws, so a fake
 * that silently ignores a filter cannot make this test pass.
 *
 * The other tenant's rows reuse the SAME ids as the tenant under test. The fake does not enforce a
 * primary key, so a write without `tenantId` is observable as a changed foreign row; a real
 * database would not allow the same id twice.
 *
 * Fail → pass: removing `tenantId` from the `where` at outreach-schedule.ts (the `const where`
 * line) turns the write-scope and foreign-row assertions red in all four tests.
 */

const DAY = 86_400_000;
const NOW = new Date('2026-12-11T10:00:00.000Z');
const TENANT = 'tenant-a';
const OTHER = 'tenant-b';
const SEAT = 'seat-1';
const ORG = 'org-1';
const SERIES = 'series-1';
const DAYS = [1, 5, 10, 14] as const;

type Plain = Record<string, unknown>;
type Where = Record<string, unknown>;

const SCALAR_KEYS = new Set(['id', 'tenantId', 'status', 'seriesId', 'seatId', 'organizationId', 'day', 'sendClaimToken']);

/** Prisma-like evaluation of the subset of `where` the runner uses; anything else is an error. */
function matches(row: Plain, where: Where): boolean {
  return Object.entries(where).every(([key, cond]) => {
    const value = row[key];
    if (key === 'dueAt') return (value as Date).getTime() <= (cond as { lte: Date }).lte.getTime();
    if (cond !== null && typeof cond === 'object' && 'in' in cond) return (cond as { in: unknown[] }).in.includes(value);
    if (SCALAR_KEYS.has(key)) return value === cond;
    throw new Error(`fake table: unsupported where key "${key}"`);
  });
}

function fakeDb(steps: Plain[], seats: Plain[]) {
  const writes: Where[] = [];
  const updateMany = vi.fn(async (args: { where: Where; data: Plain }) => {
    writes.push(args.where);
    const hit = steps.filter((r) => matches(r, args.where));
    for (const r of hit) Object.assign(r, args.data);
    return { count: hit.length };
  });
  const tx = {
    // NG-553: the run locks the page's series rows (`SELECT … FOR UPDATE`) before it writes; a lock
    // writes nothing, so the fake only answers it.
    $queryRaw: vi.fn(async () => []),
    outreachStep: {
      findMany: vi.fn(async (args: { where: Where; distinct?: string[]; take?: number }) => {
        let hit = steps.filter((r) => matches(r, args.where));
        if (args.distinct?.includes('seriesId')) {
          const seen = new Set<unknown>();
          hit = hit.filter((r) => {
            if (seen.has(r.seriesId)) return false;
            seen.add(r.seriesId);
            return true;
          });
        }
        if (args.take !== undefined) hit = hit.slice(0, args.take);
        return hit;
      }),
      findFirst: vi.fn(async (args: { where: Where }) => steps.find((r) => matches(r, args.where)) ?? null),
      updateMany,
    },
    auditEvent: { create: vi.fn(async () => ({ id: 'ae-1' })) },
    consortiumSeat: {
      findFirst: vi.fn(async (args: { where: Where }) => seats.find((r) => matches(r, args.where)) ?? null),
      findMany: vi.fn(async (args: { where: Where }) => seats.filter((r) => matches(r, args.where))),
    },
  };
  return { tx: tx as unknown as TenantTx, steps, writes };
}

type Status = Partial<Record<(typeof DAYS)[number], string>>;

function stepRows(tenantId: string, status: Status, due: readonly number[]): Plain[] {
  return DAYS.map((day) => ({
    id: `step-${day}`,
    tenantId,
    seriesId: SERIES,
    seatId: SEAT,
    organizationId: ORG,
    day,
    dueAt: due.includes(day) ? new Date(NOW.getTime() - 60_000) : new Date(NOW.getTime() + DAY),
    status: status[day] ?? 'PENDING',
    outcome: null,
    doneAt: null,
  }));
}

/** Both tenants hold an identical series; the seat of `TENANT` belongs to `seatOrg`. */
function scenario(opts: { status: Status; due: readonly number[]; seatOrg?: string }) {
  const seats: Plain[] = [
    { id: SEAT, tenantId: TENANT, status: 'INVITED', organizationId: opts.seatOrg ?? ORG },
    { id: SEAT, tenantId: OTHER, status: 'INVITED', organizationId: ORG },
  ];
  return fakeDb([...stepRows(TENANT, opts.status, opts.due), ...stepRows(OTHER, opts.status, opts.due)], seats);
}

function row(db: ReturnType<typeof fakeDb>, tenant: string, day: number): Plain {
  const found = db.steps.find((r) => r.tenantId === tenant && r.day === day);
  if (!found) throw new Error(`no step ${day} for ${tenant}`);
  return found;
}

function otherTenantRowsSnapshot(db: ReturnType<typeof fakeDb>): Plain[] {
  return db.steps.filter((r) => r.tenantId === OTHER).map((r) => ({ ...r }));
}

function expectEveryWriteScoped(writes: Where[]) {
  expect(writes.length).toBeGreaterThan(0);
  for (const where of writes) expect(where).toMatchObject({ tenantId: TENANT });
}

describe('NG-548: runTenantOutreachSteps — every write is scoped to the tenant', () => {
  it('draft path (day 1, automatic sending off) writes only the tenant row', async () => {
    const db = scenario({ status: { 1: 'PENDING', 5: 'PENDING', 10: 'PENDING', 14: 'PENDING' }, due: [1] });
    const before = otherTenantRowsSnapshot(db);
    const counts = await runTenantOutreachSteps(db.tx, { tenantId: TENANT, now: NOW, autoSend: false });
    expect(counts).toEqual({ drafted: 1, sent: 0, closed: 0, cancelled: 0 });
    expect(row(db, TENANT, 1)).toMatchObject({ status: 'DRAFTED', doneAt: NOW });
    expect(row(db, TENANT, 5)).toMatchObject({ status: 'PENDING' });
    expectEveryWriteScoped(db.writes);
    expect(otherTenantRowsSnapshot(db)).toEqual(before);
  });

  it('send path (day 5, automatic sending on) writes only the tenant row', async () => {
    const db = scenario({ status: { 1: 'DRAFTED', 5: 'PENDING', 10: 'PENDING', 14: 'PENDING' }, due: [5] });
    const before = otherTenantRowsSnapshot(db);
    const send = vi.fn(async () => undefined);
    // NG-577: the plan queues the step, the sender claims it, sends it and writes the result.
    const sendQueue: string[] = [];
    const plan = await runTenantOutreachSteps(db.tx, { tenantId: TENANT, now: NOW, autoSend: true, sendQueue });
    const sent = await sendOutreachSteps({
      tenantId: TENANT, stepIds: sendQueue, send, runTenant: (_id, cb) => cb(db.tx), mayContinue: async () => true, clock: () => NOW,
    });
    const counts = { drafted: plan.drafted + sent.drafted, sent: sent.sent, closed: plan.closed, cancelled: plan.cancelled + sent.cancelled };
    expect(counts).toEqual({ drafted: 0, sent: 1, closed: 0, cancelled: 0 });
    expect(row(db, TENANT, 5)).toMatchObject({ status: 'SENT', doneAt: NOW });
    expect(send).toHaveBeenCalledTimes(1);
    expect(send).toHaveBeenCalledWith(expect.objectContaining({ id: 'step-5', seatId: SEAT, organizationId: ORG, day: 5 }));
    expectEveryWriteScoped(db.writes);
    expect(otherTenantRowsSnapshot(db)).toEqual(before);
  });

  it('close path (day 14) closes the tenant series and cancels its pending reminder only for the tenant', async () => {
    const db = scenario({ status: { 1: 'DRAFTED', 5: 'DRAFTED', 10: 'PENDING', 14: 'PENDING' }, due: [14] });
    const before = otherTenantRowsSnapshot(db);
    const counts = await runTenantOutreachSteps(db.tx, { tenantId: TENANT, now: NOW, autoSend: false });
    expect(counts).toEqual({ drafted: 0, sent: 0, closed: 1, cancelled: 1 });
    expect(row(db, TENANT, 14)).toMatchObject({ status: 'DONE', outcome: 'NO_RESPONSE', doneAt: NOW });
    expect(row(db, TENANT, 10)).toMatchObject({ status: 'CANCELLED', outcome: 'MISSED', doneAt: NOW });
    expectEveryWriteScoped(db.writes);
    expect(otherTenantRowsSnapshot(db)).toEqual(before);
  });

  it('cancel path (seat moved to another organisation) cancels every tenant step as SUPERSEDED', async () => {
    const db = scenario({
      status: { 1: 'DRAFTED', 5: 'PENDING', 10: 'PENDING', 14: 'PENDING' },
      due: [5],
      seatOrg: 'org-2',
    });
    const before = otherTenantRowsSnapshot(db);
    const counts = await runTenantOutreachSteps(db.tx, { tenantId: TENANT, now: NOW, autoSend: false });
    expect(counts).toEqual({ drafted: 0, sent: 0, closed: 0, cancelled: 3 });
    for (const day of [5, 10, 14]) {
      expect(row(db, TENANT, day)).toMatchObject({ status: 'CANCELLED', outcome: 'SUPERSEDED', doneAt: NOW });
    }
    expectEveryWriteScoped(db.writes);
    expect(otherTenantRowsSnapshot(db)).toEqual(before);
  });
});
