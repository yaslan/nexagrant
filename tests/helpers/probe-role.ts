import type pg from 'pg';

/**
 * NG-575 (review C1): the probe role is cluster-wide, so a count of `rls_verify_probe_%` is not a
 * property of one run. Other files, a second gate, or a crashed run's leftover can all hold one at
 * the same moment. A test therefore checks the names its own run printed: check-rls-live.ts logs
 * `geçici rol rls_verify_probe_<pid>_<hex>` when it connects with the probe role it created.
 */
const OWN_PROBE_ROLE = /geçici rol (rls_verify_probe_\d+_[0-9a-f]{8})/g;

/** The probe-role names a run reported in its output, without duplicates. */
export function probeRoleNamesIn(out: string): string[] {
  const names = new Set<string>();
  for (const m of out.matchAll(OWN_PROBE_ROLE)) names.add(m[1]!);
  return [...names];
}

/** True while a role with this exact name exists on the cluster. */
export async function roleExists(admin: pg.Client, name: string): Promise<boolean> {
  const { rows } = await admin.query<{ n: number }>('select count(*)::int as n from pg_roles where rolname = $1', [name]);
  return rows[0]!.n > 0;
}
