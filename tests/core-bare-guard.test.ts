import { spawnSync } from 'node:child_process';
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, join, resolve } from 'node:path';
import { afterEach, describe, expect, test } from 'vitest';
import { gitEnvFor } from '../scripts/tenant-bypass-scan';

/**
 * FO-114: core.bare=true in the shared .git/config breaks the main checkout
 * while linked worktrees keep committing. Both hooks must stop with a fix-it
 * message and must not flip the setting back themselves. The hooks run for
 * real against a throwaway repository that carries copies of them; `pnpm` is
 * a stub so no gate runs.
 */

const ROOT = resolve('.');
const COPIED = ['githooks/pre-commit', 'githooks/pre-push', 'scripts/git-core-bare.sh', 'scripts/db-target.sh', 'scripts/db-loopback-check.mjs'];
const dirs: string[] = [];

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const env = gitEnvFor(process.env);

function git(cwd: string, ...args: string[]) {
  return spawnSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', ...args], {
    cwd,
    env,
    encoding: 'utf8',
  });
}

/** A repository with the hooks committed, plus a linked worktree of it. */
function repoWithWorktree(): { main: string; wt: string } {
  const base = mkdtempSync(join(tmpdir(), 'core-bare-guard-'));
  dirs.push(base);
  const main = join(base, 'main');
  mkdirSync(main);
  git(main, 'init', '-q');
  for (const file of COPIED) {
    mkdirSync(join(main, file, '..'), { recursive: true });
    copyFileSync(join(ROOT, file), join(main, file));
  }
  git(main, 'add', '--', ...COPIED);
  git(main, 'commit', '-qm', 'hooks');
  git(main, 'config', 'core.hooksPath', 'githooks');
  const wt = join(base, 'wt');
  git(main, 'worktree', 'add', '-q', '-b', 'wt', wt);
  return { main, wt };
}

/** Reads the SHARED file, not the effective value: an inherited GIT_CONFIG_* / `-c core.bare=false` masks it (NG-546). */
function bare(main: string): string {
  return git(main, 'config', '--file', join(main, '.git', 'config'), '--get', 'core.bare').stdout.trim();
}

const GUARD = join(ROOT, 'scripts', 'git-core-bare.sh');

/**
 * Runs core_bare_guard in `cwd` with a `git` shell function in front of real git
 * (NG-546-fix1). `--path-format` fails the way git < 2.31 does (no stdout, exit
 * 129). With `commonDir` given, `rev-parse --git-common-dir` prints that value
 * (empty = a rev-parse that printed nothing). Every other call is real git.
 */
function runGuard(cwd: string, commonDir?: string) {
  const script = [
    '. "$GUARD"',
    'git() {',
    '  case "$*" in *--path-format*) echo "unknown option: --path-format" >&2; return 129;; esac',
    '  if [ "$1" = rev-parse ] && [ "$2" = --git-common-dir ] && [ -n "${SHIM_GCD+x}" ]; then printf "%s\\n" "$SHIM_GCD"; return 0; fi',
    '  command git "$@"',
    '}',
    'core_bare_guard pre-commit',
  ].join('\n');
  const guardEnv: NodeJS.ProcessEnv = { ...env, GUARD };
  delete guardEnv.SHIM_GCD;
  if (commonDir !== undefined) guardEnv.SHIM_GCD = commonDir;
  return spawnSync('sh', ['-c', script], { cwd, env: guardEnv, encoding: 'utf8' });
}

/** A `pnpm` first on PATH that leaves a marker and runs `then` (shell). */
function stubPnpm(then = ''): { path: string; ran: string } {
  const bin = mkdtempSync(join(tmpdir(), 'core-bare-pnpm-'));
  dirs.push(bin);
  const ran = join(bin, 'ran');
  writeFileSync(join(bin, 'pnpm'), `#!/bin/sh\ntouch "${ran}"\n${then}\n`);
  chmodSync(join(bin, 'pnpm'), 0o755);
  return { path: `${bin}${delimiter}${process.env.PATH ?? ''}`, ran };
}

function prePush(wt: string, path: string) {
  return spawnSync('sh', ['githooks/pre-push', 'origin', 'git@example.invalid:repo.git'], {
    cwd: wt,
    // DATABASE_URL: the hook refuses to run without a database target.
    env: { ...env, PATH: path, DATABASE_URL: 'postgresql://hook:hook@localhost:1/hook' },
    input: '',
    encoding: 'utf8',
  });
}

describe('githooks/pre-commit', () => {
  test('a linked-worktree commit is refused while core.bare=true, and passes once it is false', () => {
    const { main, wt } = repoWithWorktree();
    writeFileSync(join(wt, 'note.txt'), 'x\n');
    git(wt, 'add', 'note.txt');
    git(main, 'config', 'core.bare', 'true');

    const refused = git(wt, 'commit', '-qm', 'note');
    expect(refused.status).toBe(1);
    expect(refused.stderr).toContain('pre-commit: paylaşılan git yapılandırmasında core.bare=true');
    expect(refused.stderr).toContain('core.bare false');
    expect(bare(main)).toBe('true'); // reported, not silently repaired

    git(main, 'config', 'core.bare', 'false');
    expect(git(wt, 'commit', '-qm', 'note').status).toBe(0);
    expect(git(wt, 'log', '-1', '--format=%s').stdout.trim()).toBe('note');
  });

  test('an injected core.bare=false (env override) does not hide core.bare=true in the shared config', () => {
    const { main, wt } = repoWithWorktree();
    writeFileSync(join(wt, 'note.txt'), 'x\n');
    git(wt, 'add', 'note.txt');
    git(main, 'config', 'core.bare', 'true');
    // git 2.43 `config --get` honours these; the guard must read the shared file instead (NG-546).
    const injected = { ...env, GIT_CONFIG_COUNT: '1', GIT_CONFIG_KEY_0: 'core.bare', GIT_CONFIG_VALUE_0: 'false' };
    const refused = spawnSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-qm', 'note'], {
      cwd: wt,
      env: injected,
      encoding: 'utf8',
    });
    expect(refused.status).toBe(1);
    expect(refused.stderr).toContain('pre-commit: paylaşılan git yapılandırmasında core.bare=true');
    expect(bare(main)).toBe('true');
  });

  test('a core.bare=true that arrives through an [include] of the shared config is refused (NG-546-fix1)', () => {
    const { main, wt } = repoWithWorktree();
    writeFileSync(join(wt, 'note.txt'), 'x\n');
    git(wt, 'add', 'note.txt');
    // The key sits only in the included file; the shared config reaches it through [include].
    writeFileSync(join(main, '.git', 'inc.cfg'), '[core]\n\tbare = true\n');
    git(main, 'config', 'include.path', 'inc.cfg');

    const refused = git(wt, 'commit', '-qm', 'note');
    expect(refused.status).toBe(1);
    expect(refused.stderr).toContain('pre-commit: paylaşılan git yapılandırmasında core.bare=true');
    // Only the include carries it: git init wrote `bare = false` into the shared file itself.
    expect(bare(main)).toBe('false');
  });

  test('an unreadable common dir is refused, not passed (fail-closed, NG-546-fix1)', () => {
    const { main, wt } = repoWithWorktree();

    // rev-parse prints nothing: the guard cannot locate the shared config.
    const empty = runGuard(wt, '');
    expect(empty.status).toBe(1);
    expect(empty.stderr).toContain('git ortak dizini ya da onun config dosyası okunamadı');

    // rev-parse prints a path with no config file behind it.
    const missing = runGuard(wt, join(main, 'no-such-dir'));
    expect(missing.status).toBe(1);
    expect(missing.stderr).toContain('okunamadı');
  });

  test('old git (no --path-format) still refuses while core.bare=true in the shared config', () => {
    const { main, wt } = repoWithWorktree();
    git(main, 'config', 'core.bare', 'true');

    // The wrapper rejects --path-format as git < 2.31 does; the guard must not depend on it.
    const refused = runGuard(wt);
    expect(refused.status).toBe(1);
    expect(refused.stderr).toContain('pre-commit: paylaşılan git yapılandırmasında core.bare=true');
  });
});

describe('githooks/pre-push', () => {
  test('stops before the gate while core.bare=true', () => {
    const { main, wt } = repoWithWorktree();
    git(main, 'config', 'core.bare', 'true');
    const pnpm = stubPnpm();

    const r = prePush(wt, pnpm.path);
    expect(r.status).toBe(1);
    expect(r.stderr).toContain('pre-push: paylaşılan git yapılandırmasında core.bare=true');
    expect(existsSync(pnpm.ran)).toBe(false);
    expect(bare(main)).toBe('true');
  });

  test('a green gate that flipped core.bare still fails the push', () => {
    const { main, wt } = repoWithWorktree();
    const pnpm = stubPnpm('git config core.bare true');

    const r = prePush(wt, pnpm.path);
    expect(existsSync(pnpm.ran)).toBe(true);
    expect(r.status).toBe(1);
    expect(r.stderr).toContain('pre-push (gate sonrası): paylaşılan git yapılandırmasında core.bare=true');
    expect(bare(main)).toBe('true');
  });

  test('runs the gate and passes when core.bare=false', () => {
    const { main, wt } = repoWithWorktree();
    const pnpm = stubPnpm();

    const r = prePush(wt, pnpm.path);
    expect(r.status, r.stderr).toBe(0);
    expect(existsSync(pnpm.ran)).toBe(true);
    expect(bare(main)).toBe('false');
  });
});
