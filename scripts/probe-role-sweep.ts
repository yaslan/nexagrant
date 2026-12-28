import pg from 'pg';
import { withRoleDdlLock } from './role-ddl-lock';

/**
 * NG-597: lifecycle of the throwaway probe roles that rls:verify measures with.
 *
 * A run creates `rls_verify_probe_<pid>_<hex>` and drops it in `finally`. A run that is killed (SIGKILL,
 * a crashed process, a closed terminal) never reaches `finally`, so its role stays on the cluster-wide
 * catalog. Two rules keep leftovers from accumulating and keep live roles safe:
 *
 *   1. Owner lock. A run holds a session advisory lock on its own connection for as long as it owns its
 *      role (claimProbeRole). The lock is released when that connection closes, which includes the
 *      process being killed. So "lock is free" means "no live owner".
 *   2. Sweep. sweepOrphanProbeRoles drops a probe role only when no session is logged in as it AND its
 *      owner lock can be taken. Both checks are non-blocking, so the sweep never waits on a live run.
 *
 * The fixed name `rls_verify_probe` (used before NG-547) is swept by the same rules. The NG-547 stand-in
 * keeps a session open, so the sweep leaves it alone, as the test expects.
 */
export const PROBE_ROLE_PREFIX = 'rls_verify_probe';
const LEGACY_PROBE_ROLE = PROBE_ROLE_PREFIX;
const RUN_PROBE_ROLE = /^rls_verify_probe_\d+_[0-9a-f]{8}$/;
/** True for a per-run probe role name (`rls_verify_probe_<pid>_<hex>`), the only shape a run creates. */
export function isRunProbeRole(role: string): boolean {
  return RUN_PROBE_ROLE.test(role);
}
const SWEEP_ROLE_SQL = `^rls_verify_probe_[0-9]+_[0-9a-f]{8}$`;
const OWNER_LOCK_NAMESPACE = 'rls-probe-owner';

export type KeptReason = 'session' | 'owner' | 'drop-failed';
export type SweepReport = { dropped: string[]; kept: { role: string; reason: KeptReason; detail?: string }[] };

/** Same database as role-ddl-lock.ts: advisory locks are per database, so every holder must use `postgres`. */
function postgresUrl(adminUrl: string): string {
  const u = new URL(adminUrl);
  u.pathname = '/postgres';
  return u.toString();
}

/**
 * Marks a probe role as owned by this process. Call it BEFORE the role is created, so a sweep never
 * sees a role whose owner has not claimed it. The returned release closes the connection, which also
 * happens on process death; release only after the role has been dropped.
 */
export async function claimProbeRole(adminUrl: string, role: string): Promise<() => Promise<void>> {
  // The legacy name is claimable too: the NG-547 stand-in holds it, and must not be swept between its CREATE and its session.
  if (!RUN_PROBE_ROLE.test(role) && role !== LEGACY_PROBE_ROLE) throw new Error(`claimProbeRole: ${role} is not a probe role name`);
  const client = new pg.Client({ connectionString: postgresUrl(adminUrl) });
  try {
    // NG-611 (NG-606 pattern): connect inside the try, so a failed connect also closes the client.
    await client.connect();
    await client.query('SELECT pg_advisory_lock(hashtext($1), hashtext($2))', [OWNER_LOCK_NAMESPACE, role]);
  } catch (e) {
    await client.end().catch(() => {});
    throw e;
  }
  return () => client.end().catch(() => {});
}

/**
 * Drops probe roles whose owner is gone. Runs under the role-DDL lock, because DROP OWNED and DROP ROLE
 * write cluster-wide catalog rows. Never waits on another holder: a role with a session or a live owner
 * is reported in `kept` and left alone.
 */
export async function sweepOrphanProbeRoles(adminUrl: string): Promise<SweepReport> {
  const report: SweepReport = { dropped: [], kept: [] };
  await withRoleDdlLock(adminUrl, async () => {
    const c = new pg.Client({ connectionString: postgresUrl(adminUrl) });
    // DROP OWNED revokes the privileges a role holds in the database it runs in. The run granted them in the
    // database of adminUrl, so the drop must run there; on `postgres` DROP ROLE fails on those grants (NG-597 M1 run).
    const dbClient = new pg.Client({ connectionString: adminUrl });
    try {
      // NG-611: both connects are inside the try, so a failed connect still closes whichever client was opened.
      await c.connect();
      await dbClient.connect();
      const { rows } = await c.query<{ rolname: string }>(
        `select rolname from pg_roles where rolname = $1 or rolname ~ '${SWEEP_ROLE_SQL}' order by rolname`,
        [LEGACY_PROBE_ROLE]
      );
      for (const { rolname } of rows) {
        const sessions = await c.query<{ n: number }>(
          'select count(*)::int as n from pg_stat_activity where usename = $1',
          [rolname]
        );
        if (sessions.rows[0]!.n > 0) {
          report.kept.push({ role: rolname, reason: 'session' });
          continue;
        }
        const got = await c.query<{ got: boolean }>(
          'select pg_try_advisory_lock(hashtext($1), hashtext($2)) as got',
          [OWNER_LOCK_NAMESPACE, rolname]
        );
        if (!got.rows[0]!.got) {
          report.kept.push({ role: rolname, reason: 'owner' });
          continue;
        }
        try {
          // rolname matched the regex above or is the fixed legacy name: a plain identifier, safe to interpolate.
          await dbClient.query(`DO $$
            BEGIN
              IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = '${rolname}') THEN
                EXECUTE 'DROP OWNED BY ${rolname}';
                EXECUTE 'DROP ROLE ${rolname}';
              END IF;
            END $$;`);
          report.dropped.push(rolname);
        } catch (e) {
          // A role can hold privileges in another database; DROP ROLE then fails. Report it, keep sweeping.
          report.kept.push({ role: rolname, reason: 'drop-failed', detail: e instanceof Error ? e.message.split('\n')[0] : String(e) });
        } finally {
          await c.query('select pg_advisory_unlock(hashtext($1), hashtext($2))', [OWNER_LOCK_NAMESPACE, rolname]);
        }
      }
    } finally {
      await dbClient.end().catch(() => {});
      await c.end().catch(() => {});
    }
  });
  return report;
}

export type SweepOutcome = SweepReport & { skipped?: string };

/**
 * NG-611: the sweep is cleanup, not part of the measurement. A failure in it (a connect or query error)
 * is returned as `skipped` with its first line, and the caller measures anyway and says so. Only the
 * sweep is wrapped: an error from the measurement itself is never passed through this function.
 */
export async function sweepOrphanProbeRolesOrSkip(
  adminUrl: string,
  sweep: (url: string) => Promise<SweepReport> = sweepOrphanProbeRoles
): Promise<SweepOutcome> {
  try {
    return await sweep(adminUrl);
  } catch (e) {
    return { dropped: [], kept: [], skipped: e instanceof Error ? e.message.split('\n')[0] : String(e) };
  }
}
