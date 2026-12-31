import { describe, expect, it } from 'vitest';
import {
  HEAVY_GREP,
  HEAVY_SPEC,
  aggregate,
  auditListing,
  auditPart,
  buildPartPlan,
  capShards,
  classifyPart,
  countListed,
  ranCount,
  timingSlack,
} from '../scripts/gate-e2e-parts-lib.mjs';

// NG-688: yerel e2e parçalı koşunun saf kararları. Gerçek Docker/Playwright koşusu scripts/gate-e2e-parts.mjs'te;
// burada her karar (yük sınırı, sayım denetimi, düşen/ölen parça, çıkış kodu) girdi→çıktı olarak sabitlenir.

const roomy = { memAvailMiB: 62_000, cpus: 24, load1: 3, dockerOk: true };

describe('capShards: yük sınırı ve sıralı koşuya düşme', () => {
  it('boş bellek yeterliyse istenen shard sayısı, ağır spec payı düşülerek', () => {
    // Sabit sınır 4 sunucu: 3 shard + ağır spec tam sığar.
    const r = capShards({ ...roomy, requested: 3, extra: 1 });
    expect(r).toEqual({ shards: 3, reason: '3 shard', sequential: false });
  });

  it('bellek sınırı shard sayısını düşürür (ağır spec payı dahil)', () => {
    // 30 GiB boş: (30720-6144)/7000 = 3 eşzamanlı sunucu (sabit sınır 4'ün altında); ağır spec 1'ini alır → 2 shard.
    const r = capShards({ ...roomy, memAvailMiB: 30_720, requested: 4, extra: 1 });
    expect(r.shards).toBe(2);
    expect(r.sequential).toBe(false);
    expect(r.reason).toContain('bellek sınırı');
  });

  it('bellek iki parçaya bile yetmezse sıralı koşu', () => {
    const r = capShards({ ...roomy, memAvailMiB: 10_000, requested: 4, extra: 1 });
    expect(r.sequential).toBe(true);
    expect(r.shards).toBe(1);
    expect(r.reason).toContain('sıralı koşu');
  });

  it('yük çekirdek başına eşiği aşarsa sıralı koşu (diğer gate\'ler koşuyorken)', () => {
    const r = capShards({ ...roomy, load1: 20, requested: 4 });
    expect(r.sequential).toBe(true);
    expect(r.reason).toContain('yük');
  });

  it('yük eşiğin altındaysa paralel', () => {
    expect(capShards({ ...roomy, load1: 18, requested: 4 }).sequential).toBe(false);
  });

  it('docker yoksa sıralı koşu (parçalar kendi konteynerini açamaz)', () => {
    const r = capShards({ ...roomy, dockerOk: false, requested: 4 });
    expect(r.sequential).toBe(true);
    expect(r.reason).toContain('docker');
  });

  it('istenen sayı 2\'nin altındaysa sıralı koşu', () => {
    expect(capShards({ ...roomy, requested: 1 }).sequential).toBe(true);
  });
});

describe('buildPartPlan: CI düzeni', () => {
  it('ağır spec varken shardlar onu dışarıda bırakır; ayrı bir heavy parça açar', () => {
    const plan = buildPartPlan({ shards: 4, heavyPresent: true });
    expect(plan.map((p) => p.name)).toEqual(['shard-1', 'shard-2', 'shard-3', 'shard-4', 'heavy']);
    expect(plan[0]?.args).toEqual(['--shard', '1/4', '--grep-invert', HEAVY_GREP]);
    expect(plan[4]?.args).toEqual([HEAVY_SPEC]);
    expect(plan[4]?.heavy).toBe(true);
  });

  it('ağır spec yoksa shardlar tam suiteyi böler, heavy parçası yok', () => {
    const plan = buildPartPlan({ shards: 2, heavyPresent: false });
    expect(plan.map((p) => p.args)).toEqual([['--shard', '1/2'], ['--shard', '2/2']]);
  });

  it('tek shard = sıralı koşu: tüm suite, argümansız, tek parça', () => {
    expect(buildPartPlan({ shards: 1, heavyPresent: true })).toEqual([{ name: 'seq', args: [], heavy: false }]);
  });
});

describe('sayım denetimi', () => {
  const report = {
    suites: [
      { specs: [{ tests: [{}, {}] }], suites: [{ specs: [{ tests: [{}] }], suites: [] }] },
      { specs: [{ tests: [{}, {}, {}] }] },
    ],
  };

  it('countListed iç içe describe\'ları ve her spec\'in testlerini sayar', () => {
    expect(countListed(report)).toBe(6);
    expect(countListed(undefined)).toBe(0);
  });

  it('ranCount geçen, düşen, atlanan ve bayraklı testleri toplar', () => {
    expect(ranCount({ expected: 2, unexpected: 1, skipped: 1, flaky: 0 })).toBe(4);
    expect(ranCount(undefined)).toBe(0);
  });

  it('auditListing: parçaların toplamı tam listeye eşit değilse kırmızı (bir test kaybolmuş)', () => {
    expect(auditListing({ fullListed: 12, partListed: [3, 4, 5] }).ok).toBe(true);
    const missing = auditListing({ fullListed: 13, partListed: [3, 4, 5] });
    expect(missing.ok).toBe(false);
    expect(missing.reason).toContain('12');
    expect(auditListing({ fullListed: 0, partListed: [0] }).ok).toBe(false);
  });

  it('auditPart: listelenen her test koşmadıysa kırmızı (ölen parça koşmadan kalmış)', () => {
    expect(auditPart({ listed: 4, stats: { expected: 2, unexpected: 1, skipped: 1, flaky: 0 } }).ok).toBe(true);
    const short = auditPart({ listed: 5, stats: { expected: 2, unexpected: 1, skipped: 1, flaky: 0 } });
    expect(short.ok).toBe(false);
    expect(short.reason).toContain('5 listelendi, 4 koştu');
    // Rapor hiç yazılmadıysa (parça daha başlamadan öldü) listelenen testler koşmamış sayılır.
    expect(auditPart({ listed: 3, stats: undefined }).ok).toBe(false);
  });
});

describe('classifyPart: düşen ve ölen parça kırmızıdır', () => {
  const okAudit = { ok: true, reason: '' };

  it('temiz çıkış ve tam sayım yeşil', () => {
    expect(classifyPart({ code: 0, signal: null, audit: okAudit })).toEqual({ ok: true, code: 0, reason: '' });
  });

  it('düşen test (çıkış 1) kırmızı ve kodu taşır', () => {
    const r = classifyPart({ code: 1, signal: null, audit: okAudit });
    expect(r.ok).toBe(false);
    expect(r.code).toBe(1);
  });

  it('sinyalle ölen parça (örn. SIGKILL) kırmızı; kodu yok', () => {
    const r = classifyPart({ code: null, signal: 'SIGKILL', audit: okAudit });
    expect(r.ok).toBe(false);
    expect(r.code).toBeNull();
    expect(r.reason).toContain('SIGKILL');
  });

  it('çıkış 0 olsa bile sayım kırmızıysa parça kırmızı', () => {
    const r = classifyPart({ code: 0, signal: null, audit: { ok: false, reason: 'sayım: 5 listelendi, 4 koştu' } });
    expect(r.ok).toBe(false);
    expect(r.code).toBe(1);
  });
});

describe('aggregate: gate çıkış kodu', () => {
  const green = { name: 'shard-1', ok: true, code: 0, reason: '' };

  it('hepsi yeşilse 0', () => {
    expect(aggregate([green, { ...green, name: 'shard-2' }], { ok: true, reason: '' })).toEqual({ code: 0, failed: [] });
  });

  it('kırmızı parçanın gerçek çıkış kodu yayılır (sıfır değil)', () => {
    const r = aggregate([green, { name: 'shard-2', ok: false, code: 2, reason: 'çıkış 2' }], { ok: true, reason: '' });
    expect(r.code).toBe(2);
    expect(r.failed).toEqual(['shard-2: çıkış 2']);
  });

  it('sinyalle ölen parça kodu yoksa 1; her kırmızı parça listelenir', () => {
    const r = aggregate(
      [{ name: 'shard-1', ok: false, code: null, reason: 'sinyalle öldü (SIGKILL)' }, { name: 'heavy', ok: false, code: 1, reason: 'çıkış 1' }],
      { ok: true, reason: '' },
    );
    expect(r.code).toBe(1);
    expect(r.failed).toHaveLength(2);
  });

  it('parçalar yeşil ama toplam sayım kırmızıysa kırmızı', () => {
    const r = aggregate([green], { ok: false, reason: 'sayım: tam liste 12, parçaların toplamı 11' });
    expect(r.code).toBe(1);
    expect(r.failed[0]).toContain('toplam');
  });
});

describe('timingSlack: CI formülü', () => {
  it('boş makinede 1; yük çekirdeğin yarısında da 1', () => {
    expect(timingSlack(0.5, 24)).toBe(1);
    expect(timingSlack(12, 24)).toBe(1);
  });

  it('yük arttıkça 2x yukarı yuvarlanır', () => {
    expect(timingSlack(24, 24)).toBe(2);
    expect(timingSlack(13, 24)).toBe(2);
    expect(timingSlack(40, 24)).toBe(4);
  });
});
