import pg from 'pg';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { claimProbeRole, sweepOrphanProbeRolesOrSkip } from '../scripts/probe-role-sweep';

/**
 * NG-611: the probe-role sweep is best-effort cleanup. A failure in it must not stop rls:verify, and a
 * connection that fails to open must be closed. Nothing here needs a database: port 1 refuses at once.
 */
const DEAD_URL = 'postgresql://fabrika:fabrika@127.0.0.1:1/fabrika_test_ng611';
const ROLE = 'rls_verify_probe_1_abcdef12';

describe('NG-611: probe role sweep errors (no database)', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('a sweep that cannot connect is skipped with its reason, and does not throw', async () => {
    const report = await sweepOrphanProbeRolesOrSkip(DEAD_URL);
    expect(report.skipped, 'a failed sweep must say why it was skipped').toMatch(/ECONNREFUSED/);
    expect(report.dropped).toEqual([]);
    expect(report.kept).toEqual([]);
  }, 30_000);

  it('an injected sweep error becomes a skip with the error message', async () => {
    const failing = async () => {
      throw new Error('boom: sweep lost its connection');
    };
    const report = await sweepOrphanProbeRolesOrSkip(DEAD_URL, failing);
    expect(report.skipped).toBe('boom: sweep lost its connection');
  });

  it('claimProbeRole closes its client when connect fails', async () => {
    const end = vi.spyOn(pg.Client.prototype, 'end');
    await expect(claimProbeRole(DEAD_URL, ROLE)).rejects.toThrow(/ECONNREFUSED/);
    expect(end, 'the connection that failed to open was never closed').toHaveBeenCalledTimes(1);
  }, 30_000);
});
