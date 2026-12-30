#!/usr/bin/env node
// NG-688: yerel e2e'yi CI'deki gibi yalıtılmış parçalarda aynı anda koşar (docs/GATE.md, "Yerel parçalı e2e").
//
//   node scripts/gate-e2e-parts.mjs                 # tam suite; E2E_PARTS (varsayılan 4) shard + ağır spec
//   node scripts/gate-e2e-parts.mjs tests/e2e/a.spec.ts   # yalnız verilen spec'ler (doğrulama için)
//
// Her parça kendi Postgres, mailpit ve MinIO konteynerini, kendi `next dev` sunucusunu (E2E_PORT), kendi
// veritabanını (`pnpm db:setup`), kendi `distDir`'ini (.e2e-parts/<parça>/next) ve kendi çıktı dizinini alır.
// Karar mantığı scripts/gate-e2e-parts-lib.mjs'te (saf fonksiyonlar, birim testli).
// Sıralı koşuya düşülürse (docker yok, yük/bellek yetersiz) gate'in mevcut ortamında tek `playwright test`
// koşar: bugünkü davranış.
// Kırmızılık: bir parça düşerse, ölürse ya da listelenen test koşmazsa çıkış kodu kırmızıdır.
// Konteynerler her durumda silinir (E2E_PARTS_KEEP=1 hariç).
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
  buildPartPlan,
  capShards,
  classifyPart,
  countListed,
  timingSlack,
} from './gate-e2e-parts-lib.mjs';

const ROOT = path.join(import.meta.dirname, '..');
const WORK = path.join(ROOT, '.e2e-parts');
const DB_NAME = 'fabrika_gate';
// CI ile aynı görüntüler; MinIO ve mailpit digest ile sabitlenmiş (ci.yml).
const PG_IMAGE = 'pgvector/pgvector:pg16';
const MAILPIT_IMAGE = 'axllent/mailpit@sha256:ed9b00c609e77e99c79b93f1178255ebc271868920f2c69a8d166bd5634ed10d';
const MINIO_IMAGE = 'cgr.dev/chainguard/minio@sha256:4cf4831a2bbcf13ddca09c1cbcc9faff716dd3c4247e0babc32864b8ee8e0034';
// Yalnızca yerel, atılabilir kimlik bilgileri (ci.yml ile aynı); hiçbir paylaşımlı veritabanına dokunmaz.
const CREDS = {
  AUTH_SECRET: 'ci-vitest-auth-secret-fixture-not-for-any-deployment',
  TAX_ID_ENCRYPTION_KEY: '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef',
};

const children = new Set();
const containers = new Set();
let interrupted = null;

const log = (msg) => console.log(`${new Date().toISOString()} [e2e-parts] ${msg}`);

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

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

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

/** Bir süreci çalıştırır, çıktısını log dosyasına yazar. Çıkış kodu ya da sinyal döner. */
function runLogged(cmd, args, { env, logFile }) {
  return new Promise((resolve) => {
    const out = fs.openSync(logFile, 'a');
    let done = false;
    const finish = (res) => {
      if (done) return;
      done = true;
      children.delete(child);
      fs.closeSync(out);
      resolve(res);
    };
    const child = spawn(cmd, args, {
      cwd: ROOT,
      env,
      stdio: ['ignore', out, out],
      shell: process.platform === 'win32',
    });
    children.add(child);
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

function partEnv({ name, e2ePort, pgPort, smtpPort, mailHttp, minioPort }) {
  const dir = path.join(WORK, name);
  const dbUrl = `postgresql://fabrika:fabrika@127.0.0.1:${pgPort}/${DB_NAME}`;
  const minio = `http://127.0.0.1:${minioPort}`;
  const cpus = os.cpus().length;
  // E2E_DATABASE_URL playwright.config.ts'te DATABASE_URL'i ezer; bu parçanın kendi veritabanı önce gelmeli.
  const inherited = { ...process.env };
  delete inherited.E2E_DATABASE_URL;
  return {
    ...inherited,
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
    E2E_DIST_DIR: path.posix.join('.e2e-parts', name, 'next'),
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
  };
}

/** Parçanın konteynerlerini açar, hazır olmasını bekler. Hepsi açıksa portları döner. */
async function startPartServices(name) {
  const cname = (suffix) => `fabrika-e2e-${name}-${suffix}-${process.pid}`;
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

/** Sıralı koşu: gate'in mevcut ortamında tek `playwright test`, bugünkü davranış. */
async function runSequential(specs) {
  const dir = path.join(WORK, 'seq');
  fs.mkdirSync(dir, { recursive: true });
  const env = { ...process.env, PLAYWRIGHT_JSON_OUTPUT_NAME: path.join(dir, 'report.json') };
  const run = await runLogged('pnpm', ['exec', 'playwright', 'test', '--reporter=list,json', ...specs],
    { env, logFile: path.join(dir, 'run.log') });
  const report = readJson(env.PLAYWRIGHT_JSON_OUTPUT_NAME);
  const listed = countListed(report);
  const audit = auditPart({ listed, stats: report?.stats });
  const verdict = classifyPart({ code: run.code, signal: run.signal, audit });
  return { results: [{ name: 'seq', ok: verdict.ok, code: verdict.code, reason: verdict.reason, listed, logFile: path.join(dir, 'run.log') }], listed };
}

function tsconfigDirty() {
  return spawnSync('git', ['diff', '--quiet', '--', 'tsconfig.json'], { cwd: ROOT }).status !== 0;
}

function killChildrenAndExit(signal) {
  interrupted = signal;
  for (const c of children) c.kill(signal);
  removeContainers();
  process.exit(signal === 'SIGINT' ? 130 : 143);
}

async function main() {
  const specs = process.argv.slice(2);
  const requested = Number(process.env.E2E_PARTS ?? DEFAULT_SHARDS);
  if (!Number.isInteger(requested) || requested < 1) throw new Error(`E2E_PARTS geçersiz: ${process.env.E2E_PARTS}`);
  const keep = process.env.E2E_PARTS_KEEP === '1';
  const tsconfigWasClean = !tsconfigDirty();
  fs.rmSync(WORK, { recursive: true, force: true });
  fs.mkdirSync(WORK, { recursive: true });
  process.on('SIGINT', () => killChildrenAndExit('SIGINT'));
  process.on('SIGTERM', () => killChildrenAndExit('SIGTERM'));

  // Listeleme: tam sayı (denetimin referansı) ve parçalı düzenin sayısı.
  const listDir = path.join(WORK, 'list');
  fs.mkdirSync(listDir, { recursive: true });
  const baseEnv = { ...process.env };
  const fullListed = await listCount(specs, { env: baseEnv, dir: listDir });
  const heavyPresent = specs.length === 0 ? fs.existsSync(path.join(ROOT, HEAVY_SPEC)) : specs.includes(HEAVY_SPEC);

  const cap = capShards({
    requested,
    memAvailMiB: availableMemMiB(),
    cpus: os.cpus().length,
    load1: os.loadavg()[0],
    dockerOk: dockerReady(),
    extra: heavyPresent ? 1 : 0,
  });
  log(`karar: ${cap.reason}; tam liste ${fullListed} test`);
  const plan = buildPartPlan({ shards: cap.shards, heavyPresent });

  let results;
  let partListedTotal = fullListed;
  if (cap.sequential) {
    const seq = await runSequential(specs);
    results = seq.results;
    partListedTotal = seq.listed;
  } else {
    const partListed = [];
    for (const part of plan) {
      part.listed = await listCount(partArgs(part, specs), { env: baseEnv, dir: path.join(WORK, part.name) });
      partListed.push(part.listed);
    }
    const total = auditListing({ fullListed, partListed });
    log(`sayım: ${plan.map((p) => `${p.name}=${p.listed}`).join(' ')} → toplam ${partListed.reduce((a, b) => a + b, 0)} / tam ${fullListed}`);
    if (!total.ok) {
      log(`✖ sayım denetimi kırmızı: ${total.reason}`);
      removeContainers();
      process.exitCode = 1;
      return;
    }
    // Portlar: her parça kendi boş portunu alır (sırayla, çakışmasız).
    let cursor = Number(process.env.E2E_PORT) || 3400;
    const ports = [];
    for (let i = 0; i < plan.length; i += 1) {
      const e2ePort = await freePort(cursor);
      cursor = e2ePort + 1;
      ports.push({ e2ePort });
    }
    const settled = await Promise.all(plan.map((part, i) => runPart(part, specs, ports[i]).catch((err) => ({
      name: part.name, ok: false, code: 1, reason: err.message, listed: part.listed, ran: null,
    }))));
    results = settled;
    partListedTotal = fullListed;
  }

  const totalAudit = auditListing({ fullListed, partListed: results.map((r) => r.listed ?? 0) });
  const verdict = aggregate(results, cap.sequential ? { ok: true } : totalAudit);
  if (!keep) removeContainers();
  if (tsconfigWasClean && tsconfigDirty()) {
    spawnSync('git', ['checkout', '--', 'tsconfig.json'], { cwd: ROOT });
    log('tsconfig.json geri alındı (next dev yeniden yazmıştı)');
  }

  console.log('\ne2e parçalar:');
  for (const r of results) {
    console.log(`  ${r.ok ? '✔' : '✖'} ${r.name}: listelenen ${r.listed}, ${r.ok ? 'hepsi koştu' : r.reason}${r.logFile ? `  (${r.logFile})` : ''}`);
  }
  console.log(`  sayım: tam liste ${partListedTotal}, toplam denetim ${cap.sequential ? 'tek parça' : totalAudit.ok ? 'tamam' : totalAudit.reason}`);
  if (verdict.failed.length) {
    console.log(`✖ e2e parçalı koşu kırmızı:\n  ${verdict.failed.join('\n  ')}`);
    process.exitCode = verdict.code;
  } else {
    console.log(`✔ e2e parçalı koşu yeşil (${results.length} parça, ${partListedTotal} test)`);
    process.exitCode = 0;
  }
  if (interrupted) process.exitCode = interrupted === 'SIGINT' ? 130 : 143;
}

main().catch((err) => {
  console.error(`✖ e2e parçalı koşu: ${err.message}`);
  removeContainers();
  process.exit(1);
});
