// NG-688: yerel e2e'nin yalıtılmış parçalarda aynı anda koşması için SAF karar fonksiyonları.
// Süreç, konteyner ve dosya işi scripts/gate-e2e-parts.mjs'te; burada yalnız girdi→karar var, böylece birim testi
// gerçek Docker, Postgres ya da Playwright istemez.
//
// Düzen (CI `e2e` işiyle aynı): N shard (`--shard=i/N`, ağır spec `--grep-invert` ile dışarıda) + ağır spec için
// ayrı bir parça. Her parça kendi sunucusunu, veritabanını, posta kutusunu ve depolamasını alır.
// Hiçbir test atlanmaz: sayım denetimi listelenen toplamın tam listeye eşit olmasını ve her parçanın koşan
// sayısının listelenene eşit olmasını ister.

/** CI ile aynı: bu spec bir kez, kendi taze sunucusunda koşar. */
export const HEAVY_SPEC = 'tests/e2e/guest-partner-direct-url.spec.ts';

/** CI matrisi: 4 shard. NG-289 ölçümü: bir shard'ın en yüksek next-server RSS'i ≤ 6140 MiB. */
export const DEFAULT_SHARDS = 4;

/** Bir eşzamanlı parçanın bellek payı: NG-289 zirvesi (6250 MiB) + konteynerler için pay. */
export const PER_PART_MIB = 7000;

/** Makine için ayrılan boş bellek payı; bu kadar boş değilse hiç parça açılmaz. */
export const RESERVE_MIB = 6144;

/** Çekirdek başına 1 dk yük bu eşiği aşarsa sıralı koşuya düşülür (diğer gate'ler zaten koşuyorsa). */
export const MAX_LOAD_PER_CPU = 0.8;

/** Bir parça en az bu kadar olmalı; altında paralelliğin anlamı yoktur, sıralı koşu. */
export const MIN_PARALLEL_PARTS = 2;

/**
 * Kaç eşzamanlı shard açılabileceğine karar verir. `extra` ağır spec parçasıdır (aynı anda koşar).
 * @returns {{ shards: number, reason: string, sequential: boolean }}
 *   shards = 1 ise tek sıralı koşu (bugünkü davranış: tüm suite tek sunucuda).
 */
export function capShards({
  requested,
  memAvailMiB,
  cpus,
  load1,
  dockerOk,
  extra = 0,
  perPartMiB = PER_PART_MIB,
  reserveMiB = RESERVE_MIB,
  maxLoadPerCpu = MAX_LOAD_PER_CPU,
}) {
  const sequential = (reason) => ({ shards: 1, reason, sequential: true });
  if (!(requested >= MIN_PARALLEL_PARTS)) return sequential(`parça sayısı ${requested}: sıralı koşu`);
  if (!dockerOk) return sequential('docker yok: parçalar kendi konteynerini açamaz; sıralı koşu');
  const perCpu = cpus > 0 ? load1 / cpus : Number.POSITIVE_INFINITY;
  if (!(perCpu <= maxLoadPerCpu)) {
    return sequential(`yük ${load1.toFixed(2)} / ${cpus} çekirdek (${perCpu.toFixed(2)} > ${maxLoadPerCpu}): sıralı koşu`);
  }
  const concurrentByMem = Math.floor((memAvailMiB - reserveMiB) / perPartMiB);
  const shards = Math.min(requested, concurrentByMem - extra);
  if (shards < MIN_PARALLEL_PARTS) {
    return sequential(
      `boş bellek ${memAvailMiB} MiB: ${MIN_PARALLEL_PARTS} parça için ${reserveMiB + (MIN_PARALLEL_PARTS + extra) * perPartMiB} MiB gerekir; sıralı koşu`,
    );
  }
  const reason = shards < requested ? `bellek sınırı: ${requested} yerine ${shards} shard` : `${shards} shard`;
  return { shards, reason, sequential: false };
}

/**
 * Parça planı. shards = 1 ise tek parça ve tüm suite (ağır spec dahil) — sıralı koşu.
 * @returns {Array<{ name: string, args: string[], heavy: boolean }>}
 */
export function buildPartPlan({ shards, heavyPresent }) {
  if (shards <= 1) return [{ name: 'seq', args: [], heavy: false }];
  const plan = [];
  for (let i = 1; i <= shards; i += 1) {
    const args = ['--shard', `${i}/${shards}`];
    if (heavyPresent) args.push('--grep-invert', HEAVY_SPEC);
    plan.push({ name: `shard-${i}`, args, heavy: false });
  }
  if (heavyPresent) plan.push({ name: 'heavy', args: [HEAVY_SPEC], heavy: true });
  return plan;
}

/** Playwright JSON raporundan listelenen test sayısı (her spec'in tests dizisi; iç içe describe'lar dahil). */
export function countListed(report) {
  let n = 0;
  const walk = (suites) => {
    for (const s of suites ?? []) {
      for (const spec of s.specs ?? []) n += (spec.tests ?? []).length;
      walk(s.suites);
    }
  };
  walk(report?.suites);
  return n;
}

/** Koşan test sayısı: geçen + düşen + atlanan + bayraklı. Retry kapalı; flaky de koşmuş sayılır. */
export function ranCount(stats) {
  return ['expected', 'unexpected', 'skipped', 'flaky'].reduce((a, k) => a + (stats?.[k] ?? 0), 0);
}

/** Toplam denetimi: parçaların listelenen toplamı tam listeye eşit olmalı; aksi halde bir test kaybolmuş. */
export function auditListing({ fullListed, partListed }) {
  const sum = partListed.reduce((a, b) => a + b, 0);
  if (fullListed === 0) return { ok: false, reason: 'tam listede hiç test yok' };
  if (sum !== fullListed) return { ok: false, reason: `sayım: tam liste ${fullListed}, parçaların toplamı ${sum}` };
  return { ok: true, reason: '' };
}

/** Bir parçanın koşu denetimi: listelenen her test koştu mu (geçen/atlanan/düşen). Koşmayan test = kırmızı. */
export function auditPart({ listed, stats }) {
  const ran = ranCount(stats);
  if (ran !== listed) return { ok: false, reason: `sayım: ${listed} listelendi, ${ran} koştu` };
  return { ok: true, reason: '' };
}

/** Bir parçanın sonucu: sinyalle ölmek (ölen parça), çıkış kodu (düşen test) ya da sayım kırmızıysa kırmızı. */
export function classifyPart({ code, signal, audit }) {
  if (signal) return { ok: false, code: null, reason: `sinyalle öldü (${signal})` };
  if (code !== 0) return { ok: false, code, reason: `çıkış ${code}` };
  if (audit && !audit.ok) return { ok: false, code: 1, reason: audit.reason };
  return { ok: true, code: 0, reason: '' };
}

/**
 * Tüm parçalar + tam sayım denetimi → orkestratörün çıkış kodu. Herhangi bir kırmızı parça varsa kırmızı;
 * çıkış kodu ilk kırmızı parçanın kodudur (yoksa 1).
 */
export function aggregate(results, totalAudit) {
  const failed = results.filter((r) => !r.ok).map((r) => `${r.name}: ${r.reason}`);
  if (totalAudit && !totalAudit.ok) failed.push(`toplam: ${totalAudit.reason}`);
  if (failed.length === 0) return { code: 0, failed };
  const first = results.find((r) => !r.ok && typeof r.code === 'number' && r.code !== 0);
  return { code: first ? first.code : 1, failed };
}

/** CI'nin TEST_TIMING_SLACK formülü (scripts/gate-isolated.sh ile aynı): yük / çekirdek, 2x, yukarı yuvarlanır. */
export function timingSlack(load1, cpus) {
  if (!(cpus > 0)) return 1;
  const r = 2 * (load1 / cpus);
  return r <= 1 ? 1 : Math.ceil(r);
}
