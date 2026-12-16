import { spawnSync } from 'node:child_process';
import { chmodSync, copyFileSync, mkdirSync, mkdtempSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterEach, describe, expect, test } from 'vitest';
import { gitEnvFor } from '../scripts/tenant-bypass-scan';

/**
 * NG-573: a hook or script that git tracks as 100755 but that has lost its exec
 * bit on disk (core.fileMode=false worktrees) is skipped silently by git. The
 * check must fail with the path named, and `--fix` must give the bit back.
 * Runs for real against a throwaway repository.
 */

const ROOT = resolve('.');
const CHECK = join(ROOT, 'scripts', 'hooks-exec.sh');
const dirs: string[] = [];
const env = gitEnvFor(process.env);

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function git(cwd: string, ...args: string[]) {
  return spawnSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', ...args], { cwd, env, encoding: 'utf8' });
}

/** A repo with githooks/pre-push and scripts/x.sh tracked as 100755, plus the check script. */
function repo(): string {
  const dir = mkdtempSync(join(tmpdir(), 'hooks-exec-'));
  dirs.push(dir);
  git(dir, 'init', '-q');
  mkdirSync(join(dir, 'githooks'));
  mkdirSync(join(dir, 'scripts'));
  for (const file of ['githooks/pre-push', 'scripts/x.sh']) {
    writeFileSync(join(dir, file), '#!/bin/sh\nexit 0\n');
    chmodSync(join(dir, file), 0o755);
  }
  mkdirSync(join(dir, 'scripts'), { recursive: true });
  copyFileSync(CHECK, join(dir, 'scripts', 'hooks-exec.sh'));
  git(dir, 'add', '--', 'githooks', 'scripts');
  git(dir, 'commit', '-qm', 'hooks');
  return dir;
}

function check(cwd: string, ...args: string[]) {
  return spawnSync('sh', ['scripts/hooks-exec.sh', ...args], { cwd, env, encoding: 'utf8' });
}

const isExec = (path: string) => (statSync(path).mode & 0o111) !== 0;

describe('scripts/hooks-exec.sh (NG-573)', () => {
  test('passes when every tracked hook and script is executable on disk', () => {
    const dir = repo();
    const r = check(dir);
    expect(r.status, r.stderr).toBe(0);
    expect(r.stdout).toContain('2 dosya çalıştırılabilir');
  });

  test('fails loudly, naming the file, when the exec bit is lost (no silent skip)', () => {
    const dir = repo();
    chmodSync(join(dir, 'githooks', 'pre-push'), 0o644);
    const r = check(dir);
    expect(r.status).toBe(1);
    expect(r.stderr).toContain('githooks/pre-push');
    expect(r.stderr).toContain('--fix');
    expect(r.stderr).not.toContain('scripts/x.sh');
    expect(isExec(join(dir, 'githooks', 'pre-push'))).toBe(false); // check alone does not repair
  });

  test('--fix restores the bit and then passes', () => {
    const dir = repo();
    chmodSync(join(dir, 'githooks', 'pre-push'), 0o644);
    chmodSync(join(dir, 'scripts', 'x.sh'), 0o644);
    const r = check(dir, '--fix');
    expect(r.status, r.stderr).toBe(0);
    expect(isExec(join(dir, 'githooks', 'pre-push'))).toBe(true);
    expect(isExec(join(dir, 'scripts', 'x.sh'))).toBe(true);
  });

  test('an unknown argument is a usage error, not a pass', () => {
    const dir = repo();
    const r = check(dir, '--bogus');
    expect(r.status).toBe(2);
  });
});
