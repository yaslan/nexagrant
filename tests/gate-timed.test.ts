import { appendFileSync, mkdtempSync, readFileSync, rmSync } from 'fs';
import os from 'os';
import path from 'path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { formatSummary, historyFile, parseGateSteps, runTimedSteps } from '../scripts/gate-timed.mjs';

// NG-477 (B): adım adım süre kaydı. Fail→pass: kırık adım durdurur ve adı kayda girer; sağlam zincir hepsini koşar.

describe('parseGateSteps', () => {
  it('" && " ile böler, boşlukları ve boş parçaları atar', () => {
    expect(parseGateSteps('pnpm a && pnpm b  &&  pnpm c')).toEqual(['pnpm a', 'pnpm b', 'pnpm c']);
  });

  it('string değilse ya da boşsa boş liste', () => {
    expect(parseGateSteps(undefined)).toEqual([]);
    expect(parseGateSteps('')).toEqual([]);
  });

  it('gerçek gate:steps zinciri doğru sırada ve tam adımlarla çözülür', () => {
    // Sürüklenme koruması: gate:steps, kapının sözleşmesidir (docs/GATE.md). Adım eklenince/çıkarılınca bu test bilerek kırılır.
    const pkg = JSON.parse(readFileSync(path.join(import.meta.dirname, '..', 'package.json'), 'utf8')) as { scripts: Record<string, string> };
    const steps = parseGateSteps(pkg.scripts['gate:steps']);
    expect(steps[0]).toBe('pnpm db:generate');
    expect(steps.at(-1)).toBe('pnpm alerts:check');
    // NG-688: e2e adımı parçalı koşucudur; sıralı koşu onun içinde tek `playwright test`tir.
    expect(steps).toContain('pnpm test:e2e:parts');
    expect(steps).toHaveLength(11);
    expect(pkg.scripts['gate:core']).toBe('node scripts/gate-timed.mjs');
  });
});

describe('runTimedSteps', () => {
  let dir: string;
  let file: string;
  beforeEach(() => {
    dir = mkdtempSync(path.join(os.tmpdir(), 'gate-timed-'));
    file = path.join(dir, 'history.jsonl');
  });
  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  // Her çağrıda 100 ms ilerleyen sahte saat.
  const clock = () => {
    let t = 0;
    return () => (t += 100);
  };
  const lines = () => readFileSync(file, 'utf8').trim().split('\n').map((l) => JSON.parse(l));

  it('kırık adımda durur, kırılan adımı ve süreyi kaydeder (fail)', () => {
    const steps = ['pnpm a', 'pnpm b', 'pnpm c'];
    const codes: Record<string, number> = { 'pnpm a': 0, 'pnpm b': 7, 'pnpm c': 0 };
    const ran: string[] = [];
    const res = runTimedSteps({
      steps,
      command: 'pnpm run gate:core',
      run: (name) => {
        ran.push(name);
        return { code: codes[name] ?? 0 };
      },
      now: clock(),
      record: (l) => appendFileSync(file, `${JSON.stringify(l)}\n`),
    });
    expect(res.code).toBe(7);
    expect(res.failedStep).toBe(2);
    expect(ran).toEqual(['pnpm a', 'pnpm b']); // c hiç koşmadı
    const recs = lines();
    expect(recs).toHaveLength(2);
    expect(recs[1]).toMatchObject({ kind: 'step', step: 2, name: 'pnpm b', code: 7, ok: false, failedStep: 2, ms: 100, command: 'pnpm run gate:core' });
    expect(recs[0]).toMatchObject({ kind: 'step', step: 1, ok: true, code: 0 });
    expect(recs[0].failedStep).toBeUndefined();
  });

  it('sağlam zincirde hepsini koşar ve 0 döner (pass)', () => {
    const res = runTimedSteps({
      steps: ['pnpm a', 'pnpm b'],
      command: 'pnpm run gate:core',
      run: () => ({ code: 0 }),
      now: clock(),
      record: (l) => appendFileSync(file, `${JSON.stringify(l)}\n`),
    });
    expect(res).toMatchObject({ code: 0 });
    expect(res.failedStep).toBeUndefined();
    expect(res.results.map((r) => r.name)).toEqual(['pnpm a', 'pnpm b']);
    expect(lines().every((l) => l.ok === true && l.kind === 'step')).toBe(true);
  });

  it('özet tabloda kırılan adımı gösterir', () => {
    const s = formatSummary([{ step: 1, name: 'pnpm a', ms: 5, code: 0 }, { step: 2, name: 'pnpm b', ms: 9, code: 1 }], 2);
    expect(s).toContain('pnpm b');
    expect(s).toContain('Kırılan adım: 2');
  });
});

describe('historyFile', () => {
  it('gate-lock ile aynı geçmiş dosyasını seçer (FONBRIDGE_GATE_LOCK_DIR\'den türer)', () => {
    expect(historyFile({ FONBRIDGE_GATE_LOCK_DIR: '/x/lock' })).toBe('/x/lock.history.jsonl');
  });
});
