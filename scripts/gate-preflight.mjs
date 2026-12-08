#!/usr/bin/env node
// NG-477 (A): push ön koşul kontrolü. Gate kilidine girmeden ÖNCE çalışır; biri tutmazsa
// 35 dk'lık tam gate'e hiç başlanmadan net bir Türkçe mesajla durur.
//
// Kontroller (hepsi hızlı; uzak erişim kısa zaman aşımıyla):
//   1. git dizini var mı (worktree'de .git dosyasının gösterdiği gitdir diskte gerçekten var mı)
//   2. veritabanı URL'i var mı (DATABASE_URL ortamda ya da ./.env'de) ve DB adı ayrıştırılabiliyor mu
//   3. origin uzak erişilebilir mi (`git ls-remote`, varsayılan 10 sn)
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

// Tüm kontroller; her biri bağımsız çalışır ki kullanıcı bir seferde tüm eksikleri görsün.
export function runPreflight({ cwd, env, dotenvText, gitDirFn, lsRemoteFn }) {
  const checks = [
    checkGitDir(cwd, gitDirFn),
    checkDatabaseUrl(env, dotenvText),
    checkRemote(lsRemoteFn),
  ]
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

export function realPreflight(cwd = process.cwd()) {
  let dotenvText
  try {
    dotenvText = fs.readFileSync(path.join(cwd, '.env'), 'utf8')
  } catch {
    dotenvText = undefined
  }
  return runPreflight({
    cwd,
    env: process.env,
    dotenvText,
    gitDirFn: realGitDir,
    lsRemoteFn: () => realLsRemote(cwd),
  })
}

export function formatReport(report) {
  const lines = report.checks.map((c) => `  ${c.ok ? '✔' : '✖'} ${c.name}: ${c.message}`)
  return lines.join('\n')
}

// CLI
if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  const report = realPreflight()
  console.log(`push ön koşul kontrolü:\n${formatReport(report)}`)
  process.exit(report.ok ? 0 : 1)
}
