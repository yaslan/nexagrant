#!/usr/bin/env node
// NG-688: yerel e2e'yi CI'deki gibi yalıtılmış parçalarda aynı anda koşar (docs/GATE.md, "Yerel parçalı e2e").
//
//   node scripts/gate-e2e-parts.mjs                 # tam suite; E2E_PARTS (varsayılan 4) shard + ağır spec
//   node scripts/gate-e2e-parts.mjs tests/e2e/a.spec.ts   # yalnız verilen spec'ler (doğrulama için)
//
// Her parça kendi Postgres, mailpit ve MinIO konteynerini, kendi `next dev` sunucusunu (E2E_PORT), kendi
// veritabanını (`pnpm db:setup`), kendi `distDir`'ini (.e2e-parts/<parça>/next) ve kendi çıktı/ekran dizinini alır.
// Karar mantığı scripts/gate-e2e-parts-lib.mjs'te (saf fonksiyonlar, birim testli).
// Sıralı koşuya düşülürse (docker yok, yük/bellek yetersiz) tek `playwright test` koşar; o da `--list` sayımıyla
// aynı denetimden geçer.
// Kırmızılık: bir parça düşerse, ölürse, rapor okunamazsa ya da listelenen test koşmazsa çıkış kodu kırmızıdır.
//
// Süreç sahipliği: her çocuk (POSIX) kendi süreç grubunda koşar ve her çocuğa `E2E_PARTS_OWNER=<orkestratör pid>`
// etiketi verilir; etiket torunlara da geçer. SIGINT/SIGTERM'de bu koşunun grupları ve etiketli süreçleri öldürülür.
// SIGKILL yakalanamaz: sonraki koşu `.e2e-parts/owner.json`'dan ölmüş sahibi tanır, yalnız o sahibin etiketli
// süreçlerini ve `-<pid>` konteynerlerini temizler, tsconfig'i (koşu öncesi temizse) geri alır. Sahip hâlâ
// yaşıyorsa durur. Kurtarma kendi kaydını `owner.json.stale-<pid>` adına alır; kurtarma ortasında ölürse kalıntı
// bu adla kalır ve sonraki koşu (sahiplenen de ölmüşse) onu da işleyip tamamlar. Başka ağaca, başka koşuya ve
// etiketsiz süreçlere dokunmaz.
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import {
  DEFAULT_SHARDS,
  HEAVY_SPEC,
  aggregate,
  auditListing,
  auditPart,
  auditRun,
  buildPartPlan,
  capShards,
  classifyPart,
  countListed,
  createExclusive,
  droppedE2eNames,
  hasOwnerTag,
  blockingEntry,
  keepNonEmptyParts,
  leftoverGlobs,
  liveGroups,
  ownerVerdict,
  parseOwnerRecord,
  planTsconfigInsert,
  recoveryEntries,
  removeTsconfigLines,
  sanitizeEnv,
  sequentialE2eNames,
  settleLoad,
  staleContainers,
  suiteEnv,
  timingSlack,
  tsconfigGlobs,
  writeFileAtomic,
} from './gate-e2e-parts-lib.mjs';

const ROOT = path.join(import.meta.dirname, '..');
const WORK = path.join(ROOT, '.e2e-parts');
const OWNER_FILE = path.join(WORK, 'owner.json');
const OWNER_PID = process.pid;
const IS_WIN = process.platform === 'win32';
const DB_NAME = 'fabrika_gate';
// Parçanın Next distDir'i (ROOT'a göre, posix). tsconfig'e eklenen `types` glob'ları bu yoldan türer.
const partDistDir = (name) => path.posix.join('.e2e-parts', name, 'next');
// CI ile aynı görüntüler; MinIO ve mailpit digest ile sabitlenmiş (ci.yml).
const PG_IMAGE = 'pgvector/pgvector:pg16';
const MAILPIT_IMAGE = 'axllent/mailpit@sha256:ed9b00c609e77e99c79b93f1178255ebc271868920f2c69a8d166bd5634ed10d';
const MINIO_IMAGE = 'cgr.dev/chainguard/minio@sha256:4cf4831a2bbcf13ddca09c1cbcc9faff716dd3c4247e0babc32864b8ee8e0034';
// Yalnızca yerel, atılabilir kimlik bilgileri (ci.yml ile aynı); hiçbir paylaşımlı veritabanına dokunmaz.
const CREDS = {
  AUTH_SECRET: 'ci-vitest-auth-secret-fixture-not-for-any-deployment',
  TAX_ID_ENCRYPTION_KEY: '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef',
};
const KILL_GRACE_MS = 5000;
const KILL_DEADLINE_MS = 20000;

const children = new Set();
// POSIX'te her çocuğun süreç grubu kendi pid'i (detached). Grup, torunlarla birlikte ölçülür.
const groups = new Set();
const containers = new Set();
let shuttingDown = null;
// Bu koşunun tsconfig.json'a eklediği `include` satırları (tam metin). Yalnız bunlar geri alınır (B-A).
let tsconfigInserted = [];
// Bu koşunun sahip kaydı (owner.json). Her değişiklikte atomik yeniden yazılır (Ö-1).
let ownerRecord = null;
// Yalnız bu koşu sahip kaydını kendi adıyla oluşturup başladıysa temizlik yapılır. Reddedilen koşu başka koşunun
// tsconfig'ine, kaydına ve dizinine dokunmaz.
let runStarted = false;

const log = (msg) => console.log(`${new Date().toISOString()} [e2e-parts] ${msg}`);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function docker(args) {
  return spawnSync('docker', args, { encoding: 'utf8' });
}

function removeContainers() {
  for (const name of containers) docker(['rm', '-f', name]);
  containers.clear();
}

function availableMemMiB() {
  try {
    const m = /MemAvailable:\s+(\d+)\s+kB/.exec(fs.readFileSync('/proc/meminfo', 'utf8'));
    if (m) return Math.floor(Number(m[1]) / 1024);
  } catch {
    // macOS/Windows: /proc yok; aşağıda os.freemem.
  }
  return Math.floor(os.freemem() / 1048576);
}

function dockerReady() {
  return docker(['info', '--format', '{{.ServerVersion}}']).status === 0;
}

function portFree(port) {
  return new Promise((resolve) => {
    const probes = ['127.0.0.1', '0.0.0.0'];
    const tryHost = (i) => {
      if (i >= probes.length) return resolve(true);
      const s = net.createServer();
      s.once('error', () => resolve(false));
      s.once('listening', () => s.close(() => tryHost(i + 1)));
      s.listen(port, probes[i]);
    };
    tryHost(0);
  });
}

async function freePort(from) {
  let p = from;
  while (!(await portFree(p))) p += 1;
  return p;
}

async function waitUntil(check, { tries, label }) {
  for (let i = 0; i < tries; i += 1) {
    if (await check()) return;
    await sleep(1000);
  }
  throw new Error(`${label} hazır olmadı (${tries} sn)`);
}

function hostPort(name, containerPort) {
  const r = docker(['port', name, String(containerPort)]);
  const m = /:(\d+)\s*$/m.exec(r.stdout ?? '');
  if (!m) throw new Error(`${name}: ${containerPort} için sunucu portu yok`);
  return Number(m[1]);
}

function startContainer(name, args) {
  const r = docker(['run', '-d', '--name', name, ...args]);
  if (r.status !== 0) throw new Error(`${name} başlamadı: ${(r.stderr || r.stdout || '').trim()}`);
  containers.add(name);
}

/** ps tablosu (pid, ppid, pgid, zombi). POSIX'te; Windows'ta null. Linux ve macOS'ta aynı komut. */
function psTable() {
  if (IS_WIN) return null;
  const r = spawnSync('ps', ['-axo', 'pid=,ppid=,pgid=,stat='], { encoding: 'utf8' });
  if (r.status !== 0) return null;
  const rows = [];
  for (const line of r.stdout.split('\n')) {
    const f = line.trim().split(/\s+/);
    if (f.length < 4) continue;
    rows.push({ pid: Number(f[0]), ppid: Number(f[1]), pgid: Number(f[2]), zombie: f[3].startsWith('Z') });
  }
  return rows;
}

/** Bu sahibin etiketini ortamında taşıyan süreçler (Linux, /proc). /proc yoksa null: bilinmiyor. */
function taggedPids(ownerPid) {
  if (IS_WIN || !fs.existsSync('/proc/self/environ')) return null;
  const out = [];
  for (const d of fs.readdirSync('/proc')) {
    if (!/^\d+$/.test(d)) continue;
    const pid = Number(d);
    if (pid === process.pid) continue;
    let env;
    try {
      env = fs.readFileSync(`/proc/${pid}/environ`, 'utf8');
    } catch {
      continue;
    }
    if (hasOwnerTag(env, ownerPid)) out.push(pid);
  }
  return out;
}

function descendants(table, roots) {
  const kids = new Map();
  for (const r of table) {
    if (!kids.has(r.ppid)) kids.set(r.ppid, []);
    kids.get(r.ppid).push(r.pid);
  }
  const out = new Set();
  const stack = [...roots];
  while (stack.length) {
    const p = stack.pop();
    for (const c of kids.get(p) ?? []) {
      if (!out.has(c)) {
        out.add(c);
        stack.push(c);
      }
    }
  }
  return out;
}

/**
 * Bu koşunun bütün süreç ağacını bitirir: çocukların grupları, çocukların torunları ve etiketli süreçler.
 * Önce `firstSignal`, 5 sn sonra SIGKILL. Ölen süreç (zombi dahil) sayılmaz. 20 sn'de hâlâ yaşayan varsa
 * { ok: false, left } döner. Yalnız bu koşunun pid'lerine ve gruplarına gönderir.
 */
async function stopTree(firstSignal) {
  const started = Date.now();
  let sig = firstSignal;
  for (;;) {
    const raw = psTable();
    const table = raw ? raw.filter((r) => !r.zombie) : null;
    const alive = table ? new Set(table.map((r) => r.pid)) : null;
    const roots = [...children].map((c) => c.pid).filter(Number.isInteger);
    const members = new Set(roots);
    if (table) {
      for (const r of table) if (groups.has(r.pgid)) members.add(r.pid);
      for (const d of descendants(table, roots)) members.add(d);
    }
    for (const t of taggedPids(OWNER_PID) ?? []) members.add(t);
    members.delete(process.pid);
    pruneGroups(table);
    const survivors = [...members].filter((p) => (alive ? alive.has(p) : pidAlive(p)));
    if (survivors.length === 0 && groups.size === 0) return { ok: true, left: [] };
    if (Date.now() - started > KILL_DEADLINE_MS) return { ok: false, left: survivors, groups: [...groups] };
    if (Date.now() - started > KILL_GRACE_MS) sig = 'SIGKILL';
    if (!IS_WIN) for (const g of groups) safeKill(-g, sig);
    for (const c of children) {
      try {
        c.kill(sig);
      } catch {
        // zaten çıkmış
      }
    }
    for (const p of survivors) safeKill(p, sig);
    await sleep(500);
  }
}

function pidAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err.code === 'EPERM';
  }
}

function groupAlive(g) {
  try {
    process.kill(-g, 0);
    return true;
  } catch {
    return false;
  }
}

/**
 * Yaşayan üyesi kalmayan süreç gruplarını düşürür (Ö-2). Torunu yaşayan grup kalır: temizlik onu hâlâ öldürmelidir.
 * Süreç tablosu yoksa (Windows) kill(-g, 0) ile sınanır.
 */
function pruneGroups(table) {
  if (table) {
    const live = liveGroups(groups, table);
    for (const g of [...groups]) if (!live.has(g)) groups.delete(g);
    return;
  }
  for (const g of [...groups]) if (!groupAlive(g)) groups.delete(g);
}

function safeKill(target, sig) {
  try {
    process.kill(target, sig);
  } catch {
    // süreç zaten yok
  }
}

/** Bir süreci çalıştırır, çıktısını log dosyasına yazar. Çıkış kodu ya da sinyal döner. */
function runLogged(cmd, args, { env, logFile }) {
  return new Promise((resolve) => {
    if (shuttingDown) {
      resolve({ code: 1, signal: null, skipped: true });
      return;
    }
    const out = fs.openSync(logFile, 'a');
    let done = false;
    const finish = (res) => {
      if (done) return;
      done = true;
      children.delete(child);
      // Ö-2: çocuk çıktı; grubunda yaşayan üye kalmadıysa grup kimliği düşer (pid yeniden kullanılmasın).
      if (!IS_WIN) pruneGroups(psTable());
      fs.closeSync(out);
      resolve(res);
    };
    const child = spawn(cmd, args, {
      cwd: ROOT,
      env: { ...env, E2E_PARTS_OWNER: String(OWNER_PID) },
      stdio: ['ignore', out, out],
      shell: IS_WIN,
      // POSIX: çocuk kendi süreç grubunda; Ctrl-C ya da terminal yalnız orkestratöre ulaşır, ağaç bizim öldürmemizle biter.
      detached: !IS_WIN,
    });
    children.add(child);
    if (!IS_WIN && child.pid) groups.add(child.pid);
    child.on('error', (err) => {
      fs.appendFileSync(logFile, `spawn hatası: ${err.message}\n`);
      finish({ code: 1, signal: null });
    });
    child.on('exit', (code, signal) => finish({ code, signal }));
  });
}

function readJson(file) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return null;
  }
}

/** Playwright'ı yalnız listeler (sunucu ya da veritabanı yok) ve listelenen test sayısını döner. */
async function listCount(specArgs, { env, dir }) {
  fs.mkdirSync(dir, { recursive: true });
  const jsonFile = path.join(dir, 'list.json');
  const res = await runLogged('pnpm', ['exec', 'playwright', 'test', '--list', '--reporter=json', ...specArgs], {
    env: { ...env, PLAYWRIGHT_JSON_OUTPUT_NAME: jsonFile },
    logFile: path.join(dir, 'list.log'),
  });
  if (res.code !== 0) throw new Error(`playwright --list çıkış ${res.code ?? res.signal} (${specArgs.join(' ') || 'tam'})`);
  return countListed(readJson(jsonFile));
}

/** Parçanın Playwright argümanları: ağır spec yalnız kendi parçasında; diğerleri seçilen spec'lerle sınırlı. */
function partArgs(part, specs) {
  return part.heavy ? part.args : [...part.args, ...specs];
}

/**
 * Parçanın ortamı. Çağıranın E2E_* değişkenleri sanitizeEnv ile süzülür (E2E_BASE_URL, E2E_SHOTS_ROOT vb.
 * parçaya geçmez); adres ve çıktı yollarını orkestratör parça başına kendisi verir.
 */
function partEnv({ name, e2ePort, pgPort, smtpPort, mailHttp, minioPort }) {
  const dir = path.join(WORK, name);
  const dbUrl = `postgresql://fabrika:fabrika@127.0.0.1:${pgPort}/${DB_NAME}`;
  const minio = `http://127.0.0.1:${minioPort}`;
  const cpus = os.cpus().length;
  return {
    ...sanitizeEnv(process.env),
    ...CREDS,
    DATABASE_URL: dbUrl,
    DATABASE_URL_RLS_TEST: `postgresql://fabrika_app:fabrika_app_ci@127.0.0.1:${pgPort}/${DB_NAME}`,
    // `db:rls-role` parolayı ortak worktree `.env`'inden okuyup yoksa oraya yazar; parçalar bunu paylaşırsa
    // bir parçanın rol parolası ötekine sızar (NG-688: shard-2 shard-1'in URL'siyle düştü). Parça başına
    // sabit (parçanın kendi kümesine özel) parola verilir; böylece `.env` hiç okunmaz/yazılmaz.
    DATABASE_URL_SYSTEM: `postgresql://fabrika_system:fabrika_system_ci@127.0.0.1:${pgPort}/${DB_NAME}`,
    E2E_PORT: String(e2ePort),
    E2E_SMTP_HOST: '127.0.0.1',
    E2E_SMTP_PORT: String(smtpPort),
    E2E_MAILPIT_URL: `http://127.0.0.1:${mailHttp}`,
    E2E_OUTPUT_DIR: path.join(dir, 'results'),
    // Ekran görüntüleri parçaya özel: varsayılan `test-artifacts` tek bir paylaşımlı dizin olurdu.
    E2E_SHOTS_ROOT: path.join(dir, 'shots'),
    E2E_DIST_DIR: partDistDir(name),
    R2_ACCOUNT_ID: 'ci-minio',
    R2_ENDPOINT: minio,
    R2_ACCESS_KEY_ID: 'minioadmin',
    R2_SECRET_ACCESS_KEY: 'minioadmin',
    R2_BUCKET: 'test-evidence',
    R2_PUBLIC_BUCKET: 'test-public',
    R2_PUBLIC_HOST: `${minio}/test-public`,
    DB_CONNECT_TIMEOUT_MS: '10000',
    DB_TX_MAX_WAIT_MS: '10000',
    TEST_TIMING_SLACK: process.env.TEST_TIMING_SLACK ?? String(timingSlack(os.loadavg()[0], cpus)),
    PLAYWRIGHT_JSON_OUTPUT_NAME: path.join(dir, 'report.json'),
    E2E_PARTS_OWNER: String(OWNER_PID),
  };
}

/** Parçanın konteynerlerini açar, hazır olmasını bekler. Hepsi açıksa portları döner. */
async function startPartServices(name) {
  const cname = (suffix) => `fabrika-e2e-${name}-${suffix}-${OWNER_PID}`;
  const pg = cname('pg');
  const mail = cname('mail');
  const minio = cname('minio');
  startContainer(pg, ['-p', '127.0.0.1::5432', '-e', `POSTGRES_DB=${DB_NAME}`, '-e', 'POSTGRES_USER=fabrika',
    '-e', 'POSTGRES_PASSWORD=fabrika', PG_IMAGE, '-c', 'max_connections=300']);
  startContainer(mail, ['-p', '127.0.0.1::1025', '-p', '127.0.0.1::8025', MAILPIT_IMAGE]);
  startContainer(minio, ['-p', '127.0.0.1::9000', '-e', 'MINIO_ROOT_USER=minioadmin', '-e', 'MINIO_ROOT_PASSWORD=minioadmin',
    MINIO_IMAGE, 'server', '/data']);
  const pgPort = hostPort(pg, 5432);
  const smtpPort = hostPort(mail, 1025);
  const mailHttp = hostPort(mail, 8025);
  const minioPort = hostPort(minio, 9000);
  await waitUntil(() => docker(['exec', pg, 'psql', '-U', 'fabrika', '-d', DB_NAME, '-Atc', 'select 1']).status === 0,
    { tries: 90, label: `${name} postgres` });
  await waitUntil(async () => (await fetch(`http://127.0.0.1:${mailHttp}/api/v1/info`).then((r) => r.ok).catch(() => false)),
    { tries: 60, label: `${name} mailpit` });
  await waitUntil(async () => (await fetch(`http://127.0.0.1:${minioPort}/minio/health/live`).then((r) => r.ok).catch(() => false)),
    { tries: 60, label: `${name} minio` });
  return { pgPort, smtpPort, mailHttp, minioPort };
}

/** Bir parçayı baştan sona koşar: konteyner → db:setup → storage:setup → playwright → sayım → sonuç. */
async function runPart(part, specs, ports) {
  const dir = path.join(WORK, part.name);
  fs.mkdirSync(dir, { recursive: true });
  const logFile = path.join(dir, 'run.log');
  const services = await startPartServices(part.name);
  const env = partEnv({ name: part.name, e2ePort: ports.e2ePort, ...services });
  const fail = (code, reason) => ({ name: part.name, ok: false, code, reason, listed: part.listed, logFile });

  const setup = await runLogged('pnpm', ['run', 'db:setup'], { env, logFile });
  if (setup.code !== 0) return fail(setup.code ?? 1, `db:setup çıkış ${setup.code ?? setup.signal}`);
  const storage = await runLogged('pnpm', ['run', 'storage:setup'], { env, logFile });
  if (storage.code !== 0) return fail(storage.code ?? 1, `storage:setup çıkış ${storage.code ?? storage.signal}`);

  log(`${part.name}: playwright başlıyor (e2e ${ports.e2ePort}, pg ${services.pgPort}, smtp ${services.smtpPort})`);
  const run = await runLogged('pnpm', ['exec', 'playwright', 'test', '--reporter=list,json', ...partArgs(part, specs)],
    { env, logFile });
  const report = readJson(env.PLAYWRIGHT_JSON_OUTPUT_NAME);
  const audit = auditPart({ listed: part.listed, stats: report?.stats });
  const verdict = classifyPart({ code: run.code, signal: run.signal, audit });
  return { name: part.name, ok: verdict.ok, code: verdict.code, reason: verdict.reason, listed: part.listed, logFile };
}

/**
 * Sıralı koşu: tek `playwright test`. `fullListed` koşudan ÖNCE --list ile alınmıştır; aynı denetim (auditRun)
 * koşunun raporunu bu sayıyla karşılaştırır: rapor yoksa ya da koşan ≠ listelenen ise kırmızı.
 * Ortam süzülmez (B-B): tek sunucu, tek veritabanı, adres çakışması yok; çağıranın E2E_MAILPIT_URL, E2E_SMTP_*
 * gibi değerleri aynen geçer. Süzme yalnız parçalar içindir (partEnv).
 */
async function runSequential(specs, fullListed) {
  const dir = path.join(WORK, 'seq');
  fs.mkdirSync(dir, { recursive: true });
  const env = {
    ...suiteEnv(process.env, { sequential: true }),
    PLAYWRIGHT_JSON_OUTPUT_NAME: path.join(dir, 'report.json'),
  };
  const logFile = path.join(dir, 'run.log');
  const run = await runLogged('pnpm', ['exec', 'playwright', 'test', '--reporter=list,json', ...specs], { env, logFile });
  const report = readJson(env.PLAYWRIGHT_JSON_OUTPUT_NAME);
  const audit = auditRun({ listed: fullListed, report });
  const verdict = classifyPart({ code: run.code, signal: run.signal, audit });
  return {
    results: [{ name: 'seq', ok: verdict.ok, code: verdict.code, reason: verdict.reason, listed: fullListed, logFile }],
    listed: fullListed,
  };
}

const TSCONFIG = path.join(ROOT, 'tsconfig.json');

/**
 * tsconfig.json'dan YALNIZ bu koşunun eklediği satırları siler (B-A). Kullanıcının koşu öncesi ya da sırasında yaptığı
 * diğer düzenlemeler kalır. Dönüş: geri almadan sonra hâlâ duran glob'lar (N-2). Doluysa koşu kırmızıdır.
 * Satır yoksa (yazılmadan önce koşu öldü ya da elle silindi) uyarır; ikinci kez koşmak güvenlidir.
 */
function revertTsconfig(lines, reason) {
  if (!lines || lines.length === 0) return [];
  const text = fs.readFileSync(TSCONFIG, 'utf8');
  const { text: next, missing } = removeTsconfigLines(text, lines);
  const leftover = leftoverGlobs(next, lines);
  if (next !== text) writeFileAtomic(TSCONFIG, next);
  if (missing) log(`UYARI: tsconfig.json'da koşunun eklediği ${missing} include satırı bulunamadı (yazılmadan önce koşu öldü ya da elle silindi); onlara dokunulmadı`);
  log(`tsconfig.json: koşunun eklediği ${lines.length - missing} include satırı kaldırıldı (${reason}); kullanıcı düzenlemeleri korundu`);
  if (leftover.length) log(`✖ tsconfig.json'da koşunun glob'ları hâlâ duruyor (biçim değişmiş olabilir): ${leftover.join(' ')}; elle kaldırın`);
  return leftover;
}

function restoreTsconfig(reason) {
  const leftover = revertTsconfig(tsconfigInserted, reason);
  tsconfigInserted = [];
  return leftover;
}

/**
 * tsconfig.json'u TEK yazıcı olarak hazırlar (B-A): parçaların distDir'lerinin `types` glob'larını ekler. Ekleme önce
 * sahip kaydına yazılır (koşu ölse de geri alınabilsin), sonra dosyaya. Böylece parçalar Next'in yeniden yazmasını
 * görmez ve eşzamanlı yazma yarışı olmaz.
 */
function prepareTsconfig(distDirs) {
  const text = fs.readFileSync(TSCONFIG, 'utf8');
  const { text: next, inserted } = planTsconfigInsert(text, distDirs.flatMap(tsconfigGlobs));
  if (inserted.length === 0) {
    log('tsconfig.json: include girdileri zaten tam; dokunulmadı');
    return;
  }
  ownerRecord.tsconfigInserted = inserted;
  saveOwner();
  tsconfigInserted = inserted;
  writeFileAtomic(TSCONFIG, next);
  log(`tsconfig.json: ${inserted.length} include girdisi eklendi (parçalar tsconfig'e yazmaz)`);
}

/** Sahip kaydını atomik yeniden yazar (Ö-1). */
function saveOwner() {
  writeFileAtomic(OWNER_FILE, JSON.stringify(ownerRecord, null, 2));
}

/**
 * WORK altındaki bir kayıt dosyasını çözer (owner.json ya da sahiplenilmiş owner.json.stale-<pid>). Bozuksa DURUR:
 * "kayıt yok" sayılmaz, çünkü kalıntı varsa temizlenmemiş olur (Ö-1). Kullanıcıya ne yapacağını söyler.
 */
function readRecordFile(file) {
  return parseOwnerRecord(fs.readFileSync(path.join(WORK, file), 'utf8'), file);
}

/** Bir pid'in bu betik olarak yaşayıp yaşamadığı (komut satırı kontrolü; pid yeniden kullanılmış olabilir). */
function gateAlive(pid) {
  if (Number(pid) === process.pid) return false; // pid yeniden kullanılmış: bu süreç başka bir koşu değildir
  const ps = spawnSync('ps', ['-p', String(Number(pid)), '-o', 'command='], { encoding: 'utf8' });
  const cmd = (ps.stdout ?? '').trim();
  return ownerVerdict({ hasRecord: true, ownerAlive: cmd.length > 0, ownerIsGate: cmd.includes('gate-e2e-parts') }) === 'live';
}

/**
 * Sahip kaydını ÖZEL oluşturur (Ö-1): tam içerikli geçici dosya, sonra hard link. Link var olan dosyada EEXIST verir:
 * iki orkestratör aynı anda başlarsa yalnız biri kazanır, öteki hiçbir şeye dokunmadan durur. Atomik: kayıt ya hiç
 * yoktur ya da tam içeriğiyle vardır.
 */
function createOwnerExclusive(record) {
  try {
    createExclusive(OWNER_FILE, JSON.stringify(record, null, 2));
  } catch (err) {
    if (err.code === 'EEXIST') throw new Error('aynı anda başka bir parçalı e2e koşusu başladı; bu koşu başlamadı, hiçbir şeye dokunmadı');
    throw err;
  }
  ownerRecord = record;
}

/**
 * Önceki koşunun sahibi kaydı. Yaşıyorsa (komut satırı bu betik) bu koşu DURUR; hiçbir şeye dokunmaz.
 * Ölmüşse: etiketli süreçleri ve `-<pid>` konteynerlerini temizler, tsconfig'i (sahip temizken başladıysa) geri alır.
 * /proc yoksa (macOS, Windows) etiketli süreçler görülemez: bu durumda durur ve elle temizlik tarif eder.
 */
async function clearPrevious(prior) {
  const ownerPid = Number(prior.pid);
  const names = docker(['ps', '-a', '--format', '{{.Names}}']).stdout.split('\n').map((s) => s.trim()).filter(Boolean);
  const stale = staleContainers(names, ownerPid);
  for (const n of stale) docker(['rm', '-f', n]);
  let tagged = taggedPids(ownerPid);
  if (tagged === null) {
    throw new Error(`ölmüş bir koşunun (pid ${ownerPid}) süreçleri olabilir, ama bu platformda /proc yok ve etiketli süreç taranamıyor. Elle: ps -Eww -axo pid,command | grep "E2E_PARTS_OWNER=${ownerPid}" ile bakın, bulunanları kill edin, sonra .e2e-parts/owner.json'ı silip yeniden koşun. Bu koşu başlamadı.`);
  }
  if (tagged.length) {
    for (const p of tagged) safeKill(p, 'SIGTERM');
    await sleep(3000);
    for (const p of taggedPids(ownerPid) ?? []) safeKill(p, 'SIGKILL');
  }
  if (Array.isArray(prior.tsconfigInserted)) {
    const left = revertTsconfig(prior.tsconfigInserted, `ölmüş koşu ${ownerPid}`);
    // Glob hâlâ duruyorsa kırmızı: kayıt sahiplenilmiş kalır, sonraki koşu yine bu kalıntıyı görür.
    if (left.length) throw new Error(`ölmüş koşunun (pid ${ownerPid}) tsconfig glob'ları hâlâ duruyor: ${left.join(' ')}. Elle kaldırın (git diff -- tsconfig.json), sonra yeniden koşun.`);
  } else {
    log(`UYARI: kayıt eski biçimde (tsconfig satırları kayıtlı değil); tsconfig.json'ı elle kontrol edin: git diff -- tsconfig.json`);
  }
  log(`ölmüş önceki koşunun (pid ${ownerPid}) kalıntısı temizlendi: ${stale.length} konteyner, ${tagged.length} süreç`);
}

/**
 * Koşunun sonu: süreçler, konteynerler, tsconfig. Sahip kaydı yalnız süreçler öldüyse VE tsconfig'te koşunun glob'u
 * kalmadıysa silinir; aksi halde kayıt kalır, sonraki koşu temizlemeyi tamamlar (K-1).
 * Dönüş: { ok, tsconfigLeft }. tsconfigLeft doluysa koşu kırmızıdır (N-2).
 */
async function cleanupRun({ keepContainers }) {
  const res = await stopTree('SIGTERM');
  if (!res.ok) log(`UYARI: ölmeyen süreçler var: ${res.left.join(' ')}; sahip kaydı bırakıldı (sonraki koşu temizler)`);
  if (!keepContainers) removeContainers();
  const tsconfigLeft = restoreTsconfig('bitiş');
  if (res.ok && tsconfigLeft.length === 0) fs.rmSync(OWNER_FILE, { force: true });
  return { ok: res.ok, tsconfigLeft };
}

function shutdown(signal) {
  if (shuttingDown) return;
  shuttingDown = signal;
  log(`${signal} alındı: bu koşunun süreç ağacı ve konteynerleri temizleniyor`);
  stopTree(signal).then((res) => {
    removeContainers();
    const left = restoreTsconfig(signal);
    if (res.ok && left.length === 0) fs.rmSync(OWNER_FILE, { force: true });
    else log(`UYARI: ${res.ok ? '' : `ölmeyen süreçler: ${res.left.join(' ')}; `}sahip kaydı bırakıldı (sonraki koşu temizler)`);
    log(res.ok && left.length === 0 ? 'temizlik tamam' : 'temizlik eksik');
    process.exit(signal === 'SIGINT' ? 130 : 143);
  });
}

async function main() {
  const specs = process.argv.slice(2);
  const requested = Number(process.env.E2E_PARTS ?? DEFAULT_SHARDS);
  if (!Number.isInteger(requested) || requested < 1) throw new Error(`E2E_PARTS geçersiz: ${process.env.E2E_PARTS}`);
  const keep = process.env.E2E_PARTS_KEEP === '1';
  fs.mkdirSync(WORK, { recursive: true });
  // S-3 / Ö-1 / K-1: kurtarma kayıtlarının TÜMÜNÜ oku: owner.json ve sahiplenilmiş owner.json.stale-<pid> kalıntıları.
  // Bozuksa dur. Sahibi ya da sahiplenen kurtarma koşusu yaşıyorsa dur, hiçbir şeye dokunma. Yoksa her kaydı önce
  // yeniden adlandırarak SAHİPLENİR (iki orkestratör aynı kalıntıyı temizlemeye kalkarsa yalnız biri kazanır).
  // Temizlik başarısız ya da yarıda kalırsa kayıt `stale-<bu pid>` adıyla kalır: bu süreç ölünce sonraki koşu bulur.
  const entries = recoveryEntries(fs.readdirSync(WORK));
  for (const e of entries) {
    e.record = readRecordFile(e.file);
    e.ownerPid = Number(e.record.pid);
  }
  const blocker = blockingEntry(entries, gateAlive);
  if (blocker) {
    const who = blocker.claimer === null ? `pid ${blocker.ownerPid}` : `kurtarmayı yürüten pid ${blocker.claimer} (kayıt sahibi ${blocker.ownerPid})`;
    throw new Error(`bu ağaçta başka bir parçalı e2e koşusu ya da kurtarması sürüyor (${who}); bu koşu başlamadı, hiçbir şeye dokunmadı. Onu bekleyin ya da kendi kararınızla durdurun: kill ${blocker.claimer ?? blocker.ownerPid}`);
  }
  for (const e of entries) {
    const claimed = `${OWNER_FILE}.stale-${OWNER_PID}`;
    try {
      fs.renameSync(path.join(WORK, e.file), claimed);
    } catch (err) {
      if (err.code === 'ENOENT') throw new Error('önceki kalıntıyı başka bir koşu sahiplendi; bu koşu başlamadı, hiçbir şeye dokunmadı');
      throw err;
    }
    await clearPrevious(e.record);
    fs.rmSync(claimed, { force: true });
  }
  // Kendi kaydını özel oluşturur (varsa EEXIST: başka biri önce davrandı, dur). Yalnız bundan sonra dizini temizler.
  createOwnerExclusive({ pid: OWNER_PID, startedAt: new Date().toISOString(), specs, requested, tsconfigInserted: [] });
  runStarted = true;
  for (const e of fs.readdirSync(WORK)) {
    if (e !== path.basename(OWNER_FILE)) fs.rmSync(path.join(WORK, e), { recursive: true, force: true });
  }
  process.on('SIGINT', () => shutdown('SIGINT'));
  process.on('SIGTERM', () => shutdown('SIGTERM'));

  const heavyPresent = specs.length === 0 ? fs.existsSync(path.join(ROOT, HEAVY_SPEC)) : specs.includes(HEAVY_SPEC);

  // S-4: yük yüksekse karardan önce bir süre bekle, yeniden ölç. Hâlâ yüksekse capShards sıralıya düşürür.
  const cpus = os.cpus().length;
  const load = await settleLoad({ sample: () => os.loadavg()[0], cpus, sleep, log });
  if (load.waitedMs > 0) log(`yük beklemesi: ${Math.round(load.waitedMs / 1000)} sn; ilk ${load.firstLoad1.toFixed(2)}, son ${load.load1.toFixed(2)}`);

  const cap = capShards({
    requested,
    memAvailMiB: availableMemMiB(),
    cpus,
    load1: load.load1,
    dockerOk: dockerReady(),
    extra: heavyPresent ? 1 : 0,
  });

  // Listeleme, koşacak yolun ortamıyla yapılır (B-B): sıralı yolda süzülmez, parçalı yolda süzülür.
  const listDir = path.join(WORK, 'list');
  fs.mkdirSync(listDir, { recursive: true });
  const listEnv = { ...suiteEnv(process.env, { sequential: cap.sequential }), E2E_PARTS_OWNER: String(OWNER_PID) };
  const fullListed = await listCount(specs, { env: listEnv, dir: listDir });
  log(`karar: ${cap.reason}; tam liste ${fullListed} test`);
  if (!cap.sequential) {
    // B-B: süzülen değişkenlerin ADI loglanır, değeri asla.
    const droppedVars = droppedE2eNames(process.env);
    if (droppedVars.length) log(`E2E_* değişkenleri parçalara geçmedi (yalnız ad): ${droppedVars.join(' ')}`);
  } else {
    // N-1: sıralı yolda çağıranın E2E_* değerleri aynen geçer (B-B). Yalnız ADLAR loglanır, değerler asla.
    const seqE2e = sequentialE2eNames(process.env);
    if (seqE2e.names.length) log(`sıralı yol: çağıranın E2E_* değişkenleri geçti (yalnız ad): ${seqE2e.names.join(' ')}`);
    for (const n of seqE2e.risky) {
      log(`UYARI: ${n} sıralı koşuya geçiyor; testler bu hedefe gider (parçalı koşudaki izolasyon yok). Değer loglanmadı.`);
    }
  }

  let results;
  let partListedTotal = fullListed;
  if (cap.sequential) {
    const seq = await runSequential(specs, fullListed);
    results = seq.results;
    partListedTotal = seq.listed;
  } else {
    const plan = buildPartPlan({ shards: cap.shards, heavyPresent });
    for (const part of plan) {
      part.listed = await listCount(partArgs(part, specs), { env: listEnv, dir: path.join(WORK, part.name) });
    }
    const listedAll = plan.map((p) => p.listed);
    const total = auditListing({ fullListed, partListed: listedAll });
    log(`sayım: ${plan.map((p) => `${p.name}=${p.listed}`).join(' ')} → toplam ${listedAll.reduce((a, b) => a + b, 0)} / tam ${fullListed}`);
    if (!total.ok) {
      log(`✖ sayım denetimi kırmızı: ${total.reason}`);
      await cleanupRun({ keepContainers: keep });
      process.exitCode = 1;
      return;
    }
    const { kept, dropped } = keepNonEmptyParts(plan);
    if (dropped.length) log(`boş parça düşürüldü (listelenen test yok): ${dropped.map((p) => p.name).join(' ')}`);
    // B-A: tsconfig'i tek yazıcı olarak, parçalar başlamadan önce hazırla.
    prepareTsconfig(kept.map((p) => partDistDir(p.name)));
    // Portlar: her parça kendi boş portunu alır (sırayla, çakışmasız).
    let cursor = Number(process.env.E2E_PORT) || 3400;
    const ports = [];
    for (let i = 0; i < kept.length; i += 1) {
      const e2ePort = await freePort(cursor);
      cursor = e2ePort + 1;
      ports.push({ e2ePort });
    }
    results = await Promise.all(kept.map((part, i) => runPart(part, specs, ports[i]).catch((err) => ({
      name: part.name, ok: false, code: 1, reason: err.message, listed: part.listed, ran: null,
    }))));
  }

  const totalAudit = cap.sequential
    ? null
    : auditListing({ fullListed, partListed: results.map((r) => r.listed ?? 0) });
  const verdict = aggregate(results, totalAudit);
  const cleaned = await cleanupRun({ keepContainers: keep });
  // N-2: geri almadan sonra koşunun glob'u hâlâ duruyorsa koşu kırmızı; kullanıcının kendi düzenlemesi tek başına değil.
  const failed = [...verdict.failed];
  let code = verdict.code;
  if (cleaned.tsconfigLeft.length) {
    failed.push(`tsconfig: koşunun glob'ları hâlâ duruyor (${cleaned.tsconfigLeft.join(' ')}); elle kaldırın`);
    code = code || 1;
  }

  console.log('\ne2e parçalar:');
  for (const r of results) {
    console.log(`  ${r.ok ? '✔' : '✖'} ${r.name}: listelenen ${r.listed}, ${r.ok ? 'hepsi koştu' : r.reason}${r.logFile ? `  (${r.logFile})` : ''}`);
  }
  console.log(`  sayım: tam liste ${partListedTotal}, toplam denetim ${cap.sequential ? 'tek sıralı koşu' : totalAudit.ok ? 'tamam' : totalAudit.reason}`);
  if (failed.length) {
    console.log(`✖ e2e parçalı koşu kırmızı:\n  ${failed.join('\n  ')}`);
    process.exitCode = code || 1;
  } else {
    console.log(`✔ e2e parçalı koşu yeşil (${results.length} parça, ${partListedTotal} test)`);
    process.exitCode = 0;
  }
}

main().catch(async (err) => {
  console.error(`✖ e2e parçalı koşu: ${err.message}`);
  if (runStarted && !shuttingDown) await cleanupRun({ keepContainers: false });
  process.exit(1);
});
