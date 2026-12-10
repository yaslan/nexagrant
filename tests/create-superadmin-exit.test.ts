import { spawnSync } from 'node:child_process';
import { join } from 'node:path';
import { describe, expect, test } from 'vitest';

/**
 * NG-529 Ö-3 (REVIEW-NG529-crw5): scripts/create-superadmin.ts used to catch every failure, print a warning and exit 0,
 * so a missing DATABASE_URL_SYSTEM left the user row without the platform-admin flag and the run looked successful.
 * A failing run must exit non-zero.
 *
 * The database URL points at a closed port, so the script fails before it writes anything: no row is created.
 */
describe('create-superadmin exits non-zero on failure (NG-529 Ö-3)', () => {
  test('unreachable database: exit code is 1, not a silent success', () => {
    const root = join(__dirname, '..');
    const tsx = join(root, 'node_modules', '.bin', process.platform === 'win32' ? 'tsx.cmd' : 'tsx');
    const res = spawnSync(tsx, ['scripts/create-superadmin.ts'], {
      cwd: root,
      encoding: 'utf8',
      timeout: 120_000,
      shell: process.platform === 'win32',
      env: {
        ...process.env,
        DATABASE_URL: 'postgresql://nobody:nobody@127.0.0.1:1/none',
        DATABASE_URL_SYSTEM: '',
      },
    });
    expect(res.error).toBeUndefined();
    expect(res.status, `stdout=${res.stdout}\nstderr=${res.stderr}`).toBe(1);
  }, 150_000);
});
