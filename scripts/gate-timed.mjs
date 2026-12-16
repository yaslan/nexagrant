#!/usr/bin/env node
// NG-477 (B): gate:core adımlarını tek tek süren sarmalayıcı.
//
// Neden: 35 dk'lık gate kırıldığında hangi adımın ne kadar sürdüğü ve nerede kırıldığı yalnız
// terminal kaydırmasında kalıyordu. Şimdi her adım süresi ve çıkış kodu
// <LOCK_DIR>.history.jsonl dosyasına `kind:"step"` satırı olarak yazılır ve log'a basılır.
//
// Adım listesi package.json'daki `gate:steps` (eski gate:core zinciri, aynen). `gate:core` bu betiği
// çağırır; gate-lock.mjs yine `pnpm run gate:core` ile tanır, önbellek ve sıra davranışı değişmez.
// Zincir semantiği korunur: ilk başarısız adımda durur, o adımın çıkış kodu koşunun çıkış kodudur.
//
// Geriye uyumluluk: tam koşu satırları (kind yok, { at, ms, ok, command }) aynen yazılır; ETA
// (gate-lock.mjs estimateMs) `kind:"step"` satırlarını saymaz.
//
// Kayıt biçimi (adım başına bir satır):
//   { at, kind:"step", command, step:<1-tabanlı no>, name, ms, code, ok, failedStep?:<no> }
import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { pathToFileURL } from 'node:url'

// Adımları ayrıştırır: " && " ile bölünür; boş parçalar atılır. Zincir dışında ayraç yoksa tek adım.
export function parseGateSteps(chain) {
  if (typeof chain !== 'string') return []
  return chain
    .split('&&')
    .map((s) => s.trim())
    .filter(Boolean)
}

/** @param {Record<string, string | undefined>} [env] */
export function historyFile(env = process.env) {
  const lockDir = env.FONBRIDGE_GATE_LOCK_DIR || path.join(os.homedir(), '.cache', 'fonbridge-gate.lock')
  return `${lockDir}.history.jsonl`
}

// Adımları sırayla koşar. `run(name)` → { code, ms? } (testte sahte); `now()` ms döner; `record(line)` bir kayıt yazar.
// Dönüş: { code, failedStep?, results: [{ step, name, ms, code }] }.
/**
 * @param {{
 *   steps: string[],
 *   command: string,
 *   run: (name: string) => { code: number },
 *   now?: () => number,
 *   record?: (line: Record<string, unknown>) => void,
 *   log?: (msg: string) => void,
 * }} o
 */
export function runTimedSteps({ steps, command, run, now = () => Date.now(), record = () => {}, log = () => {} }) {
  const results = []
  for (let i = 0; i < steps.length; i += 1) {
    const name = steps[i]
    const step = i + 1
    log(`→ [${step}/${steps.length}] ${name}`)
    const start = now()
    const res = run(name)
    const ms = now() - start
    const code = res.code
    const ok = code === 0
    const line = { at: new Date().toISOString(), kind: 'step', command, step, name, ms, code, ok }
    if (!ok) line.failedStep = step
    record(line)
    results.push({ step, name, ms, code })
    log(`${ok ? '✔' : '✖'} [${step}/${steps.length}] ${name}: ${ms} ms, çıkış ${code}`)
    if (!ok) return { code, failedStep: step, results }
  }
  return { code: 0, results }
}

// Adım süresi ve kodu tablosu (log'un sonunda).
export function formatSummary(results, failedStep) {
  const lines = results.map((r) => `  ${r.step}. ${String(r.ms).padStart(9)} ms  çıkış ${r.code}  ${r.name}`)
  if (failedStep !== undefined) lines.push(`✖ Kırılan adım: ${failedStep}`)
  return lines.join('\n')
}

function appendRecord(file, line) {
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true })
    fs.appendFileSync(file, `${JSON.stringify(line)}\n`)
  } catch {
    // Kayıt yazılamadıysa gate'i etkilemez (gate-lock.mjs recordRun ile aynı kural).
  }
}

function main() {
  const root = path.join(import.meta.dirname, '..')
  const pkg = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'))
  const steps = parseGateSteps(pkg.scripts?.['gate:steps'])
  if (steps.length === 0) {
    console.error('✖ package.json içinde gate:steps yok ya da boş; gate adımları bilinmiyor.')
    process.exit(2)
  }
  const file = historyFile()
  const command = 'pnpm run gate:core'
  const { code, failedStep, results } = runTimedSteps({
    steps,
    command,
    run: (name) => {
      const res = spawnSync(name, { shell: true, stdio: 'inherit', cwd: root })
      // Sinyalle ölen adım da kırmızıdır: kod yoksa 1.
      return { code: res.status ?? 1 }
    },
    record: (line) => appendRecord(file, line),
    log: (msg) => console.log(msg),
  })
  console.log(`\ngate adım süreleri:\n${formatSummary(results, failedStep)}`)
  process.exit(code)
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  main()
}
