// NG-579: deploy/vps/restore-drill-local.sh — R2 yargı bölgesi seçimi (eu / bölgesiz) ve geçersiz değer.
// Gerçek R2 ya da Docker kullanılmaz: aws, docker, age, shasum sahte betiklerle değiştirilir.
// Betik etkileşimlidir; girdiler stdin'den (satır satır) verilir. Hiçbir sır gerçek değildir.
import { spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

const SCRIPT = resolve(__dirname, '../deploy/vps/restore-drill-local.sh');
const ACCOUNT = '0123456789abcdef0123456789abcdef';
const KEY_ID = 'fedcba9876543210fedcba9876543210';
const KEY_SECRET = 'FAKE-secret-0123456789abcdefghijkl';

let dir: string;
let binDir: string;
let home: string;
let awsLog: string;
let ageKeyFile: string;

function fakeBin(name: string, body: string) {
  const p = join(binDir, name);
  writeFileSync(p, `#!/usr/bin/env bash\n${body}\n`);
  chmodSync(p, 0o755);
}

// Girdi sırası: R2 Account ID, kova adı (boş = varsayılan), yargı bölgesi, Access Key ID, Secret, age anahtar yolu.
function run(region: string) {
  const input = [ACCOUNT, '', region, KEY_ID, KEY_SECRET, ageKeyFile, ''].join('\n');
  return spawnSync('bash', [SCRIPT], {
    encoding: 'utf8',
    input,
    env: {
      NODE_ENV: 'test',
      PATH: `${binDir}:${process.env.PATH ?? ''}`,
      HOME: home,
      FAKE_AWS_LOG: awsLog,
    },
  });
}

const awsCalls = () => (existsSync(awsLog) ? readFileSync(awsLog, 'utf8') : '');

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'ng579-drill-'));
  binDir = join(dir, 'bin');
  home = join(dir, 'home');
  awsLog = join(dir, 'aws.log');
  ageKeyFile = join(dir, 'age-key.txt');
  mkdirSync(binDir);
  mkdirSync(home);
  writeFileSync(ageKeyFile, 'AGE-SECRET-KEY-FAKE\n');
  // Sahte aws: her çağrıyı kaydeder; kova listesi boş döner (indirme ve çözme hiç başlamaz).
  fakeBin('aws', `echo "$@" >> "$FAKE_AWS_LOG"\nexit 0`);
  fakeBin('docker', 'exit 0');
  fakeBin('age', 'exit 0');
  fakeBin('shasum', 'exit 0');
  fakeBin('openssl', 'echo 0123456789abcdef0123456789abcdef');
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

describe('R2 yargı bölgesi (restore-drill-local.sh)', () => {
  it('eu seçilince AB uç nokta kurulur (<hesap>.eu.r2.cloudflarestorage.com)', () => {
    const r = run('eu');
    const out = r.stdout + r.stderr;
    const calls = awsCalls().trim().split('\n');
    expect(calls.length).toBeGreaterThanOrEqual(1);
    for (const c of calls) {
      expect(c).toContain(`--endpoint-url https://${ACCOUNT}.eu.r2.cloudflarestorage.com`);
    }
    // Hesap kimliği log'a basılmaz.
    expect(out).not.toContain(ACCOUNT);
    expect(r.status).not.toBe(0); // sahte aws kova listesi vermez: betik kendi FAIL'iyle durur
    expect(out).toContain('yargı bölgesi=AB');
  });

  it('boş (bölgesiz) seçilince bölgesiz uç nokta kurulur; AB ekine gidilmez', () => {
    const r = run('');
    const out = r.stdout + r.stderr;
    const calls = awsCalls().trim().split('\n');
    expect(calls.length).toBeGreaterThanOrEqual(1);
    for (const c of calls) {
      expect(c).toContain(`--endpoint-url https://${ACCOUNT}.r2.cloudflarestorage.com`);
      expect(c).not.toContain('.eu.');
    }
    expect(out).not.toContain(ACCOUNT);
    expect(out).toContain('yargı bölgesi=bölgesiz');
  });

  it('geçersiz değer (us) hemen durur; R2 ile hiç temas edilmez', () => {
    const r = run('us');
    const out = r.stdout + r.stderr;
    expect(r.status).not.toBe(0);
    expect(out).toContain('R2_JURISDICTION geçersiz');
    expect(awsCalls()).toBe('');
  });
});
