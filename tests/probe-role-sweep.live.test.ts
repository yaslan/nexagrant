import { randomBytes } from 'node:crypto';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { withRoleDdlLock } from '../scripts/role-ddl-lock';
import { claimProbeRole, sweepOrphanProbeRoles } from '../scripts/probe-role-sweep';
import { envValue } from './helpers/dotenv';
import { skipOrFailInCi } from './helpers/live-db-role';
import { roleExists } from './helpers/probe-role';

/**
 * NG-597: the sweep of probe roles left by killed runs. Each role name here is unique to this file
 * (`rls_verify_probe_<pid>_<hex>` with a random hex), so no other run can own it by accident.
 *
 * Rules under test: an orphan (no session, no owner lock) is dropped; a role whose owner lock is held
 * is kept, even with no session; a role with an open session is kept; once the owner releases, the
 * next sweep drops it. Two owners in parallel do not drop each other's role.
 */
const SUITE = 'probe role sweep';
const ADMIN_URL = envValue('DATABASE_URL');
const admin = new pg.Client({ connectionString: ADMIN_URL ?? 'postgresql://localhost:5432/unset', connectionTimeoutMillis: 3000 });
const HAS_DB = Boolean(ADMIN_URL) && (await admin.connect().then(() => true).catch(() => false));
if (!HAS_DB) skipOrFailInCi(SUITE, 'DATABASE_URL is not set, or Postgres is unreachable');

function newRoleName(): string {
  return `rls_verify_probe_${process.pid}_${randomBytes(4).toString('hex')}`;
}

describe.skipIf(!HAS_DB)(`NG-597: ${SUITE}`, () => {
  const created: string[] = [];
  const releases: (() => Promise<void>)[] = [];
  const sessions: pg.Client[] = [];

  async function createRole(name: string, password = 'x'): Promise<void> {
    await withRoleDdlLock(ADMIN_URL!, () =>
      admin.query(`CREATE ROLE ${name} LOGIN NOSUPERUSER NOBYPASSRLS NOCREATEDB NOCREATEROLE PASSWORD '${password}'`)
    );
    created.push(name);
  }

  async function openSession(name: string, password = 'x'): Promise<void> {
    const url = new URL(ADMIN_URL!);
    url.username = name;
    url.password = password;
    const c = new pg.Client({ connectionString: url.toString() });
    await c.connect();
    sessions.push(c);
  }

  beforeAll(async () => {
    // Remove any leftovers of earlier runs of this file before the cases start.
    await sweepOrphanProbeRoles(ADMIN_URL!);
  }, 300_000);

  afterAll(async () => {
    for (const c of sessions) await c.end().catch(() => {});
    for (const r of releases) await r().catch(() => {});
    for (const name of created) {
      await withRoleDdlLock(ADMIN_URL!, () =>
        admin.query(`DO $$ BEGIN
          IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = '${name}') THEN
            EXECUTE 'DROP OWNED BY ${name}';
            EXECUTE 'DROP ROLE ${name}';
          END IF; END $$;`)
      ).catch(() => {});
    }
    await admin.end().catch(() => {});
  }, 300_000);

  it('drops an orphan run role: no session, no live owner', async () => {
    const name = newRoleName();
    await createRole(name);
    const report = await sweepOrphanProbeRoles(ADMIN_URL!);
    expect(await roleExists(admin, name), `orphan ${name} survived the sweep`).toBe(false);
    expect(report.kept.map((k) => k.role)).not.toContain(name);
  }, 120_000);

  it('keeps a role whose owner lock is held, and drops it after the owner releases', async () => {
    const name = newRoleName();
    // Claimed before CREATE, as rls:verify does: a sweep in a parallel file must not drop it in between.
    const release = await claimProbeRole(ADMIN_URL!, name);
    await createRole(name);
    const held = await sweepOrphanProbeRoles(ADMIN_URL!);
    expect(await roleExists(admin, name), `live owner's role ${name} was dropped`).toBe(true);
    expect(held.kept).toContainEqual(expect.objectContaining({ role: name, reason: 'owner' }));

    await release();
    await sweepOrphanProbeRoles(ADMIN_URL!);
    expect(await roleExists(admin, name), `released role ${name} was not swept`).toBe(false);
    // NG-611: `after.dropped` is not asserted here. Other files run in parallel and sweep the same cluster, so a
    // concurrent sweep can drop the released role first. The reporting is tested by the next case instead.
  }, 120_000);

  it('reports a role it drops in `dropped`', async () => {
    // NG-611 (N-2): with `after.dropped` gone, a sweep that drops a role and reports nothing passed every case
    // above. Fresh orphans, at most 3 attempts. A concurrent sweep can take one attempt, not all of them, so at
    // least one attempt must list the role in `dropped`.
    let reported = false;
    for (let attempt = 0; attempt < 3 && !reported; attempt++) {
      const name = newRoleName();
      await createRole(name);
      const report = await sweepOrphanProbeRoles(ADMIN_URL!);
      expect(await roleExists(admin, name), `orphan ${name} survived the sweep`).toBe(false);
      reported = report.dropped.includes(name);
    }
    expect(reported, 'no sweep listed the role it dropped in `dropped`').toBe(true);
  }, 120_000);

  it('keeps a role with an open session, even without an owner lock', async () => {
    const name = newRoleName();
    const password = randomBytes(12).toString('hex');
    await createRole(name, password);
    await openSession(name, password);
    const report = await sweepOrphanProbeRoles(ADMIN_URL!);
    expect(await roleExists(admin, name), `role ${name} with an open session was dropped`).toBe(true);
    expect(report.kept).toContainEqual(expect.objectContaining({ role: name, reason: 'session' }));
  }, 120_000);

  it('two owners in parallel: a sweep from either side never drops the other role', async () => {
    const a = newRoleName();
    const b = newRoleName();
    releases.push(await claimProbeRole(ADMIN_URL!, a));
    releases.push(await claimProbeRole(ADMIN_URL!, b));
    await createRole(a);
    await createRole(b);
    const [s1, s2] = await Promise.all([sweepOrphanProbeRoles(ADMIN_URL!), sweepOrphanProbeRoles(ADMIN_URL!)]);
    for (const role of [a, b]) {
      expect(await roleExists(admin, role), `${role} was dropped while its owner was alive`).toBe(true);
      expect(s1.dropped).not.toContain(role);
      expect(s2.dropped).not.toContain(role);
    }
  }, 120_000);

  it('closes every connection it opened when the sweep fails to connect', async () => {
    // The lock client and `c` reach the `postgres` database; the sweep's own client reaches the named one, which does not exist.
    const missing = new URL(ADMIN_URL!);
    missing.pathname = '/fabrika_missing_ng611';
    const connect = vi.spyOn(pg.Client.prototype, 'connect');
    const end = vi.spyOn(pg.Client.prototype, 'end');
    try {
      await expect(sweepOrphanProbeRoles(missing.toString())).rejects.toThrow(/does not exist/);
      expect(end.mock.calls.length, 'a connection that was opened was never closed').toBe(connect.mock.calls.length);
    } finally {
      vi.restoreAllMocks();
    }
  }, 120_000);

  it('claimProbeRole refuses a name that is not a probe role', async () => {
    await expect(claimProbeRole(ADMIN_URL!, 'rls_verify_probe_abc')).rejects.toThrow(/not a probe role name/);
    await expect(claimProbeRole(ADMIN_URL!, 'fabrika_app')).rejects.toThrow(/not a probe role name/);
  }, 30_000);
});
