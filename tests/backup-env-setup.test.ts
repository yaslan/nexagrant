// NG-579: deploy/vps/backup-env-setup.sh — patronun değerlerini sunucudaki backup.env'e yazar.
// Gizli değerler ekrana/loga düşmez; dosya 600; DB bağlantısı canlı .env.db'deki POSTGRES_PASSWORD'dan kurulur.
// Kaynak dosya CANLIDAKİ biçimde kurulur (tırnaksız, compose .env.db); test kendi uydurduğu bir anahtarla
// geçmez: DATABASE_URL_MIGRATE canlıda yoktur, o satır tek başına yeterli sayılmaz.
import { spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

const SCRIPT = resolve(__dirname, '../deploy/vps/backup-env-setup.sh');
// R2 Access Key ID: küçük harf hex, 32 karakter (betikteki biçim kontrolüyle aynı). Sahte değer.
const SECRET_KEY = 'fedcba9876543210fedcba9876543210';
const SECRET_VAL = 'SECRETVALUE0123456789abcdefghijklmnopqrstuvwxyz';
// Özel karakterli parola: yüzde-kodlama yolunu sınar. Sahte değer.
const DB_PW = 'DB:PW@#%/x1';
const DB_PW_ENC = 'DB%3APW%40%23%25%2Fx1';
const HB = 'https://hb.example.test/ping/HB-TOKEN-999';
const ACCOUNT = '0123456789abcdef0123456789abcdef';
const RECIPIENT = 'age1' + 'q'.repeat(58);

let dir: string;
let envFile: string;
let srcFile: string;
let etcDir: string;
let binDir: string;

function fakeBin(name: string, body: string) {
  const p = join(binDir, name);
  writeFileSync(p, `#!/bin/bash\n${body}\n`);
  chmodSync(p, 0o755);
}

const okInput = (extra: string[] = []) =>
  [ACCOUNT, 'fonbridge-db-yedek', RECIPIENT, SECRET_KEY, SECRET_VAL, HB, ...extra].join('\n') + '\n';

// Canlı .env.db biçimi (deploy/vps/.env.db.example): tırnaksız, POSTGRES_PASSWORD ve isteğe bağlı PG_HOST_PORT.
function setSource(lines: string[]) {
  writeFileSync(srcFile, lines.join('\n') + '\n');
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
  binDir = join(dir, 'bin');
  mkdirSync(binDir);
  envFile = join(etcDir, 'backup.env');
  srcFile = join(dir, '.env.db');
  setSource([`POSTGRES_PASSWORD=${DB_PW}`, 'PG_HOST_PORT=5433', 'OWNER_DATABASE_URL=postgresql://fabrika_owner:OWN@postgres:5432/fabrika']);
});

afterEach(() => rmSync(dir, { recursive: true, force: true }));

describe('backup-env-setup.sh', () => {
  it('değerleri yazar, dosya 600 olur, çıktıda hiçbir sır (ham ya da kodlu parola dahil) görünmez', () => {
    const r = run(okInput());
    expect(r.status, r.stdout + r.stderr).toBe(0);
    const out = r.stdout + r.stderr;
    for (const s of [SECRET_KEY, SECRET_VAL, DB_PW, DB_PW_ENC, HB, RECIPIENT]) expect(out).not.toContain(s);
    expect(out).toContain('BACKUP_DATABASE_URL: dolu');
    expect(out).toContain('AWS_SECRET_ACCESS_KEY: dolu');
    expect((statSync(envFile).mode & 0o777).toString(8)).toBe('600');
  });

  it('bağlantı canlı .env.db biçiminden kurulur: fabrika, 127.0.0.1, PG_HOST_PORT, parola yüzde-kodlu', () => {
    const r = run(okInput());
    expect(r.status).toBe(0);
    const back = spawnSync('bash', ['-c', `set -a; . "${envFile}"; printf '%s\\n' "$BACKUP_DATABASE_URL" "$R2_JURISDICTION" "$R2_BACKUP_BUCKET" "$FONBRIDGE_REPO" "$BACKUP_HEARTBEAT_URL"`], { encoding: 'utf8' });
    expect(back.stdout.trim().split('\n')).toEqual([
      `postgresql://fabrika:${DB_PW_ENC}@127.0.0.1:5433/fabrika`,
      'eu',
      'fonbridge-db-yedek',
      '/opt/fonbridge-backup',
      HB,
    ]);
  });

  it('PG_HOST_PORT yoksa 5432 kullanılır', () => {
    setSource([`POSTGRES_PASSWORD=${DB_PW}`]);
    const r = run(okInput());
    expect(r.status).toBe(0);
    expect(readFileSync(envFile, 'utf8')).toContain('@127.0.0.1:5432/fabrika');
  });

  it('yalnız DATABASE_URL_MIGRATE varsa (canlıda yok) durur; dosya yazılmaz', () => {
    setSource(['DATABASE_URL_MIGRATE=postgresql://fabrika@127.0.0.1:5432/fabrika']);
    const r = run(okInput());
    expect(r.status).not.toBe(0);
    expect(r.stdout + r.stderr).toContain('POSTGRES_PASSWORD');
    expect(existsSync(envFile)).toBe(false);
  });

  it('ASCII dışı parola reddedilir (yüzde-kodlama bayt bazlı yapılamaz); dosya yazılmaz', () => {
    setSource(['POSTGRES_PASSWORD=şifre-ğ']);
    const r = run(okInput());
    expect(r.status).not.toBe(0);
    expect(r.stdout + r.stderr).not.toContain('şifre');
    expect(existsSync(envFile)).toBe(false);
  });

  it('R2_ENDPOINT_URL üretim dosyasına yazılmaz', () => {
    run(okInput());
    expect(readFileSync(envFile, 'utf8')).not.toContain('R2_ENDPOINT_URL');
  });

  it('kalp atışı adresi isteğe bağlı: boş bırakılınca satır yazılmaz ve uyarı çıkmaz', () => {
    const r = run([ACCOUNT, 'fonbridge-db-yedek', RECIPIENT, SECRET_KEY, SECRET_VAL, ''].join('\n') + '\n');
    expect(r.status, r.stdout + r.stderr).toBe(0);
    expect(readFileSync(envFile, 'utf8')).not.toContain('BACKUP_HEARTBEAT_URL');
    expect(r.stdout).toContain('BACKUP_HEARTBEAT_URL: boş');
  });

  it('geçersiz hesap kimliğini yeniden sorar ve kabul eder', () => {
    const r = run(['zz', ...okInput().split('\n')].join('\n'));
    expect(r.status, r.stdout + r.stderr).toBe(0);
    expect(r.stdout + r.stderr).toContain('biçim uymuyor');
  });

  it('yerel temizlik kapalı yazılır (BACKUP_LOCAL_PRUNE=off)', () => {
    expect(run(okInput()).status).toBe(0);
    expect(readFileSync(envFile, 'utf8')).toContain("BACKUP_LOCAL_PRUNE='off'\n");
  });

  describe('mevcut dosya', () => {
    const OLD = 'ESKI=GIZLI-ESKI-DEGER\n';
    const copies = () => readdirSync(etcDir).filter((f) => f.startsWith('backup.env.bak-')).sort();
    beforeEach(() => {
      writeFileSync(envFile, OLD);
      chmodSync(envFile, 0o644); // kopyanın 600 olması kaynaktan miras değil, betiğin işi
    });

    // Onaydan SONRAKİ girdi her iki durumda da eksiksiz: betik yalnız onay yüzünden durabilir (girdi bitmesi yüzünden değil).
    it.each(['hayır', 'e', 'Evet', 'evet ama', ''])('onay "%s" ise iptal eder; dosya değişmez, kopya oluşmaz', (ans) => {
      const r = run(ans + '\n' + okInput());
      expect(r.status).not.toBe(0);
      expect(r.stderr).toContain('iptal edildi');
      expect(readFileSync(envFile, 'utf8')).toBe(OLD);
      expect(copies()).toEqual([]);
    });

    it('onay "evet" ise yazar; önceki içerik 600 izinli kopyada kalır, yol basılır, değer basılmaz', () => {
      const r = run('evet\n' + okInput());
      expect(r.status, r.stdout + r.stderr).toBe(0);
      expect(readFileSync(envFile, 'utf8')).toContain(`R2_ACCOUNT_ID='${ACCOUNT}'`);
      const c = copies();
      expect(c).toHaveLength(1);
      const bak = join(etcDir, c[0]!);
      expect(c[0]).toMatch(/^backup\.env\.bak-\d{8}T\d{6}Z\./);
      expect(readFileSync(bak, 'utf8')).toBe(OLD);
      expect((statSync(bak).mode & 0o777).toString(8)).toBe('600');
      expect(r.stdout).toContain(bak);
      expect(r.stdout + r.stderr).not.toContain('GIZLI-ESKI-DEGER');
    });

    it('aynı saniyedeki ikinci koşu önceki kopyayı ezmez', () => {
      fakeBin('date', 'echo 20261217T000000Z');
      const env = { PATH: `${binDir}:${process.env.PATH ?? ''}` };
      expect(run('evet\n' + okInput(), env).status).toBe(0);
      const first = readFileSync(envFile, 'utf8');
      expect(run('evet\n' + okInput(), env).status).toBe(0);
      const bodies = copies().map((f) => readFileSync(join(etcDir, f), 'utf8'));
      expect(bodies).toHaveLength(2);
      expect(new Set(bodies)).toEqual(new Set([OLD, first]));
    });

    it.each([
      ['dosya açılamıyor', 'mktemp', 'case "$1" in *.bak-*) exit 1 ;; esac\nexec /usr/bin/mktemp "$@"'],
      ['kopya eksik (cmp farklı)', 'cmp', 'exit 1'],
    ])('kopya alınamazsa durur; mevcut dosya değişmez (%s)', (_n, bin, body) => {
      fakeBin(bin, body);
      const r = run('evet\n' + okInput(), { PATH: `${binDir}:${process.env.PATH ?? ''}` });
      expect(r.status).not.toBe(0);
      expect(r.stderr).toContain('kopyası alınamadı');
      expect(readFileSync(envFile, 'utf8')).toBe(OLD);
      expect(readdirSync(etcDir)).toEqual(['backup.env']); // geçici dosya ve yarım kopya kalmaz
    });
  });

  it('/etc/fonbridge yoksa P2 adımını ister ve durur', () => {
    const r = run(okInput(), { BACKUP_ENV_FILE: join(dir, 'yok', 'backup.env') });
    expect(r.status).not.toBe(0);
    expect(r.stdout + r.stderr).toContain('P2');
  });
});
