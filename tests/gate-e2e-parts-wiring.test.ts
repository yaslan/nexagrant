import { afterAll, describe, expect, it } from 'vitest';
import { type ChildProcess, spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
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

  // NG-688 tur 5, P1: kapanış yolu (SIGINT/SIGTERM, `shutdown`) kayıt korumasını kendi satırında uygular. Kaynak
  // denetimi bu satırı görmez; burada gerçek SIGINT, parçalı yolda, tsconfig'e glob yazıldıktan sonra gönderilir.
  describe('kapanış (SIGINT): sahip kaydı yalnız tsconfig temizse silinir (K-1, N-2)', () => {
    const GLOB = tsconfigGlobs('.e2e-parts/shard-1/next')[0] as string;

    /**
     * Parçalı yolun tsconfig yazımına kadar giden sahte kurulum. Kapasite kararı makinenin yükünden ve belleğinden
     * etkilenir: preload ile 16 çekirdek, sıfır yük ve bol bellek verilir (karar her makinede `4 shard`). Sahte pnpm tam
     * listeyi 4, her parçayı 1 test sayar (sayım tutar). Sahte docker konteyner "açar" ama postgres hiç hazır olmaz:
     * koşu tsconfig'e glob'u yazdıktan sonra 90 sn bekler; test bu pencerede SIGINT yollar.
     */
    function partsSandbox(): string {
      const root = sandbox(TS_OK);
      fs.writeFileSync(
        path.join(root, 'preload-env.mjs'),
        [
          "import fs from 'node:fs';",
          "import os from 'node:os';",
          'os.loadavg = () => [0, 0, 0];',
          'os.cpus = () => Array.from({ length: 16 }, () => ({ model: "sahte", speed: 0, times: { user: 0, nice: 0, sys: 0, idle: 0, irq: 0 } }));',
          'const readReal = fs.readFileSync;',
          "fs.readFileSync = (file, ...rest) => (file === '/proc/meminfo' ? 'MemAvailable:  62914560 kB\\n' : readReal(file, ...rest));",
          '',
        ].join('\n'),
      );
      fs.writeFileSync(
        path.join(root, 'bin/docker'),
        ['#!/bin/sh', 'case "$1" in', '  port) echo "127.0.0.1:55432" ;;', '  exec) exit 1 ;;', 'esac', 'exit 0', ''].join('\n'),
        { mode: 0o755 },
      );
      fs.writeFileSync(
        path.join(root, 'bin/pnpm'),
        [
          '#!/bin/sh',
          'case "$PLAYWRIGHT_JSON_OUTPUT_NAME" in',
          '  */list/list.json) n=4 ;;',
          '  *) n=1 ;;',
          'esac',
          'tests=""; i=0',
          'while [ "$i" -lt "$n" ]; do tests="$tests{},"; i=$((i + 1)); done',
          'tests="${tests%,}"',
          'printf \'{"suites":[{"specs":[{"tests":[%s]}]}]}\' "$tests" > "$PLAYWRIGHT_JSON_OUTPUT_NAME"',
          'exit 0',
          '',
        ].join('\n'),
        { mode: 0o755 },
      );
      return root;
    }

    /**
     * Parçalı koşuyu başlatır. tsconfig'e ilk glob yazılınca `beforeSignal` çalışır, sonra SIGINT gider. Dönüş: çıkış
     * kodu (süre dolarsa 'timeout') ve süreç çıktısı.
     */
    async function interruptPartsRun(root: string, beforeSignal: () => void) {
      const env = Object.fromEntries(
        Object.entries(process.env).filter(([k, v]) => v !== undefined && !k.startsWith('E2E_')),
      ) as NodeJS.ProcessEnv;
      env.PATH = `${path.join(root, 'bin')}${path.delimiter}${process.env.PATH ?? ''}`;
      const child = spawn(
        process.execPath,
        ['--import', pathToFileURL(path.join(root, 'preload-env.mjs')).href, path.join(root, 'scripts/gate-e2e-parts.mjs')],
        { cwd: root, env, stdio: ['ignore', 'pipe', 'pipe'] },
      );
      children.push(child);
      let out = '';
      child.stdout?.on('data', (d: Buffer) => {
        out += d.toString();
      });
      child.stderr?.on('data', (d: Buffer) => {
        out += d.toString();
      });
      const exited = new Promise<number | null>((resolve) => child.on('exit', (code) => resolve(code)));
      const tsconfig = path.join(root, 'tsconfig.json');
      const started = Date.now();
      while (!fs.readFileSync(tsconfig, 'utf8').includes(`"${GLOB}"`)) {
        if (child.exitCode !== null || Date.now() - started > 60_000) {
          child.kill('SIGKILL');
          throw new Error(`parçalı koşu tsconfig'e yazmadan çıktı ya da süre doldu:\n${out}`);
        }
        await new Promise((r) => setTimeout(r, 50));
      }
      beforeSignal();
      child.kill('SIGINT');
      const code = await Promise.race([
        exited,
        new Promise<'timeout'>((r) => setTimeout(() => r('timeout'), 30_000)),
      ]);
      return { code, out };
    }

    it('glob satırı biçimi değişip kalmışsa kayıt YERİNDE kalır; süreç 130 ile çıkar (P1)', async () => {
      const root = partsSandbox();
      const tsconfig = path.join(root, 'tsconfig.json');
      const res = await interruptPartsRun(root, () => {
        // Biçimleyici satırı sekmeyle yeniden girintiledi: tam satır eşleşmez, geri alma bu glob'u silemez.
        fs.writeFileSync(tsconfig, fs.readFileSync(tsconfig, 'utf8').replace(`    "${GLOB}",`, `\t"${GLOB}",`));
      });
      expect(res.out).toContain('karar: 4 shard');
      expect(res.code).toBe(130);
      expect(res.out).toContain('sahip kaydı bırakıldı');
      expect(fs.existsSync(path.join(root, '.e2e-parts/owner.json'))).toBe(true);
      expect(fs.readFileSync(tsconfig, 'utf8')).toContain(`\t"${GLOB}",`);
    }, 90_000);

    it('tsconfig temiz geri alınınca (kalıntı yok) kayıt silinir ve tsconfig baytı baytına döner', async () => {
      const root = partsSandbox();
      const res = await interruptPartsRun(root, () => undefined);
      expect(res.out).toContain('karar: 4 shard');
      expect(res.code).toBe(130);
      expect(res.out).toContain('temizlik tamam');
      expect(fs.existsSync(path.join(root, '.e2e-parts/owner.json'))).toBe(false);
      expect(fs.readFileSync(path.join(root, 'tsconfig.json'), 'utf8')).toBe(TS_OK);
    }, 90_000);
  });
});
