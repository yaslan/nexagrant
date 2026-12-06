/**
 * NG-457 (P0 #4): an empty "Aday Bul" pass must say why. Before,  returned 
 * both when CORDIS was never imported and when nobody fit the seat, and the screen drew nothing.
 * The reason comes from  (src/modules/m8/server/matching.ts): no
 *  row at all = NO_CORDIS_DATA, otherwise NO_MATCH.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

const h = vi.hoisted(() => ({
  generateSeatCandidates: vi.fn(),
  tx: {
    consortiumSeat: { findFirst: vi.fn() },
    cordisParticipation: { findFirst: vi.fn() },
  },
}));

vi.mock("@/lib/db", () => ({
  prisma: {},
  withTenant: async (_tenantId: string, fn: (tx: unknown) => unknown) => fn(h.tx),
}));
vi.mock("@/lib/tenant", () => ({
  ForbiddenRoleError: class extends Error {},
  requireTenantAction: async () => ({ tenantId: "t1", role: "owner" }),
}));
vi.mock("next/cache", () => ({ revalidatePath: () => undefined }));
vi.mock("@/lib/scoring/consortium", () => ({ detectConflicts: async () => [] }));
vi.mock("@/modules/m8/server/matching", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/modules/m8/server/matching")>()),
  generateSeatCandidates: (...args: unknown[]) => h.generateSeatCandidates(...args),
}));
vi.mock("@/modules/m8/server/seat-transitions", () => ({
  CONFIRM_SEAT_PERMISSION: "confirm",
  canConfirmSeat: () => true,
  inviteSeatCandidate: async () => 0,
}));
vi.mock("@/modules/m8/server/actions", () => ({ confirmSeatAssignment: async () => undefined }));

const { findCandidates } = await import("@/app/[locale]/(app)/[workspace]/pipeline/[id]/consortium/actions");

beforeEach(() => {
  h.generateSeatCandidates.mockReset().mockResolvedValue([]);
  h.tx.consortiumSeat.findFirst.mockReset().mockResolvedValue({ id: "seat1", opportunityId: "opp1" });
  h.tx.cordisParticipation.findFirst.mockReset();
});

describe("findCandidates empty reason (NG-457)", () => {
  it("CORDIS never imported (no participation row) → NO_CORDIS_DATA", async () => {
    h.tx.cordisParticipation.findFirst.mockResolvedValue(null);
    await expect(findCandidates("seat1")).resolves.toEqual({ candidates: [], reason: "NO_CORDIS_DATA" });
  });

  it("CORDIS loaded, matcher found nobody → NO_MATCH", async () => {
    h.tx.cordisParticipation.findFirst.mockResolvedValue({ projectId: "p1" });
    await expect(findCandidates("seat1")).resolves.toEqual({ candidates: [], reason: "NO_MATCH" });
  });

  it("candidates found → reason null, CORDIS not asked again", async () => {
    h.generateSeatCandidates.mockResolvedValue([
      { id: "r1", seatId: "seat1", organizationId: "org-a", rank: 1, score: 70, breakdown: {} },
    ]);
    const res = await findCandidates("seat1");
    expect(res.reason).toBeNull();
    expect(res.candidates).toHaveLength(1);
    expect(h.tx.cordisParticipation.findFirst).not.toHaveBeenCalled();
  });

  it("a seat not in this tenant ran nothing → no reason", async () => {
    h.tx.consortiumSeat.findFirst.mockResolvedValue(null);
    await expect(findCandidates("seat-x")).resolves.toEqual({ candidates: [], reason: null });
    expect(h.generateSeatCandidates).not.toHaveBeenCalled();
  });
});
