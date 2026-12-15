'use server';

import { prisma } from '@/lib/db';
import { runCordisImport } from '@/lib/k2-cordis/importer';
import { cordisImportFailureCode } from '@/lib/k2-cordis/failure-codes';
import { generatePartnerProfiles } from '@/lib/k2-cordis/partnerProfileJob';
import { syncCordisBigData, aggregateCordisMetrics } from '@/lib/cordis-sync';
import { fetchLiveCordisDelta, getCordisLiveStreamLogs } from '@/lib/cordis-delta';
import { retrieveChunks, formatRagContext } from '@/lib/rag';
import { requirePlatformAdmin } from '@/lib/tenant';
import { enqueueJob } from '@/lib/jobs/enqueue';
import { withSystemScope } from '@/lib/system-scope';
import { logger } from '@/lib/logger';

/**
 * CORDIS console actions. They start imports and syncs, read the corpus
 * counters and run paid embedding queries, so each one is platform-admin only
 * (TASK-MUMJ2ERCFP964). The admin layout 404s other users, but a server action
 * is its own HTTP entry point, so the role is checked again here.
 */

export async function handleRunCordisImportAction(dataset: 'HORIZON' | 'H2020', limit?: number) {
  await requirePlatformAdmin();
  const importRes = await runCordisImport({ dataset, limit });
  if (!importRes.success) {
    // A code only: the importer keeps the raw failure in the log, the run row
    // and the alert (İNCELEME-100 Y-1, TASK-MUOBNYACFPLPF).
    return { success: false, errorCode: cordisImportFailureCode(importRes.errorCode) };
  }

  let profileRes = { updatedProfiles: 0, updatedCoParticipations: 0, durationMs: 0 };
  if (!importRes.skipped) {
    profileRes = await generatePartnerProfiles();
  }

  return {
    success: true,
    runId: importRes.runId,
    skipped: importRes.skipped || false,
    fileHash: importRes.fileHash,
    rowCounts: importRes.rowCounts,
    importDurationMs: importRes.durationMs,
    profilesUpdated: profileRes.updatedProfiles,
  };
}

export type QueueK2ImportResult =
  | { ok: true; added: boolean; month: string }
  | { ok: false; error: 'enqueue_failed' };

/**
 * NG-457: the Admin Console trigger for the K2 CORDIS import. It queues one run of the scheduled
 * job (`k2-monthly-cordis`, the same body the 04:00 UTC cron on the 1st runs: HORIZON import, then
 * the M1 partner profiles) and returns; the job worker runs it. A full dump takes minutes, so it
 * does not run inside the request. A second press while one is queued or running adds nothing
 * (`enqueueJob` dedupes on `k2-monthly-cordis:manual`); `added` says which. The queue error stays
 * in the server log, the screen gets a code.
 *
 * `replaceFailed`: a job with this key that failed for good (every attempt used) would otherwise
 * block every later press, with the screen saying "already queued". Only that failed row is
 * replaced; a queued or running job still dedupes, so `added: false` stays true.
 *
 * The audit row is written after the job is queued and is best-effort: if it fails, the job is
 * still queued, so the answer stays `ok: true` and the failure goes to the server log only.
 */
export async function handleQueueK2Import(): Promise<QueueK2ImportResult> {
  const { userId } = await requirePlatformAdmin();
  const month = new Date().toISOString().slice(0, 7);
  let added: boolean;
  try {
    ({ added } = await enqueueJob('k2-monthly-cordis', { month }, { replaceFailed: true }));
  } catch (error) {
    logger.error('[admin/cordis] k2 enqueue failed', error);
    return { ok: false, error: 'enqueue_failed' };
  }
  try {
    // Platform-admin audit row: tenantId NULL, written under system scope (as admin/partner-search).
    await withSystemScope('platform-admin', 'admin-cordis.k2_import.queued', (tx) =>
      tx.auditEvent.create({
        data: { actorId: userId, type: 'cordis.k2_import.queued', target: 'k2-monthly-cordis', data: { month, added } },
      })
    );
  } catch (error) {
    logger.error('[admin/cordis] k2 queued audit write failed; job is queued', error);
  }
  return { ok: true, added, month };
}

export async function handleGetK2Status() {
  await requirePlatformAdmin();
  const [lastRun, projectCount, orgCount, participationCount, profileCount] = await Promise.all([
    prisma.cordisImportRun.findFirst({ orderBy: { startedAt: 'desc' } }),
    prisma.cordisProject.count(),
    prisma.cordisOrganization.count(),
    prisma.cordisParticipation.count(),
    prisma.cordisPartnerProfile.count(),
  ]);

  return {
    lastRun: lastRun
      ? {
          runId: lastRun.runId,
          dataset: lastRun.dataset,
          startedAt: lastRun.startedAt,
          finishedAt: lastRun.finishedAt,
          status: lastRun.status,
          fileHash: lastRun.fileHash,
          rowCounts: lastRun.rowCounts,
          // `lastRun.error` is the importer's raw message; it stays in the DB.
        }
      : null,
    rowCounts: {
      projects: projectCount,
      organizations: orgCount,
      participations: participationCount,
      profiles: profileCount,
    },
  };
}

export async function handleRunCordisSync() {
  await requirePlatformAdmin();
  return await syncCordisBigData();
}

export async function handleGetCordisMetrics() {
  await requirePlatformAdmin();
  return await aggregateCordisMetrics();
}

export async function handleRunCordisLiveDelta(sinceDays: number = 7) {
  await requirePlatformAdmin();
  return await fetchLiveCordisDelta(sinceDays);
}

export async function handleGetCordisDeltaLogs() {
  await requirePlatformAdmin();
  return await getCordisLiveStreamLogs();
}

export async function handleTestRagQuery(query: string, topK: number = 3) {
  await requirePlatformAdmin();
  // Platform scope: this searches the shared corpus (`Chunk.tenantId IS NULL`),
  // so the embedding call is logged under PLATFORM_SCOPE_TENANT_ID rather than
  // against a tenant. See `embedText` in src/lib/llm.ts.
  const chunks = await retrieveChunks(query, topK);
  const ragPrompt = formatRagContext(chunks);
  return { chunks, ragPrompt };
}
