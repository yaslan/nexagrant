// NG-579: deploy/vps/backup-to-r2.sh — AB uç noktası, kalp atışı, hata yolları.
// Gerçek R2 ya da gerçek Postgres kullanılmaz: aws, curl ve pg-backup.sh sahte betiklerle
// değiştirilir; betik kendi akışını (sıra, çıkış kodu, log, uç nokta, kalp atışı argümanları) koşar.
import { spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

const SCRIPT = resolve(__dirname, '../deploy/vps/backup-to-r2.sh');
const HEARTBEAT = 'https://hb.example.test/ping/SECRET-TOKEN-123';
// Adres log'a ya da çıktıya hiç düşmemeli. (Yerel "ok: <dosya>" satırındaki dosya adı serbest.)
const BAD_LOG_MARKERS = ['SECRET-TOKEN-123', 'hb.example.test'];

let dir: string;
let binDir: string;
let repo: string;
let backupDir: string;
let envFile: string;
let awsLog: string;
let curlLog: string;

function fakeBin(name: string, body: string) {
  const p = join(binDir, name);
  writeFileSync(p, `#!/usr/bin/env bash\n${body}\n`);
  chmodSync(p, 0o755);
}

function writeEnv(extra: Record<string, string> = {}) {
  const base: Record<string, string> = {
    R2_ACCOUNT_ID: 'acc123',
    R2_BACKUP_BUCKET: 'fonbridge-db-yedek',
    BACKUP_AGE_RECIPIENT: 'age1testrecipientonly',
    BACKUP_DIR: backupDir,
    ...extra,
  };
  writeFileSync(envFile, Object.entries(base).map(([k, v]) => `${k}=${v}`).join('\n') + '\n');
}

function run(env: Record<string, string> = {}) {
  return spawnSync('bash', [SCRIPT], {
    encoding: 'utf8',
    env: {
      NODE_ENV: 'test',
      PATH: `${binDir}:${process.env.PATH ?? ''}`,
      BACKUP_ENV_FILE: envFile,
      FONBRIDGE_REPO: repo,
      FAKE_AWS_LOG: awsLog,
      FAKE_CURL_LOG: curlLog,
      ...env,
    },
  });
}

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'ng579-r2-'));
  binDir = join(dir, 'bin');
  repo = join(dir, 'repo');
  backupDir = join(dir, 'backups');
  envFile = join(dir, 'backup.env');
  awsLog = join(dir, 'aws.log');
  curlLog = join(dir, 'curl.log');
  mkdirSync(binDir);
  mkdirSync(join(repo, 'scripts', 'backup'), { recursive: true });
  mkdirSync(backupDir);
  // Sahte pg-backup.sh: yerelde şifreli bir döküm + .sha256 üretir (gerçek pg_dump yok).
  writeFileSync(
    join(repo, 'scripts', 'backup', 'pg-backup.sh'),
    `set -e\nprintf 'x%.0s' $(seq 1 10) > "$BACKUP_DIR/fonbridge-TEST.dump.age"\n`,
  );
  // Sahte aws: her çağrıyı kaydeder; head-object boyutu FAKE_REMOTE_SIZE ya da 10.
  fakeBin(
    'aws',
    `echo "$@" >> "$FAKE_AWS_LOG"\n` +
      `if [ "$1" = s3api ] && [ "$2" = head-object ]; then\n` +
      `  if [ -n "\${FAKE_HEAD_FAIL:-}" ]; then exit 254; fi\n` +
      `  echo "\${FAKE_REMOTE_SIZE:-10}"; fi\n` +
      `if [ -n "\${FAKE_UPLOAD_FAIL:-}" ] && [ "$1" = s3 ]; then exit 1; fi\n` +
      `exit 0`,
  );
  // Sahte curl: çağrı argümanlarını kaydeder; FAKE_CURL_FAIL doluysa başarısız.
  fakeBin('curl', `echo "$@" >> "$FAKE_CURL_LOG"\n[ -z "\${FAKE_CURL_FAIL:-}" ] || exit 7\nexit 0`);
  writeEnv();
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

const awsCalls = () => (existsSync(awsLog) ? readFileSync(awsLog, 'utf8') : '');
const curlCalls = () => (existsSync(curlLog) ? readFileSync(curlLog, 'utf8') : '');

describe('AB yargı bölgesi uç noktası (R2_JURISDICTION)', () => {
  it('R2_JURISDICTION=eu iken tüm aws çağrıları eu.r2.cloudflarestorage.com kullanır', () => {
    writeEnv({ R2_JURISDICTION: 'eu' });
    const r = run();
    expect(r.status, r.stdout + r.stderr).toBe(0);
    const calls = awsCalls().trim().split('\n');
    expect(calls.length).toBeGreaterThanOrEqual(3);
    for (const c of calls) {
      expect(c).toContain('--endpoint-url https://acc123.eu.r2.cloudflarestorage.com');
    }
  });

  it('R2_JURISDICTION boşken varsayılan (bölgesiz) uç nokta kullanılır', () => {
    const r = run();
    expect(r.status, r.stdout + r.stderr).toBe(0);
    expect(awsCalls()).toContain('--endpoint-url https://acc123.r2.cloudflarestorage.com');
    expect(awsCalls()).not.toContain('.eu.');
  });

  it('geçersiz R2_JURISDICTION değeri başlamadan FAIL verir', () => {
    writeEnv({ R2_JURISDICTION: 'us' });
    const r = run();
    expect(r.status).not.toBe(0);
    expect(r.stdout + r.stderr).toContain('FAIL: R2_JURISDICTION');
    expect(awsCalls()).toBe('');
  });
});

describe('dış kalp atışı (BACKUP_HEARTBEAT_URL)', () => {
  it('başarılı yedekten sonra adrese tek GET gider; argümanda veri yok', () => {
    writeEnv({ R2_JURISDICTION: 'eu', BACKUP_HEARTBEAT_URL: HEARTBEAT });
    const r = run();
    expect(r.status, r.stdout + r.stderr).toBe(0);
    const calls = curlCalls().trim().split('\n');
    expect(calls).toHaveLength(1);
    expect(calls[0]).toContain(HEARTBEAT);
    expect(calls[0]).not.toMatch(/(^|\s)(-d|--data|-F|--form|-T|--upload-file)(\s|$)/);
    expect(calls[0]).not.toContain('fonbridge-TEST');
  });

  it('adres ve dosya adı log/stdout/stderr içinde görünmez', () => {
    writeEnv({ R2_JURISDICTION: 'eu', BACKUP_HEARTBEAT_URL: HEARTBEAT });
    const r = run();
    const out = r.stdout + r.stderr;
    for (const m of BAD_LOG_MARKERS) expect(out).not.toContain(m);
  });

  it('servis yanıt vermezse yedek yine başarılı (exit 0) ve UYARI düşer', () => {
    writeEnv({ R2_JURISDICTION: 'eu', BACKUP_HEARTBEAT_URL: HEARTBEAT });
    const r = run({ FAKE_CURL_FAIL: '1' });
    expect(r.status, r.stdout + r.stderr).toBe(0);
    expect(r.stdout).toContain('UYARI: kalp atışı gönderilemedi');
    for (const m of BAD_LOG_MARKERS) expect(r.stdout + r.stderr).not.toContain(m);
  });

  it('BACKUP_HEARTBEAT_URL boşsa curl çağrılmaz ve kapalı olduğu loglanır', () => {
    const r = run();
    expect(r.status).toBe(0);
    expect(curlCalls()).toBe('');
    expect(r.stdout).toContain('dış kalp atışı kapalı');
  });

  it('yedek başarısızsa kalp atışı gönderilmez (sinyal yalnız başarıda)', () => {
    writeEnv({ R2_JURISDICTION: 'eu', BACKUP_HEARTBEAT_URL: HEARTBEAT });
    const r = run({ FAKE_UPLOAD_FAIL: '1' });
    expect(r.status).not.toBe(0);
    expect(curlCalls()).toBe('');
  });

  it('head-object boyut uyuşmazlığında yedek FAIL verir, kalp atışı gitmez', () => {
    writeEnv({ R2_JURISDICTION: 'eu', BACKUP_HEARTBEAT_URL: HEARTBEAT });
    const r = run({ FAKE_REMOTE_SIZE: '999' });
    expect(r.status).not.toBe(0);
    expect(r.stdout + r.stderr).toContain('uyuşmuyor');
    expect(curlCalls()).toBe('');
  });
});

// Canlı gece yedeği bu biçimle koşar: backup.env yalnız altı anahtar taşır, R2_JURISDICTION YOK (bölgesiz),
// kova adının sonunda boşluk var (sarmalanmamış atama: shell boşlukları atar). Değerler sahte.
describe('canlı backup.env biçimi (bölgesiz kova, yeni değişken yok)', () => {
  it('bölgesiz uç noktaya doğru kovaya yükler ve exit 0 verir', () => {
    writeFileSync(
      envFile,
      [
        'R2_BACKUP_BUCKET=fonbridge-db-yedek   ',
        'AWS_ACCESS_KEY_ID=FAKE-KEY-ID-0000',
        'AWS_SECRET_ACCESS_KEY=FAKE-SECRET-0000',
        'R2_ACCOUNT_ID=acc123',
        'BACKUP_AGE_RECIPIENT=age1testrecipientonly',
        'BACKUP_DATABASE_URL=postgresql://fake:fake@127.0.0.1:5432/fabrika',
        '',
      ].join('\n'),
    );
    const r = run({ BACKUP_DIR: backupDir });
    expect(r.status, r.stdout + r.stderr).toBe(0);
    const calls = awsCalls().trim().split('\n');
    expect(calls.length).toBeGreaterThanOrEqual(3);
    for (const c of calls) {
      expect(c).toContain('--endpoint-url https://acc123.r2.cloudflarestorage.com');
    }
    expect(awsCalls()).not.toContain('.eu.');
    expect(awsCalls()).toContain('s3://fonbridge-db-yedek/db/');
    expect(awsCalls()).not.toMatch(/fonbridge-db-yedek\s+\//);
    expect(r.stdout).toContain('ok: fonbridge-TEST.dump.age');
  });
});
