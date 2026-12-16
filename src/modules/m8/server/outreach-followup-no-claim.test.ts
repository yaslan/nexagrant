import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { TenantTx } from '@/lib/db';

/**
 * NG-504 (REVIEW-NG54 B-1): the day 5/10/14 follow-ups of a seat invitation are NOT first
 * messages. They must never call the cross-tenant ledger: a follow-up that claimed would either
 * extend the 14-day period (lawyer Q5 pins it to the first message) or, if it were a second
 * claim by the sender, be refused by the sender's own row. The send path of the follow-up
 * calendar (the plan of runTenantOutreachSteps, then sendOutreachSteps: NG-577) is driven here with a
 * fake transaction, and the ledger module is mocked so any call to it is visible.
 *
 * Fail → pass: a send branch that calls claimFirstContact or checkFirstContact turns these red.
 */

const ledger = vi.hoisted(() => ({
  claimFirstContact: vi.fn(),
  checkFirstContact: vi.fn(),
}));
vi.mock('@/lib/email/first-contact-store', () => ledger);

const { runTenantOutreachSteps } = await import('./outreach-schedule');
const { sendOutreachSteps } = await import('./outreach-send');
type Send = Parameters<typeof sendOutreachSteps>[0]['send'];

const NOW = new Date('2026-12-11T10:00:00.000Z');
const TENANT = 'tenant-1';
const SEAT = 'seat-1';
const ORG = 'org-1';
const SERIES = 'series-1';

interface StepRow {
  id: string;
  seriesId: string;
  seatId: string;
  organizationId: string;
  day: number;
  dueAt: Date;
}

/**
 * A fake TenantTx for one series of four steps. `dueDay` is the step that is due now; the
 * seat says the invitation still stands (INVITED for ORG), so the plan acts on the due step.
 */
function fakeTx(dueDay: number) {
  const steps: StepRow[] = [1, 5, 10, 14].map((day) => ({
    id: `step-${day}`,
    seriesId: SERIES,
    seatId: SEAT,
    organizationId: ORG,
    day,
    // Only the step under test is due; the others are later in the series.
    dueAt: day === dueDay ? new Date(NOW.getTime() - 60_000) : new Date(NOW.getTime() + 86_400_000),
  }));
  const pendingRows = steps.map((s) => ({ id: s.id, seriesId: s.seriesId }));
  const dueRows = steps.filter((s) => s.dueAt.getTime() <= NOW.getTime());
  // The sender reads the step back by id; a claim and a result move its status.
  const status = new Map<string, string>();
  const updateMany = vi.fn(async (args: { where: { id: string }; data: { status: string } }) => {
    status.set(args.where.id, args.data.status);
    return { count: 1 };
  });
  const findFirst = vi.fn(async (args: { where: { id: string } }) => {
    const step = steps.find((s) => s.id === args.where.id);
    return step ? { ...step, status: status.get(step.id) ?? 'PENDING' } : null;
  });
  const findMany = vi.fn(async (args: { take?: number; select?: Record<string, boolean>; where: { seriesId?: unknown } }) => {
    if (args.take !== undefined) return [{ seriesId: SERIES }];
    if (args.select && 'day' in args.select) return dueRows;
    if (args.where.seriesId !== undefined) return pendingRows;
    return [{ id: SEAT, status: 'INVITED', organizationId: ORG }];
  });
  const tx = {
    // NG-553: the run locks the page's series rows (`SELECT … FOR UPDATE`) before it writes.
    $queryRaw: vi.fn(async () => []),
    outreachStep: { findMany, findFirst, updateMany },
    consortiumSeat: {
      findMany: vi.fn(async () => [{ id: SEAT, status: 'INVITED', organizationId: ORG }]),
      findFirst: vi.fn(async () => ({ id: SEAT, status: 'INVITED', organizationId: ORG })),
    },
    auditEvent: { create: vi.fn(async () => ({ id: 'ae-1' })) },
  };
  return tx as unknown as TenantTx;
}

/** Plan, then send: what the job does for one tenant. */
async function planAndSend(tx: TenantTx, send: Send) {
  const sendQueue: string[] = [];
  await runTenantOutreachSteps(tx, { tenantId: TENANT, now: NOW, autoSend: true, sendQueue });
  return sendOutreachSteps({
    tenantId: TENANT, stepIds: sendQueue, send, runTenant: (_id, cb) => cb(tx), mayContinue: async () => true, clock: () => NOW,
  });
}

beforeEach(() => {
  ledger.claimFirstContact.mockReset();
  ledger.checkFirstContact.mockReset();
});

describe('NG-504: the follow-up send path never touches the first-contact ledger', () => {
  it('a day 5 follow-up is sent without claimFirstContact or checkFirstContact', async () => {
    const send = vi.fn(async () => undefined);
    const counts = await planAndSend(fakeTx(5), send);
    expect(send).toHaveBeenCalledTimes(1);
    expect(send).toHaveBeenCalledWith(expect.objectContaining({ day: 5 }));
    expect(counts.sent).toBe(1);
    expect(ledger.claimFirstContact).not.toHaveBeenCalled();
    expect(ledger.checkFirstContact).not.toHaveBeenCalled();
  });

  it('a day 10 follow-up is sent without claimFirstContact or checkFirstContact', async () => {
    const send = vi.fn(async () => undefined);
    const counts = await planAndSend(fakeTx(10), send);
    expect(send).toHaveBeenCalledWith(expect.objectContaining({ day: 10 }));
    expect(counts.sent).toBe(1);
    expect(ledger.claimFirstContact).not.toHaveBeenCalled();
    expect(ledger.checkFirstContact).not.toHaveBeenCalled();
  });
});
