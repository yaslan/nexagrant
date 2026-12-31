import { describe, expect, it } from 'vitest';
import {
  HEAVY_GREP,
  HEAVY_SPEC,
  auditPart,
  auditRun,
  buildPartPlan,
  hasOwnerTag,
  keepNonEmptyParts,
  ownerVerdict,
  sanitizeEnv,
  settleLoad,
  staleContainers,
} from '../scripts/gate-e2e-parts-lib.mjs';

// NG-688 FAZ 1 düzeltmeleri (inceleme B-2, S-1, S-3, S-4, B-1'in saf kısmı). Her denetim, kaldırıldığında bu
// testler kırmızı olur (mutasyon kanıtı raporda).

describe('B-2: sıralı koşu ve parça koşusu aynı denetimi kullanır', () => {
  it('rapor yoksa (okunamadı) kırmızı; 0 testle yeşil dönmez', () => {
    expect(auditRun({ listed: 5, report: undefined }).ok).toBe(false);
    expect(auditRun({ listed: 0, report: undefined }).ok).toBe(false);
  });

  it('listelenen 0 ise kırmızı, koşan 0 olsa bile', () => {
    expect(auditRun({ listed: 0, report: { stats: { expected: 0, unexpected: 0, skipped: 0, flaky: 0 } } }).ok).toBe(false);
  });

  it('koşan sayı listelenenden farklıysa kırmızı', () => {
    const report = { stats: { expected: 2, unexpected: 0, skipped: 0, flaky: 0 } };
    const res = auditRun({ listed: 3, report });
    expect(res.ok).toBe(false);
    expect(res.reason).toContain('3 listelendi, 2 koştu');
  });

  it('listelenen ve koşan eşitse yeşil (geçen + düşen + atlanan + bayraklı)', () => {
    const report = { stats: { expected: 1, unexpected: 1, skipped: 1, flaky: 0 } };
    expect(auditRun({ listed: 3, report }).ok).toBe(true);
  });

  it('parça denetimi: rapor yoksa kırmızı (eskiden listelenen 0 iken yeşildi)', () => {
    expect(auditPart({ listed: 0, stats: undefined }).ok).toBe(false);
  });

  it('rapor yokken neden "rapor okunamadı" olarak yazılır (koşan 0 varsayımıyla sayım farkı değil)', () => {
    expect(auditRun({ listed: 5, report: undefined }).reason).toContain('rapor okunamadı');
  });
});

describe('boş parça: listelenen testi olmayan parça düşürülür, toplam değişmez', () => {
  it('listelenen 0 olanlar düşer, diğerleri kalır', () => {
    const plan: { name: string; listed: number }[] = [
      { name: 'shard-1', listed: 3 },
      { name: 'shard-2', listed: 0 },
      { name: 'heavy', listed: 1 },
    ];
    const { kept, dropped } = keepNonEmptyParts(plan);
    expect(kept.map((p: { name: string }) => p.name)).toEqual(['shard-1', 'heavy']);
    expect(dropped.map((p: { name: string }) => p.name)).toEqual(['shard-2']);
  });
});

describe('NG-688 FAZ 1: --grep-invert ağır spec\'i gerçekten dışlar (sayım 8/4 hatası)', () => {
  it('shard argümanındaki desen ağır spec\'in başlık yoluna uyar, diğer spec\'lere uymaz', () => {
    const plan = buildPartPlan({ shards: 4, heavyPresent: true });
    const shard = plan.find((p) => p.name === 'shard-1');
    const idx = shard?.args.indexOf('--grep-invert') ?? -1;
    const pattern = new RegExp(shard?.args[idx + 1] ?? '');
    expect(pattern.test('guest-partner-direct-url.spec.ts')).toBe(true);
    expect(pattern.test('role-gate.spec.ts')).toBe(false);
  });

  it('eski hatalı değer (dosya yolu) hiçbir başlığa uymaz; yeni sabit HEAVY_GREP ağır spec\'i tutar', () => {
    expect(new RegExp(HEAVY_SPEC).test('guest-partner-direct-url.spec.ts')).toBe(false);
    expect(new RegExp(HEAVY_GREP).test('guest-partner-direct-url.spec.ts')).toBe(true);
  });
});

describe('S-1: çağıran kabuktan E2E_* değişkenleri parçaya geçmez', () => {
  const inherited = {
    PATH: '/usr/bin',
    CI: 'true',
    DATABASE_URL: 'postgresql://x',
    E2E_BASE_URL: 'http://localhost:3000',
    E2E_SHOTS_ROOT: '/shared/evidence',
    E2E_OUTPUT_DIR: '/shared/out',
    E2E_SERVER_DIAG_FILE: '/tmp/diag',
    E2E_RUNNER_PID: '1',
    E2E_PORT: '3400',
    E2E_MAILPIT_URL: 'http://localhost:8025',
    E2E_DATABASE_URL: 'postgresql://shared',
    E2E_PARTS: '4',
  };

  it('adres, çıktı, tanı ve sahiplik değişkenleri düşer', () => {
    const out = sanitizeEnv(inherited);
    for (const k of ['E2E_BASE_URL', 'E2E_SHOTS_ROOT', 'E2E_OUTPUT_DIR', 'E2E_SERVER_DIAG_FILE', 'E2E_RUNNER_PID',
      'E2E_PORT', 'E2E_MAILPIT_URL', 'E2E_DATABASE_URL', 'E2E_PARTS']) {
      expect(out).not.toHaveProperty(k);
    }
  });

  it('meşru davranış bayrakları ve E2E dışı değişkenler korunur', () => {
    const env = { ...inherited, E2E_WEB_SERVER: 'start', E2E_AUTH_SECRET: 's', E2E_LIVE_SEDIA: '1' };
    const out = sanitizeEnv(env);
    expect(out).toMatchObject({ E2E_WEB_SERVER: 'start', E2E_AUTH_SECRET: 's', E2E_LIVE_SEDIA: '1', PATH: '/usr/bin', CI: 'true', DATABASE_URL: 'postgresql://x' });
  });
});

describe('S-4: yük yüksekse karardan önce sınırlı bekleme, sonra yeniden ölçüm', () => {
  function fakeClock(samples: number[]) {
    const sleeps: number[] = [];
    const logs: string[] = [];
    let i = 0;
    return {
      sample: () => samples[Math.min(i++, samples.length - 1)] as number,
      sleep: async (ms: number) => {
        sleeps.push(ms);
      },
      log: (m: string) => {
        logs.push(m);
      },
      sleeps,
      logs,
    };
  }

  it('yük uygunsa hiç beklemez', async () => {
    const c = fakeClock([3]);
    const r = await settleLoad({ sample: c.sample, cpus: 24, sleep: c.sleep, log: c.log, waitMs: 120_000, stepMs: 10_000 });
    expect(c.sleeps).toEqual([]);
    expect(r.waitedMs).toBe(0);
    expect(r.load1).toBe(3);
  });

  it('yük düşerse bekler ve yeniden ölçer; eşik altına inince durur', async () => {
    const c = fakeClock([25, 20, 4]); // 24 çekirdek, eşik 19.2: 25 ve 20 yüksek, 4 uygun
    const r = await settleLoad({ sample: c.sample, cpus: 24, sleep: c.sleep, log: c.log, waitMs: 120_000, stepMs: 10_000 });
    expect(c.sleeps).toEqual([10_000, 10_000]);
    expect(r.waitedMs).toBe(20_000);
    expect(r.load1).toBe(4);
    expect(c.logs.length).toBe(2);
  });

  it('yük yüksek kalırsa en çok waitMs bekler, son yükü döner (sonra sıralıya düşülür)', async () => {
    const c = fakeClock([30]);
    const r = await settleLoad({ sample: c.sample, cpus: 4, sleep: c.sleep, log: c.log, waitMs: 25_000, stepMs: 10_000 });
    expect(c.sleeps).toEqual([10_000, 10_000, 5_000]);
    expect(r.waitedMs).toBe(25_000);
    expect(r.perCpu).toBeGreaterThan(0.8);
  });
});

describe('S-3 / B-1: sahip etiketi ve ölmüş sahibin kalıntısı', () => {
  it('etiket tam eşleşmeyle okunur (pid 12 ile 123 karışmaz)', () => {
    const env = 'PATH=/bin\0E2E_PARTS_OWNER=123\0CI=true';
    expect(hasOwnerTag(env, 123)).toBe(true);
    expect(hasOwnerTag(env, 12)).toBe(false);
    expect(hasOwnerTag(env, 1234)).toBe(false);
  });

  it('kayıt yoksa none; yaşayan gate sahibi live (durdur); ölü ya da pid yeniden kullanılmış sahip stale', () => {
    expect(ownerVerdict({ hasRecord: false, ownerAlive: false, ownerIsGate: false })).toBe('none');
    expect(ownerVerdict({ hasRecord: true, ownerAlive: true, ownerIsGate: true })).toBe('live');
    expect(ownerVerdict({ hasRecord: true, ownerAlive: false, ownerIsGate: false })).toBe('stale');
    expect(ownerVerdict({ hasRecord: true, ownerAlive: true, ownerIsGate: false })).toBe('stale');
  });

  it('yalnız ölmüş sahibin -<pid> konteynerleri seçilir; başkası dokunulmaz', () => {
    const names = ['fabrika-e2e-shard-1-pg-123', 'fabrika-e2e-heavy-mail-123', 'fabrika-e2e-shard-2-pg-1234', 'ng652-be-pg', 'fabrika-e2e-shard-3-pg-12'];
    expect(staleContainers(names, 123)).toEqual(['fabrika-e2e-shard-1-pg-123', 'fabrika-e2e-heavy-mail-123']);
  });
});
