import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, test, vi } from 'vitest';
import { prisma } from '@/lib/db';
import { runCordisImport } from '@/lib/k2-cordis/importer';
import { isGithubActions, skipOrFailInCi, usedDatabaseName } from './helpers/live-db-role';

/**
 * NG-413 (review NG-408 bulgu 2). `runCordisImport`'s catch block wrote FAILED with
 * a plain `update`, while the SUCCESS finishes went through `closeRunningRun`
 * (a RUNNING-guarded `updateMany`, NG-408 K2-3). So a run that
 * `sweepStaleCordisRuns` had already closed as FAILED, and that then threw, was
 * overwritten: the sweep's error text was replaced by the import's own error.
 *
 * This suite reproduces that order against the real database. The import
 * `recordRawFetch` call sits between the run's CREATE (RUNNING) and the archive
 * read that throws, so the test runs the real sweep there, as a second import's
 * start would, then lets the import fail. A mock-only test could not see the
 * overwrite: the update's `where` is what carries the guard.
 *
 * `.live`: needs a database; skips locally without one and fails in CI. The run
 * rows are removed before and after. Connects as the owner role, so the name guard
 * below applies (same as tests/cordis-write-batches.live.test.ts).
 */

const SUITE = 'cordis import catch guard live test';
const admin = prisma;

/** Set per test: what the mocked `recordRawFetch` does (the sweep, or nothing). */
const hooks = vi.hoisted(() => ({
  beforeArchiveRead: null as null | (() => Promise<void>),
}));

// The only export the importer takes from raw-fetch; the real one writes RawFetch
// rows that this suite does not need. The hook runs at the point where the run is
// RUNNING and the import has not yet failed.
vi.mock('../src/lib/k2-cordis/raw-fetch', () => ({
  recordRawFetch: vi.fn(async () => {
    await hooks.beforeArchiveRead?.();
  }),
}));

let ready = false;
let tmpDir = '';
let notAZip = '';
const runIds: string[] = [];

beforeAll(async () => {
  try {
    await prisma.$queryRaw`SELECT 1`;
  } catch (err) {
    const reason =
      (err as Error).message.split('\n').map((l) => l.trim()).find(Boolean) ?? 'unknown error';
    skipOrFailInCi(SUITE, `database unreachable: ${reason}`);
    return;
  }
  // The rows are global CORDIS import logs; on the shared local "fabrika" database
  // another developer's runs would sit next to them. Refuse it outside GitHub Actions.
  const dbName = await usedDatabaseName(prisma, admin, SUITE);
  if (dbName === undefined) return;
  if (dbName === 'fabrika' && !isGithubActions()) {
    skipOrFailInCi(SUITE, 'refusing to write run rows into the shared "fabrika" database; use an isolated database');
    return;
  }
  // An archive that is not a zip: runCordisImport reads it from disk (no network)
  // and fails at the unzip step, after the run row is RUNNING.
  tmpDir = mkdtempSync(path.join(os.tmpdir(), 'ng413-catch-guard-'));
  notAZip = path.join(tmpDir, 'not-a-zip.zip');
  writeFileSync(notAZip, 'this is not a zip archive');
  ready = true;
});

afterAll(async () => {
  if (runIds.length > 0) {
    await prisma.cordisImportRun.deleteMany({ where: { runId: { in: runIds } } });
  }
  if (tmpDir) rmSync(tmpDir, { recursive: true, force: true });
});

describe('runCordisImport catch path (NG-413)', () => {
  test('a run the sweep closed keeps the sweep FAILED status and error when the import then throws', async () => {
    if (!ready) return;
    let sweptAt: Date | null = null;
    hooks.beforeArchiveRead = async () => {
      const { sweepStaleCordisRuns, STALE_RUN_MS } = await import('../src/lib/k2-cordis/importer');
      // A second import's start, STALE_RUN_MS later: this run's row is stale by then.
      sweptAt = new Date(Date.now() + STALE_RUN_MS + 60_000);
      await sweepStaleCordisRuns(sweptAt);
    };

    const result = await runCordisImport({ dataset: 'HORIZON', localZipPath: notAZip });
    hooks.beforeArchiveRead = null;
    runIds.push(result.runId);

    expect(result.success).toBe(false);
    expect(sweptAt).not.toBeNull();
    const row = await admin.cordisImportRun.findUniqueOrThrow({ where: { runId: result.runId } });
    expect(row.status).toBe('FAILED');
    expect(row.error ?? '').toMatch(/^Stale RUNNING:/);
    expect(row.finishedAt?.getTime()).toBe(sweptAt!.getTime());
  });

  test('a RUNNING run that throws is closed as FAILED with the import error (no sweep)', async () => {
    if (!ready) return;
    hooks.beforeArchiveRead = null;

    const result = await runCordisImport({ dataset: 'HORIZON', localZipPath: notAZip });
    runIds.push(result.runId);

    expect(result.success).toBe(false);
    const row = await admin.cordisImportRun.findUniqueOrThrow({ where: { runId: result.runId } });
    expect(row.status).toBe('FAILED');
    expect(row.error ?? '').not.toMatch(/^Stale RUNNING:/);
    expect(row.error ?? '').not.toBe('');
    expect(row.finishedAt).not.toBeNull();
  });
});
