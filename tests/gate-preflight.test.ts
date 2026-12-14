import { spawnSync } from 'child_process';
import { existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync } from 'fs';
import os from 'os';
import path from 'path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { checkDatabaseUrl, checkGitDir, checkMaxConnections, checkMigrationsApplied, checkRemote, checkResidue, checkSchemaDrift, describeDbTarget, EXPECTED_TENANTS, EXPECTED_USERS, formatReport, missingSchemaParts, parseApplyOrder, readDatabaseUrl, RESIDUE_TENANT_LIMIT, RESIDUE_USER_LIMIT, runPreflight } from '../scripts/gate-preflight.mjs';

// NG-477 (A): push ön koşul kontrolü. Her kontrol önce kırık girdiyle (fail), sonra sağlam girdiyle (pass) denenir.

const GOOD_URL = 'postgresql://fabrika_app:s3cret-parola@127.0.0.1:55012/ng477db';

describe('checkGitDir', () => {
  let root: string;
  beforeEach(() => {
    root = mkdtempSync(path.join(os.tmpdir(), 'preflight-git-'));
  });
  afterEach(() => {
    rmSync(root, { recursive: true, force: true });
  });

  it('git deposu değilse durur', () => {
    const r = checkGitDir(root, () => null);
    expect(r.ok).toBe(false);
    expect(r.message).toContain('git deposu bulunamadı');
  });

  it('gitdir yolu diskte yoksa (kırık worktree) durur', () => {
    const r = checkGitDir(root, () => '.git-yok/worktrees/x');
    expect(r.ok).toBe(false);
    expect(r.message).toContain('diskte yok');
  });

  it('gitdir diskte varsa geçer (göreli yol cwd\'ye göre çözülür)', () => {
    mkdirSync(path.join(root, '.gitdir'));
    const r = checkGitDir(root, () => '.gitdir');
    expect(r.ok).toBe(true);
  });
});

describe('checkDatabaseUrl', () => {
  it('ne ortamda ne .env\'de yoksa durur', () => {
    const r = checkDatabaseUrl({}, undefined);
    expect(r.ok).toBe(false);
    expect(r.message).toContain('DATABASE_URL tanımlı değil');
  });

  it('ortam değişkeninden okur ve parolayı yazdırmaz', () => {
    const r = checkDatabaseUrl({ DATABASE_URL: GOOD_URL }, undefined);
    expect(r.ok).toBe(true);
    expect(r.message).toContain('127.0.0.1:55012/ng477db');
    expect(r.message).not.toContain('s3cret-parola');
    expect(r.message).not.toContain('fabrika_app');
  });

  it('.env\'den okur (tırnaklı değer dahil)', () => {
    const text = `DATABASE_URL="${GOOD_URL}"\nAUTH_SECRET=abc\n`;
    expect(readDatabaseUrl({}, text)).toBe(GOOD_URL);
    expect(checkDatabaseUrl({}, text).ok).toBe(true);
  });

  it('"export DATABASE_URL=" önekli .env satırını kabul eder (dotenv ile aynı)', () => {
    const r = checkDatabaseUrl({}, `export DATABASE_URL=${GOOD_URL}\n`);
    expect(r.ok).toBe(true);
    expect(r.message).toContain('127.0.0.1:55012/ng477db');
  });

  it('yorum satırı yanında gerçek satır varsa değeri onu okur', () => {
    const text = `# DATABASE_URL=postgresql://yanlis:x@localhost:1/eski\nexport DATABASE_URL=${GOOD_URL}\n`;
    expect(readDatabaseUrl({}, text)).toBe(GOOD_URL);
    expect(checkDatabaseUrl({}, text).ok).toBe(true);
  });

  it('yalnız yorumda geçiyorsa tanımlı değil sayar', () => {
    const r = checkDatabaseUrl({}, `# DATABASE_URL=${GOOD_URL}\nAUTH_SECRET=abc\n`);
    expect(r.ok).toBe(false);
    expect(r.message).toContain('DATABASE_URL tanımlı değil');
  });

  it('parola ayrıştırma hatasında URL-encode ipucu verir (değeri yazdırmadan)', () => {
    const r = checkDatabaseUrl({ DATABASE_URL: 'postgresql://fabrika:abc#def@127.0.0.1:5433/fabrika' }, undefined);
    expect(r.ok).toBe(false);
    expect(r.message).toContain('URL-encode');
    expect(r.message).not.toContain('abc#def');
  });

  it('veritabanı adı yoksa durur', () => {
    const r = checkDatabaseUrl({ DATABASE_URL: 'postgresql://u:p@127.0.0.1:5433/' }, undefined);
    expect(r.ok).toBe(false);
    expect(r.message).toContain('ayrıştırılamadı');
    expect(r.message).not.toContain('p@');
  });

  it('postgres dışı şemayı reddeder', () => {
    expect(describeDbTarget('mysql://u:p@h:3306/db')).toBeNull();
    expect(describeDbTarget('gibberish')).toBeNull();
  });

  it('host:port/db çıkarır, port yoksa yalnız host', () => {
    expect(describeDbTarget(GOOD_URL)).toBe('127.0.0.1:55012/ng477db');
    expect(describeDbTarget('postgres://u:p@db.local/app')).toBe('db.local/app');
  });
});

describe('checkRemote', () => {
  it('ls-remote başarılıysa geçer', () => {
    expect(checkRemote(() => ({ status: 0, stderr: '' })).ok).toBe(true);
  });

  it('zaman aşımında (status null) Türkçe mesajla durur', () => {
    const r = checkRemote(() => ({ status: null, stderr: '' }));
    expect(r.ok).toBe(false);
    expect(r.message).toContain('yanıt vermedi');
    expect(r.message).toContain('Gate başlatılmadı');
  });

  it('hata çıkış kodunda durur', () => {
    const r = checkRemote(() => ({ status: 128, stderr: 'fatal: could not read' }));
    expect(r.ok).toBe(false);
    expect(r.message).toContain('128');
  });
});

describe('runPreflight', () => {
  const okGit = () => '.git';
  const okRemote = () => ({ status: 0, stderr: '' });

  let root: string;
  beforeEach(() => {
    root = mkdtempSync(path.join(os.tmpdir(), 'preflight-all-'));
    mkdirSync(path.join(root, '.git'));
  });
  afterEach(() => {
    rmSync(root, { recursive: true, force: true });
  });

  it('üç kontrol de geçerse ok', () => {
    const r = runPreflight({ cwd: root, env: { DATABASE_URL: GOOD_URL }, dotenvText: undefined, gitDirFn: okGit, lsRemoteFn: okRemote });
    expect(r.ok).toBe(true);
    expect(r.checks).toHaveLength(3);
  });

  it('birden çok sorunu aynı anda raporlar (hepsini bir seferde görsün)', () => {
    const r = runPreflight({ cwd: root, env: {}, dotenvText: undefined, gitDirFn: () => null, lsRemoteFn: () => ({ status: null, stderr: '' }) });
    expect(r.ok).toBe(false);
    expect(r.checks.filter((c) => !c.ok)).toHaveLength(3);
  });
});

// NG-482: izole DB şeması Prisma şemasının gerisindeyse push gate kilidinden önce durur.
describe('missingSchemaParts', () => {
  it('eksik tablo ve kolonu yakalar', () => {
    const sql = '-- CreateTable\nCREATE TABLE "Foo" (\n  "id" TEXT NOT NULL\n);\n\n-- AlterTable\nALTER TABLE "Evidence" ADD COLUMN "orgType" TEXT NOT NULL;\n';
    expect(missingSchemaParts(sql)).toEqual(['tablo Foo', 'Evidence.orgType']);
  });

  it('DROP, index, enum ve RLS farklarını yanlış alarm saymaz', () => {
    const sql = 'DROP INDEX "x_idx";\nALTER TABLE "Evidence" DROP COLUMN "legacy";\nCREATE INDEX "y" ON "Evidence"("id");\nALTER TABLE "Evidence" ENABLE ROW LEVEL SECURITY;\nCREATE POLICY "p" ON "Evidence";\nALTER TYPE "Role" ADD VALUE \'x\';\n';
    expect(missingSchemaParts(sql)).toEqual([]);
  });
});

describe('checkSchemaDrift', () => {
  const URL_SECRET = GOOD_URL;

  it('fark yoksa geçer', () => {
    const r = checkSchemaDrift(URL_SECRET, () => ({ status: 0, stdout: '-- This is an empty migration.' }));
    expect(r.ok).toBe(true);
  });

  it('eksik kolonda durur, pnpm db:setup yazar, parolayı yazdırmaz', () => {
    const r = checkSchemaDrift(URL_SECRET, () => ({ status: 0, stdout: 'ALTER TABLE "Evidence" ADD COLUMN "orgType" TEXT;' }));
    expect(r.ok).toBe(false);
    expect(r.message).toContain('Evidence.orgType');
    expect(r.message).toContain('pnpm db:setup');
    expect(r.message).toContain('Gate kilidi alınmadı');
    expect(r.message).not.toContain('s3cret-parola');
  });

  it('diff çalışmazsa (çıkış kodu 1) ya da zaman aşımında durur', () => {
    expect(checkSchemaDrift(URL_SECRET, () => ({ status: 1, stdout: '' })).ok).toBe(false);
    const t = checkSchemaDrift(URL_SECRET, () => ({ status: null, stdout: '' }));
    expect(t.ok).toBe(false);
    expect(t.message).toContain('bitmedi');
  });

  it('salt-okunur: diffFn yalnız URL alır ve tek kez çağrılır', () => {
    let calls = 0;
    checkSchemaDrift(URL_SECRET, (u: string) => {
      calls++;
      expect(u).toBe(URL_SECRET);
      return { status: 0, stdout: '' };
    });
    expect(calls).toBe(1);
  });
});

describe('runPreflight şema kontrolü', () => {
  let root: string;
  beforeEach(() => {
    root = mkdtempSync(path.join(os.tmpdir(), 'preflight-schema-'));
    mkdirSync(path.join(root, '.git'));
  });
  afterEach(() => {
    rmSync(root, { recursive: true, force: true });
  });

  it('schemaFn verilmezse dört değil üç kontrol koşar (geriye dönük)', () => {
    const r = runPreflight({ cwd: root, env: { DATABASE_URL: GOOD_URL }, dotenvText: undefined, gitDirFn: () => '.git', lsRemoteFn: () => ({ status: 0, stderr: '' }) });
    expect(r.checks).toHaveLength(3);
  });

  it('şema farkı varsa tüm koşu başarısız olur', () => {
    const r = runPreflight({
      cwd: root,
      env: { DATABASE_URL: GOOD_URL },
      dotenvText: undefined,
      gitDirFn: () => '.git',
      lsRemoteFn: () => ({ status: 0, stderr: '' }),
      schemaFn: () => ({ status: 0, stdout: 'CREATE TABLE "Bar" (\n);' }),
    });
    expect(r.checks).toHaveLength(4);
    expect(r.ok).toBe(false);
    expect(r.checks[3]?.message).toContain('tablo Bar');
  });

  it('URL yoksa şema kontrolü de durdurur', () => {
    const r = runPreflight({
      cwd: root,
      env: {},
      dotenvText: undefined,
      gitDirFn: () => '.git',
      lsRemoteFn: () => ({ status: 0, stderr: '' }),
      schemaFn: () => ({ status: 0, stdout: '' }),
    });
    expect(r.ok).toBe(false);
    expect(r.checks[3]?.message).toContain('şema karşılaştırması yapılamadı');
  });
});

// NG-560: DB'nin geçtiği migration listesi apply-order.txt'i kapsıyor mu; max_connections uyarısı.
describe('parseApplyOrder', () => {
  it('yorum ve boş satırları atar, boşlukları siler', () => {
    expect(parseApplyOrder('# baş\na.sql\n\n  b.sql  # not\nc/migration.sql\n')).toEqual(['a.sql', 'b.sql', 'c/migration.sql']);
  });

  it('gerçek apply-order.txt için apply-migrations.sh --list ile aynı listeyi verir', () => {
    const repo = path.join(import.meta.dirname, '..');
    const res = spawnSync('bash', ['scripts/apply-migrations.sh', '--list'], { cwd: repo, encoding: 'utf8' });
    expect(res.status).toBe(0);
    const fromScript = res.stdout.split('\n').filter(Boolean);
    const fromParser = parseApplyOrder(readFileSync(path.join(repo, 'prisma', 'migrations', 'apply-order.txt'), 'utf8'));
    expect(fromParser).toEqual(fromScript);
    expect(fromParser.length).toBeGreaterThan(100);
  });
});

describe('checkMigrationsApplied', () => {
  const LIST = ['a.sql', 'b.sql', 'add-rate-limit-window.sql', 'add-rate-limit-window-purge.sql'];

  it('kayıt listeyi kapsıyorsa geçer ve son migration adını yazar', () => {
    const r = checkMigrationsApplied(LIST, { applied: [...LIST], maxConnections: 300 });
    expect(r.ok).toBe(true);
    expect(r.message).toContain('4 migration uygulanmış');
    expect(r.message).toContain('add-rate-limit-window-purge.sql');
  });

  it('DB\'de fazladan (daha yeni daldan) migration olması sorun değil', () => {
    expect(checkMigrationsApplied(LIST, { applied: [...LIST, 'z-newer.sql'] }).ok).toBe(true);
  });

  it('son migration uygulanmamışsa durur, adını ve "pnpm db:setup" yazar', () => {
    const r = checkMigrationsApplied(LIST, { applied: LIST.slice(0, 3) });
    expect(r.ok).toBe(false);
    expect(r.message).toContain('uygulanmamış: add-rate-limit-window-purge.sql');
    expect(r.message).toContain('pnpm db:setup');
  });

  it('ortadaki bir migration eksikse de yakalar', () => {
    const r = checkMigrationsApplied(LIST, { applied: ['a.sql', 'add-rate-limit-window.sql', 'add-rate-limit-window-purge.sql'] });
    expect(r.ok).toBe(false);
    expect(r.message).toContain('uygulanmamış: b.sql');
  });

  it('çok eksikte son beşi gösterir, kalanı sayar', () => {
    const many = Array.from({ length: 8 }, (_, i) => `m${i}.sql`);
    const r = checkMigrationsApplied(many, { applied: [] });
    expect(r.message).toContain('m3.sql, m4.sql, m5.sql, m6.sql, m7.sql (ve 3 tane daha)');
  });

  it('kayıt fonksiyonu yoksa (eski kurulum) durur ve db:setup ister', () => {
    const r = checkMigrationsApplied(LIST, { applied: null, maxConnections: 300 });
    expect(r.ok).toBe(false);
    expect(r.message).toContain('migration kaydı yok');
    expect(r.message).toContain('pnpm db:setup');
  });

  it('DB okunamazsa durur', () => {
    const r = checkMigrationsApplied(LIST, { error: 'ECONNREFUSED' });
    expect(r.ok).toBe(false);
    expect(r.message).toContain('ECONNREFUSED');
  });
});

describe('checkMaxConnections', () => {
  it('100 ise uyarır (durdurmaz) ve düzeltme komutunu yazar', () => {
    const r = checkMaxConnections({ maxConnections: 100 });
    expect(r.ok).toBe(true);
    expect(r.warn).toBe(true);
    expect(r.message).toContain('100 (< 300)');
    expect(r.message).toContain('ALTER SYSTEM SET max_connections = 300');
    expect(r.message).toContain('docker restart');
    expect(formatReport({ ok: true, checks: [r] })).toContain('⚠ max_connections');
  });

  it('300 ise uyarısız geçer', () => {
    const r = checkMaxConnections({ maxConnections: 300 });
    expect(r).toMatchObject({ ok: true });
    expect(r.warn).toBeUndefined();
  });
});

describe('runPreflight migration kontrolü', () => {
  const base = {
    cwd: '/',
    env: { DATABASE_URL: GOOD_URL },
    dotenvText: undefined,
    gitDirFn: () => '/',
    lsRemoteFn: () => ({ status: 0, stderr: '' }),
  };

  it('eksik migration tüm koşuyu düşürür; max_connections uyarısı tek başına düşürmez', () => {
    const behind = runPreflight({ ...base, applyOrder: ['a.sql', 'b.sql'], dbStateFn: () => ({ applied: ['a.sql'], maxConnections: 300 }) });
    expect(behind.ok).toBe(false);
    expect(behind.checks.map((c) => c.name)).toEqual(expect.arrayContaining(["izole DB migration'ları", 'max_connections']));
    const lowConn = runPreflight({ ...base, applyOrder: ['a.sql'], dbStateFn: () => ({ applied: ['a.sql'], maxConnections: 100 }) });
    expect(lowConn.ok).toBe(true);
    expect(formatReport(lowConn)).toContain('⚠ max_connections: 100');
  });

  it('dbStateFn URL\'i alır, tek kez çağrılır', () => {
    const calls: string[] = [];
    runPreflight({ ...base, applyOrder: ['a.sql'], dbStateFn: (u: string) => { calls.push(u); return { applied: ['a.sql'], maxConnections: 300 }; } });
    expect(calls).toEqual([GOOD_URL]);
  });

  it('URL yoksa migration kontrolü durdurur', () => {
    const r = runPreflight({ ...base, env: {}, applyOrder: ['a.sql'], dbStateFn: () => ({ applied: ['a.sql'] }) });
    expect(r.ok).toBe(false);
    expect(r.checks.at(-1)?.message).toContain('migration kaydı okunamadı');
  });
});

// NG-568: test kalıntısı uyarısı (durdurmaz). Taban ölçümden (EXPECTED_*), eşik tabanın üstü (RESIDUE_*_LIMIT).
describe('checkResidue', () => {
  it('kararlı durum (14 kiracı, 22 kullanıcı) uyarısız yeşil', () => {
    const r = checkResidue({ tenants: 14, users: 22 });
    expect(r).toMatchObject({ ok: true });
    expect(r.warn).toBeUndefined();
    expect(r.message).toContain('kararlı taban düzeyinde');
    expect(formatReport({ ok: true, checks: [r] })).toContain('✔ test kalıntısı');
  });

  it('taban sabitleri ölçülen değerlerle aynı', () => {
    expect(EXPECTED_TENANTS).toBe(14);
    expect(EXPECTED_USERS).toBe(22);
  });

  it('kullanıcı sayısı eşiği aşarsa uyarır ama durdurmaz; yeniden kurma önerir', () => {
    const users = RESIDUE_USER_LIMIT + 1;
    const r = checkResidue({ tenants: EXPECTED_TENANTS, users });
    expect(r).toMatchObject({ ok: true, warn: true });
    expect(r.message).toContain(`kullanıcı ${users}`);
    expect(r.message).toContain('pnpm db:setup');
    expect(formatReport({ ok: true, checks: [r] })).toContain('⚠ test kalıntısı');
  });

  it('kiracı sayısı eşiği aşarsa uyarır', () => {
    const r = checkResidue({ tenants: RESIDUE_TENANT_LIMIT + 1, users: EXPECTED_USERS });
    expect(r.warn).toBe(true);
    expect(r.message).toContain(`kiracı ${RESIDUE_TENANT_LIMIT + 1}`);
  });

  it('birikim: tek sızıntılı koşudan sonra (eşiği aşan) uyarı; eşiğin tam altında yeşil', () => {
    expect(checkResidue({ tenants: RESIDUE_TENANT_LIMIT, users: RESIDUE_USER_LIMIT }).warn).toBeUndefined();
    expect(checkResidue({ tenants: RESIDUE_TENANT_LIMIT, users: RESIDUE_USER_LIMIT + 1 }).warn).toBe(true);
  });

  it('sayım okunamazsa kontrol atlanır, uyarı üretmez', () => {
    const r = checkResidue({ error: 'ECONNREFUSED' });
    expect(r.ok).toBe(true);
    expect(r.message).toContain('kontrol atlandı');
  });

  it('runPreflight kalıntıyı ekler ve kapıyı düşürmez', () => {
    const report = runPreflight({
      cwd: '/',
      env: { DATABASE_URL: GOOD_URL },
      gitDirFn: () => '/',
      lsRemoteFn: () => ({ status: 0, stderr: '' }),
      applyOrder: ['a.sql'],
      dbStateFn: () => ({ applied: ['a.sql'], maxConnections: 300, tenants: 40, users: 200 }),
    });
    expect(report.ok).toBe(true);
    expect(report.checks.map((c) => c.name)).toContain('test kalıntısı');
    expect(formatReport(report)).toContain('⚠ test kalıntısı');
  });
});

// gate-lock.mjs entegrasyonu: ön koşul tutmayınca kilit alınmaz, kapı koşmaz, hemen çıkılır.
describe('gate-lock ön koşul entegrasyonu', () => {
  it('git deposu olmayan klasörde gate:core kilidi almadan 1 ile çıkar', () => {
    const root = mkdtempSync(path.join(os.tmpdir(), 'preflight-lock-'));
    const lockDir = path.join(root, 'lock');
    try {
      const env: NodeJS.ProcessEnv = { ...process.env, FONBRIDGE_GATE_LOCK_DIR: lockDir, FONBRIDGE_GATE_PASS_DIR: path.join(root, 'pass'), FONBRIDGE_GATE_NO_CACHE: '1', FONBRIDGE_GATE_LOCK_HELD: '', FONBRIDGE_E2E_PORT_AUTO: '' };
      delete env.DATABASE_URL;
      delete env.E2E_PORT;
      const script = path.join(import.meta.dirname, '..', 'scripts', 'gate-lock.mjs');
      const res = spawnSync(process.execPath, [script, 'pnpm', 'run', 'gate:core'], { cwd: root, env, encoding: 'utf8' });
      expect(res.status).toBe(1);
      expect(res.stdout).toContain('git deposu bulunamadı');
      expect(res.stderr).toContain('kapı koşmadı');
      expect(existsSync(lockDir)).toBe(false);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
