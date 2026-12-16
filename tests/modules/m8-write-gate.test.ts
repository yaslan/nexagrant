import { beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * NG-555 (Ö-4) — the M8 module door on every M8 write path.
 *
 * NG-540 gated only `markOutreachStepSentAction`. Every other write action in the
 * consortium page and in `src/modules/m8/server/actions.ts` went straight to the
 * database with the role check alone, so an M8 that was OFF (or outside the plan)
 * could still write seats, candidates and member stages.
 *
 * Each case calls the real action with M8 switched OFF for the tenant. The gate
 * must refuse (ModuleAccessError, MODULE_OFF) before anything touches the database.
 * Only the session, the ModuleState/entitlement reads and the database are replaced:
 * any database call that is not the ModuleState read is recorded in `h.touches` and
 * throws, so a write that happens before the gate shows up as a touch.
 */

const h = vi.hoisted(() => {
  class DbTouchedError extends Error {}
  const touches: string[] = [];
  const moduleStateFindMany = vi.fn();

  /** A stand-in that records (and refuses) any database call it receives. */
  function touchProbe(label: string): unknown {
    return new Proxy(function probe() {}, {
      get(_target, prop) {
        if (prop === 'then') return undefined;
        return touchProbe(`${label}.${String(prop)}`);
      },
      apply() {
        touches.push(label);
        throw new DbTouchedError(label);
      },
    });
  }

  const tx = new Proxy({ moduleState: { findMany: moduleStateFindMany } } as Record<string, unknown>, {
    get(target, prop) {
      if (typeof prop === 'string' && prop in target) return target[prop];
      return touchProbe(`tx.${String(prop)}`);
    },
  });

  return {
    auth: vi.fn(),
    getEntitlements: vi.fn(),
    requireTenantAction: vi.fn(),
    moduleStateFindMany,
    touches,
    touchProbe,
    tx,
  };
});

vi.mock('@/lib/auth', () => ({ auth: h.auth }));
vi.mock('@/lib/billing', () => ({ getEntitlements: h.getEntitlements }));
vi.mock('@/lib/tenant', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/tenant')>()),
  requireTenantAction: h.requireTenantAction,
}));
vi.mock('@/lib/db', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/db')>()),
  prisma: h.touchProbe('prisma'),
  withTenant: async (_tenantId: string, cb: (tx: unknown) => unknown) => cb(h.tx),
}));
vi.mock('next/cache', () => ({ revalidatePath: vi.fn() }));
// NG-555 (Ö-1): the four inner M8 actions the consortium wrappers call are spies that run the real
// function. The direct cases still reach the real gate; a wrapper that loses its own gate lets the
// call through to a spy, which the wrapper cases below catch with "the inner action was never called".
vi.mock('@/modules/m8/server/actions', async (importOriginal) => {
  const real = await importOriginal<typeof import('@/modules/m8/server/actions')>();
  return {
    ...real,
    confirmSeatAssignment: vi.fn(real.confirmSeatAssignment),
    declineSeatInvitation: vi.fn(real.declineSeatInvitation),
    recordSeatNdaAction: vi.fn(real.recordSeatNdaAction),
    withdrawSeatMemberAction: vi.fn(real.withdrawSeatMemberAction),
  };
});

const { ModuleAccessError } = await import('@/lib/modules/access');
const consortium = await import('@/app/[locale]/(app)/[workspace]/pipeline/[id]/consortium/actions');
const m8 = await import('@/modules/m8/server/actions');

const SESSION = {
  user: { id: 'user-1' },
  tenantId: 'tenant-1',
  role: 'TENANT_OWNER',
  workspaceIds: ['ws-1'],
  isPlatformAdmin: false,
};

const TENANT_OWNER = { tenantId: 'tenant-1', userId: 'user-1', role: 'TENANT_OWNER' };

/** M8 at `status` for tenant-1; the plan includes M8. */
function arrangeM8(status: string) {
  h.auth.mockResolvedValue(SESSION);
  h.moduleStateFindMany.mockResolvedValue([{ moduleId: 'M8', status }]);
  h.getEntitlements.mockResolvedValue({
    allowedModules: ['M8'],
    moduleLimits: {},
    seats: 6,
    workspaces: 1,
    aiCreditsMonthly: 500,
  });
}

const SEAT = 'seat-1';
const OPP = 'opp-1';
const ORG = 'org-1';

/** Every M8 write path, called the way its caller calls it. */
const WRITE_PATHS: Array<{ name: string; run: () => Promise<unknown> }> = [
  // src/app/[locale]/(app)/[workspace]/pipeline/[id]/consortium/actions.ts (Ö-4 list)
  { name: 'consortium.addSeat', run: () => consortium.addSeat(OPP, 'role-1') },
  { name: 'consortium.assignSeat', run: () => consortium.assignSeat(SEAT, ORG) },
  { name: 'consortium.confirmSeat', run: () => consortium.confirmSeat(SEAT, OPP, ORG) },
  { name: 'consortium.declineSeat', run: () => consortium.declineSeat(SEAT, OPP, ORG) },
  { name: 'consortium.recordNdaForSeat', run: () => consortium.recordNdaForSeat(SEAT, OPP, ORG) },
  { name: 'consortium.withdrawMemberFromSeat', run: () => consortium.withdrawMemberFromSeat(SEAT, OPP, ORG, 'reason') },
  // Same class, not in the card list: writes SeatCandidate rows (found in review).
  { name: 'consortium.findCandidates', run: () => consortium.findCandidates(SEAT) },
  { name: 'consortium.markOutreachStepSentAction (NG-540)', run: () => consortium.markOutreachStepSentAction('st-1') },
  { name: 'consortium.returnOutreachStepToDraftAction (NG-577)', run: () => consortium.returnOutreachStepToDraftAction('st-1') },
  // src/modules/m8/server/actions.ts (Ö-4 list)
  { name: 'm8.inviteCandidateToSeat', run: () => m8.inviteCandidateToSeat(SEAT, ORG, OPP) },
  { name: 'm8.confirmSeatAssignment', run: () => m8.confirmSeatAssignment(SEAT, OPP, ORG) },
  {
    name: 'm8.declineSeatInvitation',
    run: () => m8.declineSeatInvitation({ seatId: SEAT, opportunityId: OPP, expectedOrganizationId: ORG }),
  },
  {
    name: 'm8.setSeatMemberStage',
    run: () => m8.setSeatMemberStage({ seatId: SEAT, opportunityId: OPP, organizationId: ORG, stage: 'NDA' }),
  },
  {
    name: 'm8.recordSeatNdaAction',
    run: () => m8.recordSeatNdaAction({ seatId: SEAT, opportunityId: OPP, expectedOrganizationId: ORG }),
  },
  {
    name: 'm8.withdrawSeatMemberAction',
    run: () =>
      m8.withdrawSeatMemberAction({ seatId: SEAT, opportunityId: OPP, expectedOrganizationId: ORG, reason: 'reason' }),
  },
  // Same class, not in the card list: writes SeatCandidate rows (found in review).
  { name: 'm8.computeSeatCandidates', run: () => m8.computeSeatCandidates(OPP, SEAT) },
];

/** The consortium wrappers (Ö-1) and the inner M8 action each one calls, with the wrapper's arguments. */
const WRAPPER_PATHS: Array<{ name: string; run: () => Promise<unknown>; inner: unknown }> = [
  {
    name: 'consortium.confirmSeat → m8.confirmSeatAssignment',
    run: () => consortium.confirmSeat(SEAT, OPP, ORG),
    inner: m8.confirmSeatAssignment,
  },
  {
    name: 'consortium.declineSeat → m8.declineSeatInvitation',
    run: () => consortium.declineSeat(SEAT, OPP, ORG),
    inner: m8.declineSeatInvitation,
  },
  {
    name: 'consortium.recordNdaForSeat → m8.recordSeatNdaAction',
    run: () => consortium.recordNdaForSeat(SEAT, OPP, ORG),
    inner: m8.recordSeatNdaAction,
  },
  {
    name: 'consortium.withdrawMemberFromSeat → m8.withdrawSeatMemberAction',
    run: () => consortium.withdrawMemberFromSeat(SEAT, OPP, ORG, 'reason'),
    inner: m8.withdrawSeatMemberAction,
  },
];

beforeEach(() => {
  h.touches.length = 0;
  h.auth.mockReset();
  h.getEntitlements.mockReset();
  h.moduleStateFindMany.mockReset();
  h.requireTenantAction.mockReset();
  h.requireTenantAction.mockResolvedValue(TENANT_OWNER);
  for (const { inner } of WRAPPER_PATHS) vi.mocked(inner as () => unknown).mockClear();
});

describe('NG-555: M8 OFF refuses every M8 write before any database call', () => {
  it.each(WRITE_PATHS)('$name → MODULE_OFF, nothing written', async ({ run }) => {
    arrangeM8('OFF');
    const err = await run().then(
      () => null,
      (e: unknown) => e,
    );
    expect(err).toBeInstanceOf(ModuleAccessError);
    expect((err as InstanceType<typeof ModuleAccessError>).reason).toBe('MODULE_OFF');
    expect(h.touches).toEqual([]);
  });
});

describe('NG-555 (Ö-1): each consortium wrapper refuses on its own gate, before its inner M8 action', () => {
  it.each(WRAPPER_PATHS)('$name → MODULE_OFF, inner action never called, nothing written', async ({ run, inner }) => {
    arrangeM8('OFF');
    const err = await run().then(
      () => null,
      (e: unknown) => e,
    );
    expect(err).toBeInstanceOf(ModuleAccessError);
    expect((err as InstanceType<typeof ModuleAccessError>).reason).toBe('MODULE_OFF');
    expect(vi.mocked(inner as () => unknown)).not.toHaveBeenCalled();
    expect(h.touches).toEqual([]);
  });
});

describe('NG-555 control: M8 ON lets the same paths past the gate', () => {
  it.each(WRITE_PATHS)('$name → gate passes (any later failure is not a module refusal)', async ({ run }) => {
    arrangeM8('ON');
    const err = await run().then(
      () => null,
      (e: unknown) => e,
    );
    expect(err).not.toBeInstanceOf(ModuleAccessError);
  });
});
