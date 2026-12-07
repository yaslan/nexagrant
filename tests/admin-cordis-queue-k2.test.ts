import { describe, test, expect, vi, beforeEach } from "vitest";

/**
 * NG-457 (P0 #4): the Admin Console CORDIS trigger queues the scheduled K2 job
 * () instead of running the import inside the request. The
 * worker that serves the cron runs it; the request only adds the job. A second
 * press while one is queued or running adds nothing (enqueueJob dedupes on
 * ).
 */

const m = vi.hoisted(() => ({
  requirePlatformAdmin: vi.fn(),
  enqueueJob: vi.fn(),
  runCordisImport: vi.fn(),
  generatePartnerProfiles: vi.fn(),
  auditCreate: vi.fn(),
}));

vi.mock("@/lib/tenant", () => ({ requirePlatformAdmin: m.requirePlatformAdmin }));
vi.mock("@/lib/jobs/enqueue", () => ({ enqueueJob: m.enqueueJob }));
vi.mock("@/lib/k2-cordis/importer", () => ({ runCordisImport: m.runCordisImport }));
vi.mock("@/lib/k2-cordis/partnerProfileJob", () => ({ generatePartnerProfiles: m.generatePartnerProfiles }));
vi.mock("@/lib/system-scope", () => ({
  withSystemScope: vi.fn(async (_s: string, _r: string, fn: (tx: unknown) => unknown) =>
    fn({ auditEvent: { create: m.auditCreate } })
  ),
}));
vi.mock("@/lib/db", () => ({ prisma: {} }));
vi.mock("@/lib/cordis-sync", () => ({ syncCordisBigData: vi.fn(), aggregateCordisMetrics: vi.fn() }));
vi.mock("@/lib/cordis-delta", () => ({ fetchLiveCordisDelta: vi.fn(), getCordisLiveStreamLogs: vi.fn() }));
vi.mock("@/lib/rag", () => ({ retrieveChunks: vi.fn(), formatRagContext: vi.fn() }));
vi.mock("@/lib/logger", () => ({ logger: { error: vi.fn(), info: vi.fn(), warn: vi.fn() } }));

const cordis = await import("@/app/[locale]/admin/cordis/actions");

beforeEach(() => {
  vi.clearAllMocks();
  m.requirePlatformAdmin.mockResolvedValue({ userId: "u-admin" });
  m.enqueueJob.mockResolvedValue({ job: { id: "1" }, added: true });
});

describe("handleQueueK2Import (NG-457)", () => {
  test("queues k2-monthly-cordis for the current UTC month and runs no import in the request", async () => {
    const res = await cordis.handleQueueK2Import();

    expect(res).toEqual({ ok: true, added: true, month: new Date().toISOString().slice(0, 7) });
    expect(m.enqueueJob).toHaveBeenCalledWith(
      "k2-monthly-cordis",
      { month: new Date().toISOString().slice(0, 7) },
      { replaceFailed: true }
    );
    expect(m.runCordisImport).not.toHaveBeenCalled();
    expect(m.generatePartnerProfiles).not.toHaveBeenCalled();
    expect(m.auditCreate).toHaveBeenCalledWith(
      expect.objectContaining({ data: expect.objectContaining({ actorId: "u-admin", type: "cordis.k2_import.queued" }) })
    );
  });

  test("a job already queued or running is reported as not added", async () => {
    m.enqueueJob.mockResolvedValue({ job: { id: "1" }, added: false });
    await expect(cordis.handleQueueK2Import()).resolves.toMatchObject({ ok: true, added: false });
  });

  test("a job that failed for good is replaced, so the press queues it (added: true, not 'already queued')", async () => {
    // enqueueJob with replaceFailed deletes the failed row and inserts a new one: added is true.
    m.enqueueJob.mockResolvedValue({ job: { id: "2" }, added: true });
    await expect(cordis.handleQueueK2Import()).resolves.toMatchObject({ ok: true, added: true });
    expect(m.enqueueJob.mock.calls[0]?.[2]).toEqual({ replaceFailed: true });
  });

  test("the queued job stays ok when the audit row cannot be written; the failure is logged, not returned", async () => {
    m.auditCreate.mockRejectedValueOnce(new Error("audit table locked password=secret"));
    const res = await cordis.handleQueueK2Import();
    expect(res).toMatchObject({ ok: true, added: true });
    expect(JSON.stringify(res)).not.toContain("secret");
    expect(m.enqueueJob).toHaveBeenCalledTimes(1);
  });

  test("a queue that cannot be reached is a code, not the raw error", async () => {
    m.enqueueJob.mockRejectedValue(new Error("connect ECONNREFUSED 10.0.0.5:5432 password=secret"));
    const res = await cordis.handleQueueK2Import();
    expect(res).toEqual({ ok: false, error: "enqueue_failed" });
    expect(JSON.stringify(res)).not.toContain("secret");
  });

  test("refuses a non platform admin before touching the queue", async () => {
    m.requirePlatformAdmin.mockRejectedValue(Object.assign(new Error("no"), { code: "PLATFORM_ADMIN_REQUIRED" }));
    await expect(cordis.handleQueueK2Import()).rejects.toMatchObject({ code: "PLATFORM_ADMIN_REQUIRED" });
    expect(m.enqueueJob).not.toHaveBeenCalled();
  });
});
