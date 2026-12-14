#!/usr/bin/env node
// NG-477 (A): push ön koşul kontrolü. Gate kilidine girmeden ÖNCE çalışır; biri tutmazsa
// 35 dk'lık tam gate'e hiç başlanmadan net bir Türkçe mesajla durur.
//
// Kontroller (hepsi hızlı; uzak erişim kısa zaman aşımıyla):
//   1. git dizini var mı (worktree'de .git dosyasının gösterdiği gitdir diskte gerçekten var mı)
//   2. veritabanı URL'i var mı (DATABASE_URL ortamda ya da ./.env'de) ve DB adı ayrıştırılabiliyor mu
//   3. origin uzak erişilebilir mi (`git ls-remote`, varsayılan 10 sn)
//   4. izole DB şeması Prisma şemasının gerisinde mi (NG-482)
//   5. DB apply-order.txt'teki tüm migration'lardan geçmiş mi (NG-560; kayıt: apply-migrations.sh)
//   6. max_connections ≥ 300 mü (NG-560; yalnız uyarı, durdurmaz)
//
// Gizlilik: parola ya da URL'in tamamı hiçbir mesaja yazılmaz; yalnız host:port/db.
// Kullanım (CLI): node scripts/gate-preflight.mjs   → exit 0 hazır, exit 1 ilk sorunlarla.
// gate-lock.mjs yalnız gate:core koşularında bu modülü çağırır (diğer komutları etkilemez).
import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import { pathToFileURL } from 'node:url'

export const REMOTE_TIMEOUT_MS = 10_000

// Dosya sistemi ve git çağrıları enjekte edilir: testler gerçek git/ağ olmadan koşar.
// gitDirFn(cwd) → git'in yazdığı gitdir yolu (göreli olabilir) ya da null.
// lsRemoteFn() → { status, stderr } (zaman aşımında status null).
export function checkGitDir(cwd, gitDirFn) {
  const gitDir = gitDirFn(cwd)
  if (!gitDir) {
    return { ok: false, name: 'git dizini', message: 'git deposu bulunamadı; bu klasör bir git worktree/checkout değil.' }
  }
  const abs = path.resolve(cwd, gitDir)
  if (!fs.existsSync(abs)) {
    return {
      ok: false,
      name: 'git dizini',
      message: `git dizini diskte yok (${abs}); worktree'nin .git dosyası kırık olabilir. "git worktree repair" dene.`,
    }
  }
  return { ok: true, name: 'git dizini', message: 'git dizini tamam.' }
}

// .env satırı: "DATABASE_URL=..." ya da dotenv'in kabul ettiği "export DATABASE_URL=...".
// Yorum satırı ("# ...") bu kalıpla eşleşmez: kalıp satır başında yalnız boşluk/export/DATABASE_URL ister.
const DB_URL_LINE = /^\s*(?:export\s+)?DATABASE_URL\s*=/

// DATABASE_URL: önce ortam, yoksa .env metni. Değer parola içerebilir; asla yazdırılmaz.
export function readDatabaseUrl(env, dotenvText) {
  if (env.DATABASE_URL) return env.DATABASE_URL
  if (!dotenvText) return undefined
  let value
  for (const line of dotenvText.split('\n')) {
    if (DB_URL_LINE.test(line)) value = line.replace(DB_URL_LINE, '').trim()
  }
  return value?.replace(/^"(.*)"$/, '$1').replace(/^'(.*)'$/, '$1') || undefined
}

// Yalnız host:port/db döner; parola ve kullanıcı adı hiçbir zaman çıkmaz.
export function describeDbTarget(url) {
  let u
  try {
    u = new URL(url)
  } catch {
    return null
  }
  const db = u.pathname.replace(/^\//, '')
  if (!/^(postgres|postgresql):$/.test(u.protocol) || !u.hostname || !db) return null
  const port = u.port ? `:${u.port}` : ''
  return `${u.hostname}${port}/${db}`
}

export function checkDatabaseUrl(env, dotenvText) {
  const url = readDatabaseUrl(env, dotenvText)
  if (!url) {
    return {
      ok: false,
      name: 'veritabanı URL',
      message: 'DATABASE_URL tanımlı değil (ne ortamda ne .env\'de); kapı hangi veritabanına karşı koşacağını bilmiyor. CLAUDE.md "Worktree\'de gate" tarifine bak.',
    }
  }
  const target = describeDbTarget(url)
  if (!target) {
    return {
      ok: false,
      name: 'veritabanı URL',
      message: 'DATABASE_URL ayrıştırılamadı ya da veritabanı adı yok (beklenen: postgresql://kullanici:parola@host:port/db). Parolada # ya da @ varsa URL-encode et (%23, %40). Değer yazdırılmadı.',
    }
  }
  return { ok: true, name: 'veritabanı URL', message: `veritabanı: ${target}` }
}

export function checkRemote(lsRemoteFn) {
  const res = lsRemoteFn()
  if (res.status === 0) return { ok: true, name: 'uzak (origin)', message: 'origin erişilebilir.' }
  if (res.status === null) {
    return {
      ok: false,
      name: 'uzak (origin)',
      message: `origin ${REMOTE_TIMEOUT_MS / 1000} sn içinde yanıt vermedi; ağ ya da GitHub erişimi yok. Gate başlatılmadı.`,
    }
  }
  return {
    ok: false,
    name: 'uzak (origin)',
    message: `origin erişilemiyor (git ls-remote çıkış kodu ${res.status}). Kimlik doğrulama ya da ağ sorununu kontrol et. Gate başlatılmadı.`,
  }
}

export const SCHEMA_TIMEOUT_MS = 120_000

// NG-482: `prisma migrate diff --script` çıktısından yalnız EKSİK tablo ve kolonu alır
// (DB'de yok, schema.prisma'da var). Fazla DB nesneleri (DROP), index, enum, RLS politikaları
// ve rls.sql / migrations kaynaklı farklar yanlış alarm sayılmaz.
export function missingSchemaParts(sql) {
  const parts = []
  for (const m of sql.matchAll(/^CREATE TABLE\s+"?([^"\s(]+)"?/gim)) parts.push(`tablo ${m[1]}`)
  for (const m of sql.matchAll(/^ALTER TABLE\s+"?([^"\s]+)"?\s+ADD COLUMN\s+"?([^"\s]+)"?/gim)) {
    parts.push(`${m[1]}.${m[2]}`)
  }
  return parts
}

// Salt-okunur: yalnız karşılaştırır, hiçbir şey uygulamaz. diffFn(dbUrl) → { status, stdout }.
export function checkSchemaDrift(dbUrl, diffFn) {
  const name = 'izole DB şeması'
  const res = diffFn(dbUrl)
  if (res.status === null) {
    return { ok: false, name, message: `şema karşılaştırması ${SCHEMA_TIMEOUT_MS / 1000} sn içinde bitmedi. Gate başlatılmadı.` }
  }
  if (res.status !== 0) {
    return {
      ok: false,
      name,
      message: `şema karşılaştırması çalışmadı (prisma çıkış kodu ${res.status}); veritabanı erişilebilir mi kontrol et. Gate başlatılmadı.`,
    }
  }
  const missing = missingSchemaParts(res.stdout ?? '')
  if (missing.length === 0) return { ok: true, name, message: 'tablo ve kolonlar Prisma şemasıyla uyumlu.' }
  const shown = missing.slice(0, 8).join(', ')
  const more = missing.length > 8 ? ` (ve ${missing.length - 8} tane daha)` : ''
  return {
    ok: false,
    name,
    message: `izole DB şeması geride; eksik: ${shown}${more}. Önce "pnpm db:setup" koş, sonra yeniden push et. Gate kilidi alınmadı.`,
  }
}

// NG-560: apply-order.txt satırları (apply-migrations.sh ile aynı kural: # sonrası yorum, boşluklar atılır).
export function parseApplyOrder(text) {
  const out = []
  for (const raw of text.split('\n')) {
    const line = raw.replace(/#.*$/, '').replace(/\s+/g, '')
    if (line) out.push(line)
  }
  return out
}

export const DB_STATE_TIMEOUT_MS = 30_000
export const MIN_MAX_CONNECTIONS = 300

// NG-560 (1): DB'nin geçtiği migration listesi (apply-migrations.sh'in yazdığı
// public.fabrika_applied_migrations()) apply-order.txt'i kapsıyor mu. Kapsamıyorsa dev merge'ünden
// gelen migration bu DB'ye uygulanmamıştır: canlı testler alakasız hatalarla düşer (NG-552'de 18 kırmızı).
// state: gate-db-state.mjs çıktısı ya da { error }. applied null → kayıt yok (eski kurulum).
export function checkMigrationsApplied(listed, state) {
  const name = 'izole DB migration\'ları'
  if (state.error) {
    return { ok: false, name, message: `DB durumu okunamadı (${state.error}). Gate başlatılmadı.` }
  }
  const last = listed[listed.length - 1] ?? '(boş liste)'
  if (state.applied === null) {
    return {
      ok: false,
      name,
      message: `DB'de uygulanan migration kaydı yok (apply-order.txt sonu: ${last}); bu DB eski bir db:setup ile kurulmuş ya da zincir yarıda kalmış. Önce "pnpm db:setup" koş, sonra yeniden push et. Gate kilidi alınmadı.`,
    }
  }
  const have = new Set(state.applied)
  const missing = listed.filter((f) => !have.has(f))
  if (missing.length === 0) {
    return { ok: true, name, message: `apply-order.txt'teki ${listed.length} migration uygulanmış (son: ${last}).` }
  }
  const shown = missing.slice(-5).join(', ')
  const more = missing.length > 5 ? ` (ve ${missing.length - 5} tane daha)` : ''
  return {
    ok: false,
    name,
    message: `DB apply-order.txt'in gerisinde; uygulanmamış: ${shown}${more}. Önce "pnpm db:setup" koş (dev merge sonrası gerekir), sonra yeniden push et. Gate kilidi alınmadı.`,
  }
}

// NG-560 (2): izole konteyner varsayılan max_connections=100 ile kurulursa tam gate yükünde ilgisiz
// canlı testler "timeout exceeded when trying to connect" ile düşer (NG-556: 10 dosya, 33 test).
// Uyarıdır, durdurmaz: kapı yine geçebilir; ama düzeltme komutu burada yazılı.
export function checkMaxConnections(state) {
  const name = 'max_connections'
  if (state.error || typeof state.maxConnections !== 'number') {
    return { ok: true, warn: true, name, message: 'okunamadı; kontrol atlandı.' }
  }
  if (state.maxConnections >= MIN_MAX_CONNECTIONS) {
    return { ok: true, name, message: `${state.maxConnections} (≥ ${MIN_MAX_CONNECTIONS}).` }
  }
  return {
    ok: true,
    warn: true,
    name,
    message:
      `${state.maxConnections} (< ${MIN_MAX_CONNECTIONS}); tam gate yükünde canlı testler bağlantı zaman aşımıyla düşebilir. ` +
      `Düzelt: docker exec <konteyner> psql -U fabrika -d postgres -c "ALTER SYSTEM SET max_connections = ${MIN_MAX_CONNECTIONS}" && docker restart <konteyner>`,
  }
}

// NG-568: kararlı taban ÖLÇÜMDEN gelir, tohum sayısından değil. Taze `pnpm db:setup` + sabit slug/e-posta
// taşıyan e2e ve canlı fixture'lar her koşuda AYNI kayıtları yeniden üretir (upsert, sayı artmaz).
// fabrika_test_ng568 üzerinde iki ardışık gate sonrası kararlı durum: 14 kiracı, 22 kullanıcı (ölçüldü).
// Bu sayılar fixture tabanıdır, kalıntı değildir; kalıntı yalnız bu tabanın üstündeki birikimdir.
export const EXPECTED_TENANTS = 14
export const EXPECTED_USERS = 22
// Eşik tabanın üstü: sabit slug dışında yeni kiracı/kullanıcı üreten sızıntılı bir koşu bunu aşar.
// TEK tanım burada; uyarı ve birim testleri buradan okur.
export const RESIDUE_TENANT_SLACK = 2
export const RESIDUE_USER_SLACK = 4
export const RESIDUE_TENANT_LIMIT = EXPECTED_TENANTS + RESIDUE_TENANT_SLACK
export const RESIDUE_USER_LIMIT = EXPECTED_USERS + RESIDUE_USER_SLACK

// Uyarıdır, durdurmaz (NG-560 max_connections ile aynı kural). Düzeltme: DB'yi yeniden kur.
export function checkResidue(state) {
  const name = 'test kalıntısı'
  if (state.error || typeof state.tenants !== 'number' || typeof state.users !== 'number') {
    return { ok: true, warn: true, name, message: 'okunamadı; kontrol atlandı.' }
  }
  const counts = `kiracı ${state.tenants} (taban ${EXPECTED_TENANTS}), kullanıcı ${state.users} (taban ${EXPECTED_USERS})`
  if (state.tenants <= RESIDUE_TENANT_LIMIT && state.users <= RESIDUE_USER_LIMIT) {
    return { ok: true, name, message: `kararlı taban düzeyinde: ${counts}.` }
  }
  return {
    ok: true,
    warn: true,
    name,
    message:
      `${counts}; eşik kiracı ${RESIDUE_TENANT_LIMIT}, kullanıcı ${RESIDUE_USER_LIMIT} — önceki koşuların test verisi birikmiş. ` +
      `Düzelt: izole DB'yi yeniden kur (drop/create + pnpm db:setup).`,
  }
}

// Tüm kontroller; her biri bağımsız çalışır ki kullanıcı bir seferde tüm eksikleri görsün.
// schemaFn verilmezse şema kontrolü atlanır (testler ve eski çağrılar için); gerçek push'ta verilir.
// dbStateFn + applyOrder verilirse (NG-560) migration kaydı ve max_connections da kontrol edilir.
/**
 * @param {{
 *   cwd: string,
 *   env: Record<string, string | undefined>,
 *   dotenvText?: string,
 *   gitDirFn: (cwd: string) => string | null,
 *   lsRemoteFn: () => { status: number | null, stderr: string },
 *   schemaFn?: (dbUrl: string) => { status: number | null, stdout?: string },
 *   dbStateFn?: (dbUrl: string) => { maxConnections?: number | null, applied?: string[] | null, error?: string },
 *   applyOrder?: string[],
 * }} opts
 */
export function runPreflight({ cwd, env, dotenvText, gitDirFn, lsRemoteFn, schemaFn, dbStateFn, applyOrder }) {
  const checks = [
    checkGitDir(cwd, gitDirFn),
    checkDatabaseUrl(env, dotenvText),
    checkRemote(lsRemoteFn),
  ]
  if (schemaFn) {
    const url = readDatabaseUrl(env, dotenvText)
    checks.push(
      url
        ? checkSchemaDrift(url, schemaFn)
        : { ok: false, name: 'izole DB şeması', message: 'veritabanı URL yok; şema karşılaştırması yapılamadı.' },
    )
  }
  if (dbStateFn && applyOrder) {
    const url = readDatabaseUrl(env, dotenvText)
    if (url) {
      const state = dbStateFn(url)
      checks.push(checkMigrationsApplied(applyOrder, state), checkMaxConnections(state), checkResidue(state))
    } else {
      checks.push({ ok: false, name: 'izole DB migration\'ları', message: 'veritabanı URL yok; migration kaydı okunamadı.' })
    }
  }
  return { ok: checks.every((c) => c.ok), checks }
}

// --- Gerçek (üretim) bağlantıları ---
export function realGitDir(cwd) {
  const res = spawnSync('git', ['rev-parse', '--git-dir'], { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] })
  return res.status === 0 ? res.stdout.trim() : null
}

export function realLsRemote(cwd) {
  const res = spawnSync('git', ['ls-remote', '--heads', 'origin'], {
    cwd,
    encoding: 'utf8',
    stdio: ['ignore', 'ignore', 'pipe'],
    timeout: REMOTE_TIMEOUT_MS,
  })
  // Zaman aşımında spawnSync status'u null bırakır (signal SIGTERM).
  return { status: res.error || res.signal ? null : res.status, stderr: res.stderr }
}

// URL'i argüman olarak değil ortam değişkeni üzerinden geçirir (parola süreç listesinde görünmesin).
// --from-config-datasource: prisma.config.ts → DATABASE_URL. --script: SQL yazar, hiçbir şey uygulamaz.
export function realSchemaDiff(cwd, dbUrl) {
  const res = spawnSync(
    'pnpm',
    ['exec', 'prisma', 'migrate', 'diff', '--from-config-datasource', '--to-schema', 'prisma/schema.prisma', '--script'],
    {
      cwd,
      env: { ...process.env, DATABASE_URL: dbUrl },
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
      timeout: SCHEMA_TIMEOUT_MS,
    },
  )
  return { status: res.error || res.signal ? null : res.status, stdout: res.stdout ?? '' }
}

// NG-560: gate-db-state.mjs'i ayrı süreçte koşar (URL ortamda). Salt-okunur.
export function realDbState(cwd, dbUrl) {
  const res = spawnSync(process.execPath, [path.join(cwd, 'scripts', 'gate-db-state.mjs')], {
    cwd,
    env: { ...process.env, GATE_DB_STATE_URL: dbUrl },
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
    timeout: DB_STATE_TIMEOUT_MS,
  })
  if (res.error || res.signal) return { error: `${DB_STATE_TIMEOUT_MS / 1000} sn içinde yanıt yok` }
  if (res.status !== 0) {
    const why = (res.stderr ?? '').trim().split('\n').pop() || `çıkış kodu ${res.status}`
    return { error: why.slice(0, 200) }
  }
  try {
    const parsed = JSON.parse(res.stdout)
    return {
      maxConnections: parsed.maxConnections,
      applied: Array.isArray(parsed.applied) ? parsed.applied : null,
      tenants: typeof parsed.tenants === 'number' ? parsed.tenants : null,
      users: typeof parsed.users === 'number' ? parsed.users : null,
    }
  } catch {
    return { error: 'gate-db-state çıktısı okunamadı' }
  }
}

export function realPreflight(cwd = process.cwd()) {
  let dotenvText
  try {
    dotenvText = fs.readFileSync(path.join(cwd, '.env'), 'utf8')
  } catch {
    dotenvText = undefined
  }
  let applyOrder
  try {
    applyOrder = parseApplyOrder(fs.readFileSync(path.join(cwd, 'prisma', 'migrations', 'apply-order.txt'), 'utf8'))
  } catch {
    applyOrder = undefined
  }
  return runPreflight({
    cwd,
    env: process.env,
    dotenvText,
    gitDirFn: realGitDir,
    lsRemoteFn: () => realLsRemote(cwd),
    schemaFn: (dbUrl) => realSchemaDiff(cwd, dbUrl),
    dbStateFn: (dbUrl) => realDbState(cwd, dbUrl),
    applyOrder,
  })
}

export function formatReport(report) {
  const lines = report.checks.map((c) => `  ${c.ok ? (c.warn ? '⚠' : '✔') : '✖'} ${c.name}: ${c.message}`)
  return lines.join('\n')
}

// CLI
if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  const report = realPreflight()
  console.log(`push ön koşul kontrolü:\n${formatReport(report)}`)
  process.exit(report.ok ? 0 : 1)
}
