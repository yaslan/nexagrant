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

beforeEach(() => {
  h.touches.length = 0;
  h.auth.mockReset();
  h.getEntitlements.mockReset();
  h.moduleStateFindMany.mockReset();
  h.requireTenantAction.mockReset();
  h.requireTenantAction.mockResolvedValue(TENANT_OWNER);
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
