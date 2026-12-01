import fs from 'node:fs';
import path from 'node:path';
import crypto from 'crypto';
import unzipper from 'unzipper';
import type { Prisma } from '@prisma/client';
import { prisma } from '@/lib/db';
import {
  mapProjectRow,
  mapOrganizationAndParticipationRow,
  mapTopicRow,
  mapSciVocRow,
  ParsedCordisProject,
  ParsedCordisOrganization,
  ParsedCordisParticipation,
  ParsedCordisTopic,
  ParsedCordisSciVoc,
  RawCsvRow,
} from './cordisSchema';
import { errorMessage } from '@/lib/errors';
import { isPresentId } from '@/lib/required-id';
import { logger } from '@/lib/logger';
import type { CordisImportFailureCode } from './failure-codes';
import { recordRawFetch } from './raw-fetch';
import { parseCordisCsv, type CordisCsvMalformed } from './csv';
import { recordAlert } from '@/lib/observability/system-alert';
import {
  upsertOrganizationRows,
  upsertParticipationRows,
  upsertProjectRows,
  upsertSciVocRows,
  upsertTopicRows,
} from './write-batches';

export interface CordisImportOptions {
  dataset: 'HORIZON' | 'H2020';
  url?: string;
  localZipPath?: string;
  limit?: number;
  dryRun?: boolean;
  /**
   * Share of a file's records that may be unreadable or dangling before the run
   * is failed. Defaults to `MAX_SKIPPED_RATIO`.
   */
  maxSkippedRatio?: number;
}

/** Records one CSV lost, and why, so a run can never lose them quietly. */
export interface CordisFileSkips {
  file: string;
  /** Data records in the file (header excluded). */
  records: number;
  skipped: number;
  /** First few reasons, with the 1-based line when the parser knows it. */
  samples: Array<{ line?: number; reason: string }>;
}

export interface CordisImportResult {
  success: boolean;
  skipped?: boolean;
  runId: string;
  fileHash?: string;
  rowCounts: {
    projects: number;
    organizations: number;
    participations: number;
    topics: number;
    scivocs: number;
  };
  durationMs: number;
  /**
   * Why a failed run failed, as a fixed code. The raw message (SQL, file
   * paths, CSV lines) goes only to the log, the run row and the alert: this
   * result reaches the admin console through a server action (İNCELEME-100
   * Y-1, TASK-MUOBNYACFPLPF).
   */
  errorCode?: CordisImportFailureCode;
  /** Per-file records that were not imported. Present whenever the files were read. */
  skippedRecords?: CordisFileSkips[];
}

/** Thrown when a file lost more records than `maxSkippedRatio` allows. */
class CordisSkipLimitError extends Error {}

/**
 * The default for `maxSkippedRatio`: 0.1 % of a file, i.e. about 23 of the
 * 23,613 HORIZON projects. The parser reads the whole real dump with nothing
 * skipped, so anything above this is a format change upstream, and importing
 * the remainder would hand M1 a quietly incomplete dataset — the run fails
 * instead and says which file and which lines (TASK-MUMH7CVD8P2J0).
 */
export const MAX_SKIPPED_RATIO = 0.001;

const SKIP_SAMPLE_LIMIT = 5;

const DATASET_URLS = {
  HORIZON: 'https://cordis.europa.eu/data/cordis-HORIZONprojects-csv.zip',
  H2020: 'https://cordis.europa.eu/data/cordis-h2020projects-csv.zip',
};

/**
 * Where a downloaded archive lands, relative to the project root.
 *
 * The download path is carried around as a bare *file name* and only ever turned
 * into a real path by the two helpers below. That is not cosmetic: turbopack
 * analyses `fs` calls statically, and an `fs.existsSync(someStringVariable)` it
 * cannot bound makes it trace the **whole project** into the server bundle.
 * `next build` said so four times over, and `.next/standalone` was carrying
 * `docs/` (91 MB), `test-artifacts/` (24 MB), `tests/`, `scripts/` and every
 * source file as a result. Rebuilding the path as
 * `path.join(process.cwd(), CORDIS_TMP_DIR, name)` is the shape the analyzer can
 * bound — it is the first remedy the warning itself suggests — so the trace stops
 * at this one folder.
 */
const CORDIS_TMP_DIR = 'tmp_cordis';

/** Absolute path of `fileName` inside the CORDIS scratch folder. */
function cordisTmpPath(fileName: string): string {
  return path.join(process.cwd(), CORDIS_TMP_DIR, path.basename(fileName));
}

/**
 * Deletes a downloaded archive. A no-op when the run read a local zip instead
 * (nothing was downloaded, so there is nothing of ours to clean up) or when the
 * file is already gone.
 */
function removeTempZip(fileName: string | null): void {
  if (!fileName) return;
  const zipPath = path.join(process.cwd(), CORDIS_TMP_DIR, path.basename(fileName));
  if (fs.existsSync(zipPath)) fs.unlinkSync(zipPath);
}

/**
 * Downloads URL or opens file stream and computes SHA256 hash
 */
async function getZipFileAndHash(options: CordisImportOptions): Promise<{
  zipPath: string;
  /** File name inside CORDIS_TMP_DIR when the archive was downloaded, else null. */
  tempFileName: string | null;
  fileHash: string;
  /** Where the bytes came from — a URL, or the local path when one was given. */
  origin: string;
  sizeBytes: number;
}> {
  if (options.localZipPath) {
    const resolvedPath = path.isAbsolute(options.localZipPath)
      ? options.localZipPath
      : path.resolve(/*turbopackIgnore: true*/ process.cwd(), options.localZipPath);

    if (fs.existsSync(resolvedPath)) {
      const fileBuffer = fs.readFileSync(resolvedPath);
      const fileHash = crypto.createHash('sha256').update(fileBuffer).digest('hex');
      return {
        zipPath: resolvedPath,
        tempFileName: null,
        fileHash,
        origin: options.localZipPath,
        sizeBytes: fileBuffer.byteLength,
      };
    }
  }

  const url = options.url || DATASET_URLS[options.dataset];
  const response = await fetch(url);
  if (!response.ok || !response.body) {
    throw new Error(`Failed to download CORDIS zip from ${url}: ${response.statusText}`);
  }

  const arrayBuffer = await response.arrayBuffer();
  const buffer = Buffer.from(arrayBuffer);
  const fileHash = crypto.createHash('sha256').update(buffer).digest('hex');

  const tmpDir = path.join(process.cwd(), CORDIS_TMP_DIR);
  if (!fs.existsSync(tmpDir)) {
    fs.mkdirSync(tmpDir, { recursive: true });
  }

  const tempFileName = `${options.dataset.toLowerCase()}_${Date.now()}.zip`;
  fs.writeFileSync(cordisTmpPath(tempFileName), buffer);

  return {
    zipPath: cordisTmpPath(tempFileName),
    tempFileName,
    fileHash,
    origin: url,
    sizeBytes: buffer.byteLength,
  };
}

/**
 * Reads one CSV out of the archive and maps its rows. Nothing is dropped
 * silently: a record the parser could not split into the header's columns, or
 * one the mapper refused (no id), is counted in the returned `skips`.
 */
async function readCsvEntry<T>(
  entry: unzipper.File,
  file: string,
  rowMapper: (row: RawCsvRow) => T | null
): Promise<{ items: T[]; skips: CordisFileSkips }> {
  const { rows, malformed } = parseCordisCsv((await entry.buffer()).toString('utf8'));
  const skips: CordisFileSkips = {
    file,
    records: rows.length + malformed.length,
    skipped: malformed.length,
    samples: malformed.slice(0, SKIP_SAMPLE_LIMIT).map((m: CordisCsvMalformed) => ({ ...m })),
  };

  const items: T[] = [];
  for (const row of rows) {
    const mapped = rowMapper(row);
    if (mapped) {
      items.push(mapped);
    } else {
      skips.skipped++;
      if (skips.samples.length < SKIP_SAMPLE_LIMIT) skips.samples.push({ reason: 'row has no id' });
    }
  }
  return { items, skips };
}

/**
 * Drops rows that point at a project the run did not read — they would break
 * the whole run on the participation/topic foreign key — and counts them as
 * skipped in `skips`.
 */
function keepKnownProjects<T>(
  items: T[],
  projectIdOf: (item: T) => string,
  knownProjectIds: Set<string>,
  skips: CordisFileSkips
): T[] {
  const kept: T[] = [];
  for (const item of items) {
    const projectId = projectIdOf(item);
    if (knownProjectIds.has(projectId)) {
      kept.push(item);
    } else {
      skips.skipped++;
      if (skips.samples.length < SKIP_SAMPLE_LIMIT) {
        skips.samples.push({ reason: `unknown project ${projectId}` });
      }
    }
  }
  return kept;
}

/** `{ 'project.csv': 0, … }` — the shape kept in `CordisImportRun.rowCounts`. */
function skippedByFile(skips: CordisFileSkips[]): Record<string, number> {
  return Object.fromEntries(skips.map((x) => [x.file, x.skipped]));
}

/** Throws when any file lost more records than the budget allows. */
function assertSkipBudget(skips: CordisFileSkips[], maxSkippedRatio: number): void {
  const over = skips.filter((s) => s.skipped > Math.floor(s.records * maxSkippedRatio));
  if (over.length === 0) return;
  const detail = over
    .map(
      (s) =>
        `${s.file}: ${s.skipped}/${s.records} skipped (${s.samples
          .map((x) => (x.line ? `line ${x.line}: ${x.reason}` : x.reason))
          .join('; ')})`
    )
    .join(' | ');
  throw new CordisSkipLimitError(
    `CORDIS dump rejected: skipped records over the ${maxSkippedRatio * 100}% limit — ${detail}`
  );
}

/**
 * Rows per write statement. Each batch is one statement (see write-batches.ts), so
 * it is atomic on its own and no interactive-transaction timeout applies.
 */
const WRITE_BATCH_SIZE = 1000;

/** The archive's CSV entries the importer reads. Topics and SciVocs are optional. */
interface CordisZipFiles {
  project: unzipper.File;
  org: unzipper.File;
  topic: unzipper.File | undefined;
  scivoc: unzipper.File | undefined;
}

/** What pass 1 learned about the dump: counts, the skip ledger, and the scope pass 2 reuses. */
interface CordisScan {
  /** `--limit`: keep the first N projects. */
  limit: number | undefined;
  /** Projects in scope (after `limit`). Rows of other projects are dropped as out of scope. */
  projectIds: Set<string>;
  projectCount: number;
  organizationCount: number;
  participationCount: number;
  topicCount: number;
  scivocCount: number;
  skips: CordisFileSkips[];
}

/** Keeps the items that belong to an in-scope project. */
function scopeItems<T>(
  items: T[],
  projectIdOf: (item: T) => string,
  scope: Pick<CordisScan, 'limit' | 'projectIds'>,
  skips: CordisFileSkips
): T[] {
  // With a limit, rows of projects outside the slice are expected, not skipped.
  return scope.limit
    ? items.filter((item) => scope.projectIds.has(projectIdOf(item)))
    : keepKnownProjects(items, projectIdOf, scope.projectIds, skips);
}

/** A skip ledger for a pass that only writes: pass 1 already settled the skips. */
function unrecordedSkips(file: string): CordisFileSkips {
  return { file, records: 0, skipped: 0, samples: [] };
}

async function scanProjects(
  file: unzipper.File,
  dataset: 'HORIZON' | 'H2020',
  limit: number | undefined
): Promise<Pick<CordisScan, 'projectIds' | 'projectCount'> & { skips: CordisFileSkips }> {
  const read = await readCsvEntry<ParsedCordisProject>(file, 'project.csv', (row) =>
    mapProjectRow(row, dataset)
  );
  const items = limit ? read.items.slice(0, limit) : read.items;
  return {
    projectIds: new Set(items.map((p) => p.id)),
    projectCount: items.length,
    skips: read.skips,
  };
}

async function scanOrganizationsAndParticipations(
  file: unzipper.File,
  scope: Pick<CordisScan, 'limit' | 'projectIds'>
): Promise<{ organizationCount: number; participationCount: number; skips: CordisFileSkips }> {
  const read = await readCsvEntry<{
    organization: ParsedCordisOrganization;
    participation: ParsedCordisParticipation;
  }>(file, 'organization.csv', mapOrganizationAndParticipationRow);
  const kept = scopeItems(read.items, (op) => op.participation.projectId, scope, read.skips);
  return {
    organizationCount: new Set(kept.map((op) => op.organization.organisationId)).size,
    participationCount: kept.length,
    skips: read.skips,
  };
}

/**
 * Pass 1 of runCordisImport: reads every CSV in turn, keeps only the counts, the
 * skip ledger and the project ids, and drops each file's rows before the next one
 * is read.
 */
async function scanCordisFiles(
  files: CordisZipFiles,
  dataset: 'HORIZON' | 'H2020',
  limit: number | undefined
): Promise<CordisScan> {
  const projects = await scanProjects(files.project, dataset, limit);
  const scope = { limit, projectIds: projects.projectIds };
  const orgs = await scanOrganizationsAndParticipations(files.org, scope);

  const skips: CordisFileSkips[] = [projects.skips, orgs.skips];
  let topicCount = 0;
  if (files.topic) {
    const read = await readCsvEntry<ParsedCordisTopic>(files.topic, 'topics.csv', mapTopicRow);
    topicCount = scopeItems(read.items, (t) => t.projectId, scope, read.skips).length;
    skips.push(read.skips);
  }
  let scivocCount = 0;
  if (files.scivoc) {
    const read = await readCsvEntry<ParsedCordisSciVoc>(files.scivoc, 'euroSciVoc.csv', mapSciVocRow);
    scivocCount = scopeItems(read.items, (sv) => sv.projectId, scope, read.skips).length;
    skips.push(read.skips);
  }

  return {
    limit,
    projectIds: projects.projectIds,
    projectCount: projects.projectCount,
    organizationCount: orgs.organizationCount,
    participationCount: orgs.participationCount,
    topicCount,
    scivocCount,
    skips,
  };
}

/** Pass 2: projects first, so the foreign keys of everything after them resolve. */
async function writeProjects(
  file: unzipper.File,
  dataset: 'HORIZON' | 'H2020',
  limit: number | undefined
): Promise<void> {
  const read = await readCsvEntry<ParsedCordisProject>(file, 'project.csv', (row) =>
    mapProjectRow(row, dataset)
  );
  const projects = limit ? read.items.slice(0, limit) : read.items;
  for (let i = 0; i < projects.length; i += WRITE_BATCH_SIZE) {
    await upsertProjectRows(projects.slice(i, i + WRITE_BATCH_SIZE));
  }
}

/** Pass 2: organizations before participations, both from one read of organization.csv. */
async function writeOrganizationsAndParticipations(file: unzipper.File, scan: CordisScan): Promise<void> {
  const read = await readCsvEntry<{
    organization: ParsedCordisOrganization;
    participation: ParsedCordisParticipation;
  }>(file, 'organization.csv', mapOrganizationAndParticipationRow);
  const kept = scopeItems(
    read.items,
    (op) => op.participation.projectId,
    scan,
    unrecordedSkips('organization.csv')
  );

  const orgsMap = new Map<string, ParsedCordisOrganization>();
  const participations: ParsedCordisParticipation[] = [];
  for (const item of kept) {
    orgsMap.set(item.organization.organisationId, item.organization);
    participations.push(item.participation);
  }
  const organizations = Array.from(orgsMap.values());

  // 2. Organizations
  for (let i = 0; i < organizations.length; i += WRITE_BATCH_SIZE) {
    await upsertOrganizationRows(organizations.slice(i, i + WRITE_BATCH_SIZE));
  }

  // 3. Participations
  for (let i = 0; i < participations.length; i += WRITE_BATCH_SIZE) {
    await upsertParticipationRows(participations.slice(i, i + WRITE_BATCH_SIZE));
  }
}

/** Pass 2: topics. */
async function writeTopics(file: unzipper.File, scan: CordisScan): Promise<void> {
  const read = await readCsvEntry<ParsedCordisTopic>(file, 'topics.csv', mapTopicRow);
  const topics = scopeItems(read.items, (t) => t.projectId, scan, unrecordedSkips('topics.csv'));
  for (let i = 0; i < topics.length; i += WRITE_BATCH_SIZE) {
    await upsertTopicRows(topics.slice(i, i + WRITE_BATCH_SIZE));
  }
}

/** Pass 2: SciVocs. */
async function writeSciVocs(file: unzipper.File, scan: CordisScan): Promise<void> {
  const read = await readCsvEntry<ParsedCordisSciVoc>(file, 'euroSciVoc.csv', mapSciVocRow);
  const scivocs = scopeItems(read.items, (sv) => sv.projectId, scan, unrecordedSkips('euroSciVoc.csv'));
  for (let i = 0; i < scivocs.length; i += WRITE_BATCH_SIZE) {
    await upsertSciVocRows(scivocs.slice(i, i + WRITE_BATCH_SIZE));
  }
}

/**
 * A run still RUNNING this long after it started did not finish. A full HORIZON
 * import takes about 4 minutes, so two hours is far past any real run.
 */
export const STALE_RUN_MS = 2 * 60 * 60 * 1000;

/**
 * Marks runs stuck in RUNNING as FAILED and raises a SystemAlert for them.
 *
 * A process killed mid-import (the 4 GB heap OOM, a host reboot) never reaches the
 * catch block that writes FAILED, so its row stays RUNNING for ever and nothing
 * says so (NG-45). Every import calls this first, so the next run after a crash
 * closes the orphan and reports it.
 */
export async function sweepStaleCordisRuns(now: Date = new Date()): Promise<number> {
  const cutoff = new Date(now.getTime() - STALE_RUN_MS);
  const stale = await prisma.cordisImportRun.findMany({
    where: { status: 'RUNNING', startedAt: { lt: cutoff } },
    select: { runId: true, dataset: true, startedAt: true },
  });
  if (stale.length === 0) return 0;

  // One guarded row at a time: a `where` key that is undefined drops out of Prisma's
  // filter and would rewrite every RUNNING run (the B-1 shape; tests/where-guard-src.test.ts).
  // The status guard keeps a run that finished between the read and this write intact,
  // and the alert is raised only for a row this sweep actually closed.
  let closed = 0;
  for (const run of stale) {
    if (!isPresentId(run.runId)) continue;
    const result = await prisma.cordisImportRun.updateMany({
      where: { runId: run.runId, status: 'RUNNING' },
      data: {
        status: 'FAILED',
        finishedAt: now,
        error: 'Stale RUNNING: no finish was recorded (process killed before it could write FAILED).',
      },
    });
    if (result.count !== 1) continue;
    closed++;
    await recordAlert({
      level: 'error',
      source: 'k2_cordis_import',
      message: `CORDIS ${run.dataset} import run stayed RUNNING since ${run.startedAt.toISOString()} and was marked FAILED.`,
      meta: { runId: run.runId, dataset: run.dataset, startedAt: run.startedAt.toISOString() },
      dedupeKey: `k2:cordis-import-stale:${run.dataset}`,
    });
  }
  return closed;
}

/**
 * Writes a run's final status (SUCCESS or FAILED), but only while its row is
 * still RUNNING.
 *
 * `sweepStaleCordisRuns` (another import's start) turns a run older than
 * STALE_RUN_MS into FAILED and alerts for it. Without this guard the slow run,
 * when it did finish, would write SUCCESS over that FAILED: a closed alert for a
 * run the table now calls a success (NG-408, review NG-406 K2-3). The swept row
 * keeps its FAILED status and error; this run's outcome goes to the log instead.
 * The catch block's FAILED write is guarded the same way (NG-413, review NG-408
 * bulgu 2): a swept run that then throws keeps the sweep's error text.
 * `updateMany` because a guarded `update` that matches nothing throws, and the
 * catch below would then report an import whose rows did land as failed.
 */
async function closeRunningRun(
  runId: string | undefined,
  data: Prisma.CordisImportRunUpdateManyMutationInput
): Promise<void> {
  // An undefined runId would drop out of the where and close every RUNNING run.
  if (!isPresentId(runId)) return;
  const result = await prisma.cordisImportRun.updateMany({
    where: { runId, status: 'RUNNING' },
    data,
  });
  if (result.count !== 1) {
    logger.warn('[k2-cordis] run was no longer RUNNING at close; its status was left as it was', {
      runId,
      attemptedStatus: data.status,
    });
  }
}

/** The SUCCESS finish of a run: see `closeRunningRun`. */
async function finishRunningRun(
  runId: string,
  data: { fileHash: string; rowCounts: Prisma.InputJsonValue }
): Promise<void> {
  await closeRunningRun(runId, { status: 'SUCCESS', finishedAt: new Date(), ...data });
}

/**
 * Main ingestion function for CORDIS bulk ZIP datasets
 */
export async function runCordisImport(options: CordisImportOptions): Promise<CordisImportResult> {
  const startTime = Date.now();
  const dataset = options.dataset;

  // Close RUNNING orphans left by a killed run before this one starts (NG-45).
  // A sweep failure must not block the import itself.
  if (!options.dryRun) {
    try {
      await sweepStaleCordisRuns();
    } catch (err) {
      logger.error('[k2-cordis] stale-run sweep failed', err, { dataset });
    }
  }

  let runRecord: { runId: string } | null = null;
  try {
    runRecord = await prisma.cordisImportRun.create({
      data: {
        dataset,
        status: 'RUNNING',
        startedAt: new Date(),
      },
    });
  } catch (err) {
    if (!options.dryRun) {
      throw err;
    }
    runRecord = { runId: `dry-run-${Date.now()}` };
  }

  let tempZipName: string | null = null;
  let fileSkips: CordisFileSkips[] | undefined;

  try {
    const { zipPath, tempFileName, fileHash, origin, sizeBytes } = await getZipFileAndHash(options);
    tempZipName = tempFileName;

    // CLAUDE.md rule 6: keep the raw upstream answer before normalizing it.
    // The archive itself is far too large for a Json column, so the row records
    // what it was and where it came from, hashed on the real bytes. Keyed on
    // that hash, so re-running against an unchanged dataset writes nothing.
    await recordRawFetch({
      source: 'cordis_bulk',
      key: dataset,
      hash: fileHash,
      storageUrl: origin,
      payload: {
        dataset,
        origin,
        sizeBytes,
        contentType: 'application/zip',
        fetchedAt: new Date().toISOString(),
      },
    });

    // Hash check: check if the last successful run used the same zip hash
    let latestSuccessRun: { fileHash: string | null } | null = null;
    try {
      latestSuccessRun = await prisma.cordisImportRun.findFirst({
        where: { dataset, status: 'SUCCESS' },
        orderBy: { finishedAt: 'desc' },
      });
    } catch (_e) {
      // Ignore DB find error in dry-run/offline mode
    }

    if (latestSuccessRun && latestSuccessRun.fileHash === fileHash && !options.limit) {
      if (runRecord?.runId) {
        await finishRunningRun(runRecord.runId, {
          fileHash,
          rowCounts: { message: 'Zaten güncel (File hash unchanged)' },
        });
      }

      removeTempZip(tempZipName);

      return {
        success: true,
        skipped: true,
        runId: runRecord?.runId || 'run-skipped',
        fileHash,
        rowCounts: { projects: 0, organizations: 0, participations: 0, topics: 0, scivocs: 0 },
        durationMs: Date.now() - startTime,
      };
    }

    // Extract directory in memory using unzipper
    const directory = await unzipper.Open.file(zipPath);

    const projectFile = directory.files.find((f) => f.path.endsWith('project.csv'));
    const orgFile = directory.files.find((f) => f.path.endsWith('organization.csv'));
    const topicFile = directory.files.find((f) => f.path.endsWith('topics.csv'));
    const scivocFile = directory.files.find((f) => f.path.endsWith('euroSciVoc.csv'));

    if (!projectFile || !orgFile) {
      throw new Error('Required CORDIS CSV files (project.csv, organization.csv) not found in archive');
    }

    const files: CordisZipFiles = {
      project: projectFile,
      org: orgFile,
      topic: topicFile,
      scivoc: scivocFile,
    };

    // Pass 1 — read and validate every file; nothing is written yet. A partial
    // dataset is worse than last month's, so the skip budget is settled on the
    // whole dump before the first upsert. Each file is released before the next
    // one is read: only ids and counts survive the pass. Holding all four files'
    // parsed rows at once is what ran the default 4 GB heap out (NG-45).
    const scan = await scanCordisFiles(files, dataset, options.limit);
    fileSkips = scan.skips;
    // Fail before the first write: a partial dataset is worse than last month's.
    assertSkipBudget(scan.skips, options.maxSkippedRatio ?? MAX_SKIPPED_RATIO);

    const rowCounts = {
      projects: scan.projectCount,
      organizations: scan.organizationCount,
      participations: scan.participationCount,
      topics: scan.topicCount,
      scivocs: scan.scivocCount,
    };

    if (options.dryRun) {
      try {
        if (runRecord?.runId) {
          await finishRunningRun(runRecord.runId, {
            fileHash,
            rowCounts: { ...rowCounts, skipped: skippedByFile(scan.skips), dryRun: true },
          });
        }
      } catch {
        // Ignore DB update error in dry-run mode
      }

      removeTempZip(tempZipName);

      return {
        success: true,
        runId: runRecord?.runId || 'dry-run',
        fileHash,
        rowCounts,
        durationMs: Date.now() - startTime,
        skippedRecords: scan.skips,
      };
    }

    // Pass 2 — write, file by file, in FK order (projects → organizations and
    // participations → topics → SciVocs). Each file is read again, so only one
    // file's parsed rows are in memory at a time.
    await writeProjects(files.project, dataset, scan.limit);
    await writeOrganizationsAndParticipations(files.org, scan);
    if (files.topic) await writeTopics(files.topic, scan);
    if (files.scivoc) await writeSciVocs(files.scivoc, scan);

    if (runRecord?.runId) {
      await finishRunningRun(runRecord.runId, {
        fileHash,
        rowCounts: { ...rowCounts, skipped: skippedByFile(scan.skips) },
      });
    }

    // Within budget but not zero: the data landed, an operator still hears of it.
    if (scan.skips.some((x) => x.skipped > 0)) {
      await recordAlert({
        level: 'warn',
        source: 'k2_cordis_import',
        message: `CORDIS ${dataset} import skipped some records (within the limit).`,
        meta: { runId: runRecord?.runId, skipped: scan.skips },
        dedupeKey: `k2:cordis-import-skipped:${dataset}`,
      });
    }

    removeTempZip(tempZipName);

    return {
      success: true,
      runId: runRecord?.runId || 'run-success',
      fileHash,
      rowCounts,
      durationMs: Date.now() - startTime,
      skippedRecords: scan.skips,
    };
  } catch (error) {
    const errorMsg = errorMessage(error, String(error));
    const errorCode: CordisImportFailureCode =
      error instanceof CordisSkipLimitError ? 'SKIP_LIMIT_EXCEEDED' : 'IMPORT_FAILED';
    logger.error('[k2-cordis] import failed', error, { runId: runRecord?.runId, dataset, errorCode });
    try {
      await closeRunningRun(runRecord?.runId, {
        status: 'FAILED',
        finishedAt: new Date(),
        error: errorMsg,
      });
    } catch (_e) {
      // Ignore DB update error
    }

    if (!options.dryRun) {
      await recordAlert({
        level: 'error',
        source: 'k2_cordis_import',
        message: `CORDIS ${dataset} import failed. Rows are upserts, so a re-run after the fix is safe.`,
        meta: { runId: runRecord?.runId, error: errorMsg.slice(0, 2000) },
        dedupeKey: `k2:cordis-import-failed:${dataset}`,
      });
    }

    removeTempZip(tempZipName);

    return {
      success: false,
      runId: runRecord?.runId || 'error',
      rowCounts: { projects: 0, organizations: 0, participations: 0, topics: 0, scivocs: 0 },
      durationMs: Date.now() - startTime,
      errorCode,
      ...(fileSkips ? { skippedRecords: fileSkips } : {}),
    };
  }
}
