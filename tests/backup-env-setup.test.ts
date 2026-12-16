// NG-579: deploy/vps/backup-env-setup.sh — patronun değerlerini sunucudaki backup.env'e yazar.
// Gizli değerler ekrana/loga düşmez; dosya 600; DB rolü fabrika_app ise reddeder.
import { spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

const SCRIPT = resolve(__dirname, '../deploy/vps/backup-env-setup.sh');
// R2 Access Key ID: küçük harf hex, 32 karakter (betikteki biçim kontrolüyle aynı). Sahte değer.
const SECRET_KEY = 'fedcba9876543210fedcba9876543210';
const SECRET_VAL = 'SECRETVALUE0123456789abcdefghijklmnopqrstuvwxyz';
const DB_PW = 'DBPASSWORD-XYZ';
const HB = 'https://hb.example.test/ping/HB-TOKEN-999';
const ACCOUNT = '0123456789abcdef0123456789abcdef';
const RECIPIENT = 'age1' + 'q'.repeat(58);

let dir: string;
let envFile: string;
let srcFile: string;
let etcDir: string;

const okInput = (extra: string[] = []) =>
  [ACCOUNT, 'fonbridge-db-yedek', RECIPIENT, SECRET_KEY, SECRET_VAL, HB, ...extra].join('\n') + '\n';

function setSource(url: string) {
  writeFileSync(srcFile, `# örnek\nDATABASE_URL=postgresql://fabrika_app:AppPW@127.0.0.1:5433/fabrika\nDATABASE_URL_MIGRATE='${url}'\n`);
}

function run(input: string, env: Record<string, string> = {}) {
  return spawnSync('bash', [SCRIPT], {
    input,
    encoding: 'utf8',
    env: { NODE_ENV: 'test', PATH: process.env.PATH ?? '', BACKUP_ENV_FILE: envFile, BACKUP_DB_SOURCE_FILE: srcFile, ...env },
  });
}

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'ng579-env-'));
  etcDir = join(dir, 'etc-fonbridge');
  mkdirSync(etcDir);
  envFile = join(etcDir, 'backup.env');
  srcFile = join(dir, 'app.env');
  setSource(`postgresql://fabrika:${DB_PW}@127.0.0.1:5433/fabrika?sslmode=disable&x=1`);
});

afterEach(() => rmSync(dir, { recursive: true, force: true }));

describe('backup-env-setup.sh', () => {
  it('değerleri yazar, dosya 600 olur, çıktıda hiçbir sır görünmez', () => {
    const r = run(okInput());
    expect(r.status, r.stdout + r.stderr).toBe(0);
    const out = r.stdout + r.stderr;
    for (const s of [SECRET_KEY, SECRET_VAL, DB_PW, HB, RECIPIENT]) expect(out).not.toContain(s);
    expect(out).toContain('BACKUP_DATABASE_URL: dolu');
    expect(out).toContain('AWS_SECRET_ACCESS_KEY: dolu');
    expect((statSync(envFile).mode & 0o777).toString(8)).toBe('600');
  });

  it('yazılan dosya sourcing ile geri okunur ve URL bozulmaz (tek tırnak/&/? dahil)', () => {
    const r = run(okInput());
    expect(r.status).toBe(0);
    const back = spawnSync('bash', ['-c', `set -a; . "${envFile}"; printf '%s\\n' "$BACKUP_DATABASE_URL" "$R2_JURISDICTION" "$R2_BACKUP_BUCKET" "$FONBRIDGE_REPO" "$BACKUP_HEARTBEAT_URL"`], { encoding: 'utf8' });
    expect(back.stdout.trim().split('\n')).toEqual([
      `postgresql://fabrika:${DB_PW}@127.0.0.1:5433/fabrika?sslmode=disable&x=1`,
      'eu',
      'fonbridge-db-yedek',
      '/opt/fonbridge-backup',
      HB,
    ]);
  });

  it('R2_ENDPOINT_URL üretim dosyasına yazılmaz', () => {
    run(okInput());
    expect(readFileSync(envFile, 'utf8')).not.toContain('R2_ENDPOINT_URL');
  });

  it('DB rolü fabrika_app ise reddeder; dosya yazılmaz', () => {
    setSource('postgresql://fabrika_app:AppPW@127.0.0.1:5433/fabrika');
    const r = run(okInput());
    expect(r.status).not.toBe(0);
    expect(r.stdout + r.stderr).toContain('fabrika_app');
    expect(existsSync(envFile)).toBe(false);
  });

  it('geçersiz hesap kimliğini yeniden sorar ve kabul eder', () => {
    const r = run(['zz', ...okInput().split('\n')].join('\n'));
    expect(r.status, r.stdout + r.stderr).toBe(0);
    expect(r.stdout + r.stderr).toContain('biçim uymuyor');
  });

  it('mevcut dosyanın üzerine "evet" onayı olmadan yazmaz', () => {
    writeFileSync(envFile, 'ESKI=1\n');
    chmodSync(envFile, 0o600);
    const r = run(okInput(), {});
    // İlk satır (hesap) yerine onay istenir: "hayır" → iptal.
    expect(r.status).not.toBe(0);
    expect(readFileSync(envFile, 'utf8')).toBe('ESKI=1\n');
  });

  it('/etc/fonbridge yoksa P2 adımını ister ve durur', () => {
    const r = run(okInput(), { BACKUP_ENV_FILE: join(dir, 'yok', 'backup.env') });
    expect(r.status).not.toBe(0);
    expect(r.stdout + r.stderr).toContain('P2');
  });
});
