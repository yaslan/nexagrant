/**
 * NG-457 (P0 #4, B/O1 follow-up): an empty "Aday Bul" pass must say why.
 * The reason comes from emptySeatMatchReason (src/modules/m8/server/matching.ts) and asks the
 * matcher's own two questions: are there CORDIS projects under this topic's call prefix, and do
 * those projects have participations? Projects and participations = NO_MATCH (data for the topic
 * exists, nobody fits). No projects, or none with participations = NO_CORDIS_DATA (the import never
 * covered this topic). An unresolved topic has no prefix: then it is NO_TOPIC (NG-473).
 * NG-473: an unresolved topic (no prefix) is NO_TOPIC whatever the import state, because the
 * CORDIS import cannot fix it. Priority: NO_TOPIC > NO_CORDIS_DATA > NO_MATCH.
 * The tx here is a fake: each mock returns what the real query would return; the tests assert the
 * query arguments so they stay the ones the matcher reads.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

const h = vi.hoisted(() => ({
  generateSeatCandidates: vi.fn(),
  tx: {
    consortiumSeat: { findFirst: vi.fn() },
    opportunity: { findFirst: vi.fn() },
    topic: { findFirst: vi.fn() },
    cordisProjectTopic: { findMany: vi.fn() },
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
// NG-555: the M8 write gate is covered by tests/modules/m8-write-gate.test.ts; here it lets writes through.
vi.mock("@/lib/modules/access", () => ({ assertModuleWrite: async () => undefined }));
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
  h.tx.cordisProjectTopic.findMany.mockReset();
  h.tx.cordisParticipation.findFirst.mockReset();
});

describe("findCandidates empty reason (NG-457)", () => {
  it("CORDIS never imported (no project under the topic prefix) → NO_CORDIS_DATA", async () => {
    h.tx.cordisProjectTopic.findMany.mockResolvedValue([]);
    await expect(findCandidates("seat1")).resolves.toEqual({ candidates: [], reason: "NO_CORDIS_DATA" });
    // The question is the matcher's: projects under the prefix (first three parts of the identifier).
    expect(h.tx.cordisProjectTopic.findMany).toHaveBeenCalledWith(
      expect.objectContaining({ where: { topicCode: { startsWith: "HORIZON-CL5-2026" } } })
    );
    expect(h.tx.cordisParticipation.findFirst).not.toHaveBeenCalled();
  });

  it("partial import: this topic's projects are listed but have no participations → NO_CORDIS_DATA", async () => {
    h.tx.cordisProjectTopic.findMany.mockResolvedValue([{ projectId: "p1" }]);
    h.tx.cordisParticipation.findFirst.mockResolvedValue(null);
    await expect(findCandidates("seat1")).resolves.toEqual({ candidates: [], reason: "NO_CORDIS_DATA" });
    expect(h.tx.cordisParticipation.findFirst).toHaveBeenCalledWith(
      expect.objectContaining({ where: { projectId: { in: ["p1"] } } })
    );
  });

  it("this topic's projects have participations, matcher found nobody → NO_MATCH", async () => {
    h.tx.cordisProjectTopic.findMany.mockResolvedValue([{ projectId: "p1" }]);
    h.tx.cordisParticipation.findFirst.mockResolvedValue({ projectId: "p1" });
    await expect(findCandidates("seat1")).resolves.toEqual({ candidates: [], reason: "NO_MATCH" });
  });

  it("unresolved topic (no prefix) and CORDIS never imported (no participation at all) → NO_TOPIC", async () => {
    h.tx.opportunity.findFirst.mockResolvedValue({ topicId: null });
    h.tx.cordisParticipation.findFirst.mockResolvedValue(null);
    await expect(findCandidates("seat1")).resolves.toEqual({ candidates: [], reason: "NO_TOPIC" });
    expect(h.tx.cordisProjectTopic.findMany).not.toHaveBeenCalled();
  });

  it("unresolved topic (no prefix) but CORDIS has data → NO_TOPIC (the topic is the problem, not the import)", async () => {
    h.tx.opportunity.findFirst.mockResolvedValue({ topicId: null });
    h.tx.cordisParticipation.findFirst.mockResolvedValue({ projectId: "p9" });
    await expect(findCandidates("seat1")).resolves.toEqual({ candidates: [], reason: "NO_TOPIC" });
    expect(h.tx.cordisProjectTopic.findMany).not.toHaveBeenCalled();
  });

  it("topic row with an empty identifier (no prefix) → NO_TOPIC even with CORDIS data", async () => {
    h.tx.topic.findFirst.mockResolvedValue({ identifier: "", callId: null, eligibility: null });
    h.tx.cordisParticipation.findFirst.mockResolvedValue({ projectId: "p9" });
    await expect(findCandidates("seat1")).resolves.toEqual({ candidates: [], reason: "NO_TOPIC" });
    expect(h.tx.cordisProjectTopic.findMany).not.toHaveBeenCalled();
  });

  it("candidates found → reason null, CORDIS not asked again", async () => {
    h.generateSeatCandidates.mockResolvedValue([
      { id: "r1", seatId: "seat1", organizationId: "org-a", rank: 1, score: 70, breakdown: {} },
    ]);
    const res = await findCandidates("seat1");
    expect(res.reason).toBeNull();
    expect(res.candidates).toHaveLength(1);
    expect(h.tx.cordisProjectTopic.findMany).not.toHaveBeenCalled();
  });

  it("a seat not in this tenant ran nothing → no reason", async () => {
    h.tx.consortiumSeat.findFirst.mockResolvedValue(null);
    await expect(findCandidates("seat-x")).resolves.toEqual({ candidates: [], reason: null });
    expect(h.generateSeatCandidates).not.toHaveBeenCalled();
  });
});
