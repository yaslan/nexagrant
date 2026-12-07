/**
 * NG-457 (P0 #4, B/O1 follow-up): an empty "Aday Bul" pass must say why.
 * The reason comes from emptySeatMatchReason (src/modules/m8/server/matching.ts) and asks the
 * matcher's own question: is there a CORDIS project under this topic's call prefix that has
 * participations? Yes = NO_MATCH (data for the topic exists, nobody fits). No = NO_CORDIS_DATA
 * (the import never covered this topic, including a partial import of other topics only).
 * An unresolved topic has no prefix, so it answers NO_MATCH.
 * The tx here is a fake: the cordisProjectTopic mock stands for the real `some: {}` filter, and
 * the tests assert the filter arguments so the query stays the one the matcher reads.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

const h = vi.hoisted(() => ({
  generateSeatCandidates: vi.fn(),
  tx: {
    consortiumSeat: { findFirst: vi.fn() },
    opportunity: { findFirst: vi.fn() },
    topic: { findFirst: vi.fn() },
    cordisProjectTopic: { findFirst: vi.fn() },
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
  h.tx.opportunity.findFirst.mockReset().mockResolvedValue({ topicId: "HORIZON-CL5-2026-01-D2-01" });
  h.tx.topic.findFirst.mockReset().mockResolvedValue({ identifier: "HORIZON-CL5-2026-01-D2-01", callId: null, eligibility: null });
  h.tx.cordisProjectTopic.findFirst.mockReset();
});

describe("findCandidates empty reason (NG-457)", () => {
  it("CORDIS never imported (no project under the topic prefix) → NO_CORDIS_DATA", async () => {
    h.tx.cordisProjectTopic.findFirst.mockResolvedValue(null);
    await expect(findCandidates("seat1")).resolves.toEqual({ candidates: [], reason: "NO_CORDIS_DATA" });
    // The question is the matcher's: the prefix (first three parts) and a participation on the project.
    expect(h.tx.cordisProjectTopic.findFirst).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { topicCode: { startsWith: "HORIZON-CL5-2026" }, project: { participations: { some: {} } } },
      })
    );
  });

  it("this topic's projects have participations, matcher found nobody → NO_MATCH", async () => {
    h.tx.cordisProjectTopic.findFirst.mockResolvedValue({ projectId: "p1" });
    await expect(findCandidates("seat1")).resolves.toEqual({ candidates: [], reason: "NO_MATCH" });
  });

  it("unresolved topic (no prefix) → NO_MATCH, and CORDIS is not asked", async () => {
    h.tx.opportunity.findFirst.mockResolvedValue({ topicId: null });
    await expect(findCandidates("seat1")).resolves.toEqual({ candidates: [], reason: "NO_MATCH" });
    expect(h.tx.cordisProjectTopic.findFirst).not.toHaveBeenCalled();
  });

  it("candidates found → reason null, CORDIS not asked again", async () => {
    h.generateSeatCandidates.mockResolvedValue([
      { id: "r1", seatId: "seat1", organizationId: "org-a", rank: 1, score: 70, breakdown: {} },
    ]);
    const res = await findCandidates("seat1");
    expect(res.reason).toBeNull();
    expect(res.candidates).toHaveLength(1);
    expect(h.tx.cordisProjectTopic.findFirst).not.toHaveBeenCalled();
  });

  it("a seat not in this tenant ran nothing → no reason", async () => {
    h.tx.consortiumSeat.findFirst.mockResolvedValue(null);
    await expect(findCandidates("seat-x")).resolves.toEqual({ candidates: [], reason: null });
    expect(h.generateSeatCandidates).not.toHaveBeenCalled();
  });
});
