import { afterAll, describe, expect, it } from 'vitest';
import { type ChildProcess, spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { tsconfigGlobs } from '../scripts/gate-e2e-parts-lib.mjs';

// NG-688 kurtarma turu 4, B-1: ana betikteki kapı kararlarının BAĞLANTISI kilitli (kararın kendisi lib'de, birim
// testinde: gate-e2e-parts-recover.test.ts). İki kapı alt süreçle koşulur: sahte `pnpm` ve `docker` PATH'te, gerçek
// konteyner, Playwright ya da veritabanı yok. Üç kapı kaynak denetimiyle kilitli: bu kapılar makinenin yükü, belleği
// ya da çekirdek sayısı tutturulmadan ulaşılmaz (parça yolu), dolayısıyla alt süreç testi deterministik olamaz.

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const SCRIPT_SRC = path.join(REPO, 'scripts/gate-e2e-parts.mjs');
const LIB_SRC = path.join(REPO, 'scripts/gate-e2e-parts-lib.mjs');
const MAIN = fs.readFileSync(SCRIPT_SRC, 'utf8');

describe('ana betik bağlantısı (kaynak denetimi): kararlar çağrılır ve sonuçları uygulanır', () => {
  it('son karar finishVerdict ile alınır; kod ve kırmızı listesi bu sonuçtan gelir (N-2)', () => {
    expect(MAIN).toMatch(/const \{ code, failed \} = finishVerdict\(verdict, cleaned\.tsconfigLeft\);/);
    expect(MAIN).toMatch(/process\.exitCode = code \|\| 1;/);
  });

  it('sahip kaydı yalnız recordDeletable onayıyla silinir (K-1, N-2)', () => {
    expect(MAIN).toMatch(/if \(recordDeletable\(\{ stopOk: res\.ok, tsconfigLeft \}\)\) fs\.rmSync\(OWNER_FILE/);
  });

  it('kurtarmada tsconfig glob kalıntısı recoveryTsconfigError ile hata olur (N-2)', () => {
    expect(MAIN).toMatch(/const tsErr = recoveryTsconfigError\(ownerPid, left\);\s*if \(tsErr\) throw new Error\(tsErr\);/);
  });

  it('sıralı yolun günlük satırları sequentialWarnings\'ten gelir ve yazılır (N-1)', () => {
    expect(MAIN).toMatch(/for \(const line of sequentialWarnings\(process\.env\)\) log\(line\);/);
  });

  it('engelleyen kayıt blockingEntry + blockedMessage ile durdurur (E-1)', () => {
    expect(MAIN).toMatch(/const blocker = blockingEntry\(entries, gateKind\);\s*if \(blocker\) throw new Error\(blockedMessage\(blocker\)\);/);
  });
});

// Alt süreç denetimi: Linux'ta (/proc, ps). Başka platformda `/proc` ya da cwd yok; orada bu testler koşulmaz.
describe.skipIf(process.platform !== 'linux')('ana betik alt süreçle koşulur: iki kapı gerçekten durdurur', () => {
  const roots: string[] = [];
  const children: ChildProcess[] = [];
  const TS_LINE = '    "**/*.ts",';
  const TS_OK = `{\n  "compilerOptions": {},\n  "include": [\n${TS_LINE}\n  ]\n}\n`;

  afterAll(() => {
    for (const c of children) c.kill('SIGKILL');
    for (const r of roots) fs.rmSync(r, { recursive: true, force: true });
  });

  /** Geçici bir ağaç: betik + lib kopyası, sahte docker (her zaman 0) ve sahte pnpm (her zaman 3). */
  function sandbox(tsconfigText: string): string {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ng688-wiring-'));
    roots.push(root);
    fs.mkdirSync(path.join(root, 'scripts'));
    fs.copyFileSync(SCRIPT_SRC, path.join(root, 'scripts/gate-e2e-parts.mjs'));
    fs.copyFileSync(LIB_SRC, path.join(root, 'scripts/gate-e2e-parts-lib.mjs'));
    fs.writeFileSync(path.join(root, 'tsconfig.json'), tsconfigText);
    const bin = path.join(root, 'bin');
    fs.mkdirSync(bin);
    fs.writeFileSync(path.join(bin, 'docker'), '#!/bin/sh\nexit 0\n', { mode: 0o755 });
    fs.writeFileSync(path.join(bin, 'pnpm'), '#!/bin/sh\necho "sahte pnpm" >&2\nexit 3\n', { mode: 0o755 });
    return root;
  }

  /** Betiği koşar. Ortamdan E2E_* çıkarılır (makinenin kendi koşusu sızmasın), PATH'e sahte araçlar eklenir. */
  function runMain(root: string) {
    const env = Object.fromEntries(
      Object.entries(process.env).filter(([k, v]) => v !== undefined && !k.startsWith('E2E_')),
    ) as NodeJS.ProcessEnv;
    env.PATH = `${path.join(root, 'bin')}${path.delimiter}${process.env.PATH ?? ''}`;
    return spawnSync(process.execPath, [path.join(root, 'scripts/gate-e2e-parts.mjs')], {
      cwd: root,
      env,
      encoding: 'utf8',
      timeout: 30_000,
    });
  }

  /** Komut satırı `gate-e2e-parts` içeren bir süreç başlatır (koşu gibi görünür). Exec olana kadar beklenir. */
  async function startFakeRun(cwd: string): Promise<number> {
    const sim = path.join(cwd, 'gate-e2e-parts-sim.mjs');
    fs.writeFileSync(sim, 'setTimeout(() => {}, 60000);\n');
    const child = spawn(process.execPath, [sim], { cwd, stdio: 'ignore' });
    children.push(child);
    const pid = child.pid as number;
    for (let i = 0; i < 100; i += 1) {
      const cmd = spawnSync('ps', ['-p', String(pid), '-o', 'command='], { encoding: 'utf8' }).stdout ?? '';
      if (cmd.includes('gate-e2e-parts')) return pid;
      await new Promise((r) => setTimeout(r, 50));
    }
    throw new Error(`sahte koşu pid ${pid} exec olmadı`);
  }

  function writeOwner(root: string, record: Record<string, unknown>): string {
    const dir = path.join(root, '.e2e-parts');
    fs.mkdirSync(dir, { recursive: true });
    const text = JSON.stringify(record, null, 2);
    fs.writeFileSync(path.join(dir, 'owner.json'), text);
    return text;
  }

  const alive = (pid: number) => {
    try {
      process.kill(pid, 0);
      return true;
    } catch {
      return false;
    }
  };

  it('kayıt sahibi bu ağacın koşusuysa koşu başlamaz, süreç ve kayıt yerinde kalır, kill önerilir (E-1, B-1)', async () => {
    const root = sandbox(TS_OK);
    const pid = await startFakeRun(fs.realpathSync(root));
    const text = writeOwner(root, { pid, startedAt: new Date().toISOString(), specs: [], requested: 4, tsconfigInserted: [] });
    const res = runMain(root);
    const out = `${res.stdout}${res.stderr}`;
    expect(res.status).toBe(1);
    expect(out).toContain('bu ağaçta başka bir parçalı e2e koşusu');
    expect(out).toContain(`kill ${pid}`);
    expect(alive(pid)).toBe(true);
    expect(fs.readFileSync(path.join(root, '.e2e-parts/owner.json'), 'utf8')).toBe(text);
  });

  it('kayıt sahibi başka dizinde çalışan bir gate ise durur, öldürmeyi önermez (E-1)', async () => {
    const root = sandbox(TS_OK);
    const pid = await startFakeRun(fs.realpathSync(os.tmpdir()));
    writeOwner(root, { pid, startedAt: new Date().toISOString(), specs: [], requested: 4, tsconfigInserted: [] });
    const res = runMain(root);
    const out = `${res.stdout}${res.stderr}`;
    expect(res.status).toBe(1);
    expect(out).toContain('bu ağacın koşusu değil');
    expect(out).not.toContain(`kill ${pid}`);
    expect(alive(pid)).toBe(true);
  });

  it('kurtarma: ölmüş koşunun tsconfig glob\'u biçimi değişmişse kurtarma kırmızı durur (N-2, N-3b)', () => {
    const glob = tsconfigGlobs('.e2e-parts/shard-1/next')[0] as string;
    // Glob satırı sekmeyle yeniden biçimlenmiş: tam satır eşleşmez, glob hâlâ durur.
    const root = sandbox(`{\n  "compilerOptions": {},\n  "include": [\n\t"${glob}",\n${TS_LINE}\n  ]\n}\n`);
    const dead = spawnSync(process.execPath, ['-e', '0']).pid as number; // çıkmış süreç: pid artık yaşamıyor
    writeOwner(root, { pid: dead, startedAt: new Date().toISOString(), specs: [], requested: 4, tsconfigInserted: [`    "${glob}",`] });
    const res = runMain(root);
    const out = `${res.stdout}${res.stderr}`;
    expect(res.status).toBe(1);
    expect(out).toContain("tsconfig glob'ları hâlâ duruyor");
    expect(out).toContain('tam biçimiyle bulunamadı');
    // Kayıt sahiplenilmiş kalır (K-1): sonraki koşu bu kalıntıyı görür.
    const files = fs.readdirSync(path.join(root, '.e2e-parts'));
    expect(files.some((f) => f.startsWith('owner.json.stale-'))).toBe(true);
  });
});
