import { beforeEach, describe, expect, test, vi } from 'vitest';
import { Prisma } from '@prisma/client';

/**
 * TASK-MUNZ7N9IT8VPY (İNCELEME-75 follow-up) — "Aday Bul" answers a code, never
 * the text of what it caught.
 *
 * `computeSeatCandidatesForm` returned `{ message: errorMessage(e) }`, and the
 * state of a `useActionState` form is serialised to the browser as it is: a
 * Prisma error arrived there with its table and column names. A seat that is
 * not in the workspace keeps its own answer (`seatNotFound`); everything else
 * is `computeFailed`, with the detail in the server log.
 */

const m = vi.hoisted(() => ({
  seat: { id: 's-1' } as { id: string } | null,
  match: vi.fn(),
  /** NG-555 (Ö-4): when set, the module write gate refuses with the error it returns. */
  gate: null as null | (() => Error),
}));

vi.mock('@/lib/tenant', () => ({
  requireTenantAction: vi.fn(async () => ({ tenantId: 't-1', userId: 'u-1', role: 'TENANT_OWNER' })),
}));
vi.mock('@/lib/db', () => ({
  withTenant: vi.fn(async (_t: string, cb: (tx: unknown) => unknown) =>
    cb({ consortiumSeat: { findFirst: async () => m.seat } })
  ),
}));
vi.mock('@/modules/m8/server/matching', () => ({ generateSeatCandidates: m.match }));
vi.mock('next/cache', () => ({ revalidatePath: vi.fn() }));
// NG-555: the M8 write gate is covered by tests/modules/m8-write-gate.test.ts; here it lets writes
// through unless a case sets `m.gate`. NG-559 (N-2): the real ModuleAccessError comes from
// access-error.ts, a file with no database or session imports, so `instanceof` in the action holds
// without a hand-written stand-in. importOriginal would pull in auth and the real db, which this file
// does not mock, so only the class is taken from the real module.
vi.mock('@/lib/modules/access', async () => {
  const { ModuleAccessError } = await import('@/lib/modules/access-error');
  return {
    ModuleAccessError,
    assertModuleWrite: async () => {
      if (m.gate) throw m.gate();
    },
  };
});

import { computeSeatCandidatesForm } from '@/modules/m8/server/actions';
import { SeatNotFoundError } from '@/modules/m8/server/errors';
import { ModuleAccessError } from '@/lib/modules/access-error';
import { moduleRefusalKey } from '@/lib/modules/refusal-key';
import type { ModuleDenyReason } from '@/lib/modules/state-machine';

/** Every refusal the gate can attach to a ModuleAccessError (NG-570). */
const GATE_REFUSAL_REASONS: ModuleDenyReason[] = [
  'MODULE_OFF',
  'DEV_INTERNAL_ONLY',
  'PILOT_MANAGERS_ONLY',
  'PLAN_UPGRADE_REQUIRED',
  'COMING_SOON',
  'READ_ONLY_PLAN',
];

/** What Prisma put in a real failure's message (tests/workspace-scoped-writes.test.ts). */
const PRISMA_TEXT =
  'Invalid `tx.seatCandidate.deleteMany()` invocation: The table `public.SeatCandidate` does not exist in the current database.';

function form(fields: Record<string, string> = { opportunityId: 'o-1', seatId: 's-1' }) {
  const fd = new FormData();
  for (const [k, v] of Object.entries(fields)) fd.set(k, v);
  return fd;
}

beforeEach(() => {
  m.seat = { id: 's-1' };
  m.match.mockReset();
  m.gate = null;
});

describe('computeSeatCandidatesForm error answers', () => {
  test('a Prisma error becomes computeFailed; its text stays in the server log', async () => {
    m.match.mockRejectedValueOnce(
      new Prisma.PrismaClientKnownRequestError(PRISMA_TEXT, { code: 'P2021', clientVersion: 'test' })
    );
    const log = vi.spyOn(console, 'error').mockImplementation(() => {});

    const state = await computeSeatCandidatesForm({ status: 'idle' }, form());

    expect(state).toEqual({ status: 'error', code: 'computeFailed' });
    expect(JSON.stringify(state)).not.toMatch(/SeatCandidate|invocation|P2021/);
    expect(log).toHaveBeenCalledWith(
      '[m8] computeSeatCandidatesForm failed',
      expect.objectContaining({ message: PRISMA_TEXT })
    );
    log.mockRestore();
  });

  test('a plain Error is not mistaken for a domain error', async () => {
    m.match.mockRejectedValueOnce(new Error('Seat s-1 not found in this workspace.'));
    vi.spyOn(console, 'error').mockImplementationOnce(() => {});
    await expect(computeSeatCandidatesForm({ status: 'idle' }, form())).resolves.toEqual({
      status: 'error',
      code: 'computeFailed',
    });
  });

  test('a seat outside the workspace answers seatNotFound', async () => {
    m.seat = null;
    await expect(computeSeatCandidatesForm({ status: 'idle' }, form())).resolves.toEqual({
      status: 'error',
      code: 'seatNotFound',
    });
    expect(m.match).not.toHaveBeenCalled();
  });

  test("the matcher's own not-found (opportunity gone mid-run) answers seatNotFound", async () => {
    m.match.mockRejectedValueOnce(new SeatNotFoundError('Opportunity o-1 not found in this workspace.'));
    await expect(computeSeatCandidatesForm({ status: 'idle' }, form())).resolves.toEqual({
      status: 'error',
      code: 'seatNotFound',
    });
  });

  test.each([
    ['no seat id', { opportunityId: 'o-1' }],
    ['no opportunity id', { seatId: 's-1' }],
  ])('%s answers seatNotFound without reaching the matcher', async (_name, fields) => {
    await expect(computeSeatCandidatesForm({ status: 'idle' }, form(fields))).resolves.toEqual({
      status: 'error',
      code: 'seatNotFound',
    });
    expect(m.match).not.toHaveBeenCalled();
  });

  // NG-555 (Ö-4): a module refusal is an answer. Its own code, no server log line, no matcher run.
  test.each([
    ['M8 off or outside the plan', 'MODULE_OFF', 'moduleOff'],
    ['read-only plan', 'READ_ONLY_PLAN', 'readOnlyPlan'],
  ] as const)('%s answers %s → %s, and writes no server log line', async (_name, reason, code) => {
    m.gate = () => new ModuleAccessError('M8', 'OFF', reason);
    const log = vi.spyOn(console, 'error').mockImplementation(() => {});
    log.mockClear(); // an earlier case may have left its call history on the shared console spy
    await expect(computeSeatCandidatesForm({ status: 'idle' }, form())).resolves.toEqual({
      status: 'error',
      code,
    });
    expect(log).not.toHaveBeenCalled();
    expect(m.match).not.toHaveBeenCalled();
    log.mockRestore();
  });

  // NG-570 (NG-559 N-1): the M8 button and the M1 sender must answer one refusal with one key. The M8
  // answer is the shared map's key, so every gate refusal reason is pinned here, not just two.
  test.each(GATE_REFUSAL_REASONS)('%s answers the shared refusal key (moduleRefusalKey), not a local one', async (reason) => {
    m.gate = () => new ModuleAccessError('M8', 'OFF', reason);
    const log = vi.spyOn(console, 'error').mockImplementation(() => {});
    const state = await computeSeatCandidatesForm({ status: 'idle' }, form());
    expect(state).toEqual({ status: 'error', code: moduleRefusalKey(reason) });
    expect(log).not.toHaveBeenCalled();
    log.mockRestore();
  });

  test('success still reports the count', async () => {
    m.match.mockResolvedValueOnce([{}, {}, {}]);
    await expect(computeSeatCandidatesForm({ status: 'idle' }, form())).resolves.toEqual({
      status: 'ok',
      count: 3,
    });
  });
});
