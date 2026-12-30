// NG-688: yerel e2e'nin yalıtılmış parçalarda aynı anda koşması için SAF karar fonksiyonları.
// Süreç, konteyner ve dosya işi scripts/gate-e2e-parts.mjs'te; burada yalnız girdi→karar var, böylece birim testi
// gerçek Docker, Postgres ya da Playwright istemez.
//
// Düzen (CI `e2e` işiyle aynı): N shard (`--shard=i/N`, ağır spec `--grep-invert` ile dışarıda) + ağır spec için
// ayrı bir parça. Her parça kendi sunucusunu, veritabanını, posta kutusunu ve depolamasını alır.
// Hiçbir test atlanmaz: sayım denetimi listelenen toplamın tam listeye eşit olmasını ve her parçanın koşan
// sayısının listelenene eşit olmasını ister. Sıralı koşu da aynı denetimi kullanır (auditRun).

/** CI ile aynı: bu spec bir kez, kendi taze sunucusunda koşar. */
export const HEAVY_SPEC = 'tests/e2e/guest-partner-direct-url.spec.ts';

/**
 * `--grep-invert` deseni: Playwright bunu test başlık yoluna karşı eşler, dosya yoluna değil. Yol (`tests/e2e/…`)
 * verilirse hiçbir test dışlanmaz ve ağır spec hem shard'da hem heavy parçasında sayılır (NG-688 FAZ 1 koşusunda
 * görüldü: toplam 8 / tam 4, sayım denetimi kırmızı). CI ile aynı regex.
 */
export const HEAVY_GREP = 'guest-partner-direct-url\\.spec\\.ts';

/** CI matrisi: 4 shard. NG-289 ölçümü: bir shard'ın en yüksek next-server RSS'i ≤ 6140 MiB. */
export const DEFAULT_SHARDS = 4;

/** Bir eşzamanlı parçanın bellek payı: NG-289 zirvesi (6250 MiB) + konteynerler için pay. */
export const PER_PART_MIB = 7000;

/** Makine için ayrılan boş bellek payı; bu kadar boş değilse hiç parça açılmaz. */
export const RESERVE_MIB = 6144;

/** Çekirdek başına 1 dk yük bu eşiği aşarsa sıralı koşuya düşülür (diğer gate'ler zaten koşuyorsa). */
export const MAX_LOAD_PER_CPU = 0.8;

/**
 * Yük yüksekse karardan önce bu kadar beklenir (1 dk yük ortalaması yavaş söner). Sınır: en çok 120 sn;
 * her 10 sn'de yeniden ölçülür. Hâlâ yüksekse sıralı koşuya düşülür.
 */
export const LOAD_WAIT_MS = 120_000;
export const LOAD_STEP_MS = 10_000;

/** Bir parça en az bu kadar olmalı; altında paralelliğin anlamı yoktur, sıralı koşu. */
export const MIN_PARALLEL_PARTS = 2;

/**
 * Orkestratörün bir parçaya geçirdiği E2E_* değişkenleri. Liste dışındaki her E2E_* değişkeni (E2E_BASE_URL,
 * E2E_SHOTS_ROOT, E2E_SERVER_DIAG_FILE, E2E_MAILPIT_URL, E2E_OUTPUT_DIR, E2E_RUNNER_PID, E2E_PORT…) çağıran
 * kabuktan düşürülür: adres ya da çıktı yolu taşıyan değişken parçaları ortak bir yere yönlendirir ya da
 * iki parçayı birbirine bağlar. Orkestratör bunları parçaya kendisi atar (partEnv).
 *   E2E_WEB_SERVER      dev|start: sunucu modu (CI `e2e_server` girdisi); adres değil, davranış.
 *   E2E_AUTH_SECRET     test kimlik sırrı; sunucu ve test aynı değeri görsün diye aynen geçer (adres değil).
 *   E2E_LIVE_EMBED/SEDIA  açık-onaylı canlı testlerin anahtarı (yoksa atlanırlar, sıralı koşuyla aynı).
 *   E2E_KEEP_CHAIN_ROWS / E2E_KEEP_TRANSFER_ROWS  testin kendi veri tutma bayrakları (DB zaten parçaya özel).
 *   E2E_DIAG_JUMP_MS    sunucu denetim testinin zaman sıçraması (dosya yolu taşımaz).
 */
export const PASSTHROUGH_E2E = [
  'E2E_WEB_SERVER',
  'E2E_AUTH_SECRET',
  'E2E_LIVE_EMBED',
  'E2E_LIVE_SEDIA',
  'E2E_KEEP_CHAIN_ROWS',
  'E2E_KEEP_TRANSFER_ROWS',
  'E2E_DIAG_JUMP_MS',
];

/** Çağıran ortamdan E2E_* değişkenlerini süzer: PASSTHROUGH_E2E dışındakiler düşer. */
export function sanitizeEnv(env, passthrough = PASSTHROUGH_E2E) {
  const out = {};
  for (const [key, value] of Object.entries(env)) {
    if (key.startsWith('E2E_') && !passthrough.includes(key)) continue;
    out[key] = value;
  }
  return out;
}

/**
 * Yük bekleme: yük eşiğin üstündeyse en çok `waitMs` boyunca `stepMs` aralıklarla yeniden ölçer. Hemen
 * dönerse (yük uygunsa) beklemez. Dönüş: son yük, beklenen süre, son çekirdek başına yük.
 * sample/sleep/log enjekte edilir (birim testi için).
 */
export async function settleLoad({
  sample,
  cpus,
  sleep,
  log = /** @type {(message: string) => void} */ (() => {}),
  maxLoadPerCpu = MAX_LOAD_PER_CPU,
  waitMs = LOAD_WAIT_MS,
  stepMs = LOAD_STEP_MS,
}) {
  const perCpu = (l) => (cpus > 0 ? l / cpus : Number.POSITIVE_INFINITY);
  let load1 = sample();
  const first = load1;
  let waitedMs = 0;
  while (perCpu(load1) > maxLoadPerCpu && waitedMs < waitMs) {
    const step = Math.min(stepMs, waitMs - waitedMs);
    log(`yük ${load1.toFixed(2)} / ${cpus} çekirdek (${perCpu(load1).toFixed(2)} > ${maxLoadPerCpu}); ${Math.round(step / 1000)} sn bekleniyor`);
    await sleep(step);
    waitedMs += step;
    load1 = sample();
  }
  return { load1, firstLoad1: first, waitedMs, perCpu: perCpu(load1) };
}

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
    if (heavyPresent) args.push('--grep-invert', HEAVY_GREP);
    plan.push({ name: `shard-${i}`, args, heavy: false });
  }
  if (heavyPresent) plan.push({ name: 'heavy', args: [HEAVY_SPEC], heavy: true });
  return plan;
}

/**
 * Listelenen testi olmayan parçaları düşürür (ör. spec seçimi tek dosyaysa boş shard'lar). Düşen parçanın
 * sayısı 0'dır; toplam denetimi bu yüzden değişmez. Hiçbir test düşmez: sayı 0 ise düşecek test yoktur.
 */
export function keepNonEmptyParts(plan) {
  const kept = plan.filter((p) => (p.listed ?? 0) > 0);
  const dropped = plan.filter((p) => !((p.listed ?? 0) > 0));
  return { kept, dropped };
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

/**
 * Bir koşunun (parça ya da sıralı) denetimi. Rapor okunamıyorsa kırmızı (rapor yoksa koşan sayı bilinemez);
 * listelenen 0 ise kırmızı (düşecek test yokken yeşil olmaz); koşan ≠ listelenen ise kırmızı.
 */
export function auditPart({ listed, stats }) {
  if (!stats) return { ok: false, reason: 'rapor okunamadı (JSON yok ya da bozuk): koşan sayı bilinmiyor' };
  if (!(listed > 0)) return { ok: false, reason: 'listelenen test yok: koşacak bir şey bulunamadı' };
  const ran = ranCount(stats);
  if (ran !== listed) return { ok: false, reason: `sayım: ${listed} listelendi, ${ran} koştu` };
  return { ok: true, reason: '' };
}

/** Sıralı koşunun denetimi: parça yoluyla aynı fonksiyon. `listed` koşudan ÖNCE --list ile alınmış olmalı. */
export function auditRun({ listed, report }) {
  return auditPart({ listed, stats: report?.stats });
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

/** Bir süreç ortamının (/proc/<pid>/environ ya da NUL ayraçlı metin) bu sahibin etiketini taşıyıp taşımadığı. */
export function hasOwnerTag(environText, ownerPid) {
  return String(environText).split('\0').includes(`E2E_PARTS_OWNER=${ownerPid}`);
}

/**
 * Sahip kaydının durumu. `ownerAlive`: pid yaşıyor; `ownerIsGate`: yaşayan süreç bu betiğin kendisi (pid yeniden
 * kullanılmış olabilir, komut satırı kontrolü). 'live' = başka bir parçalı koşu bu ağaçta sürüyor.
 */
export function ownerVerdict({ hasRecord, ownerAlive, ownerIsGate }) {
  if (!hasRecord) return 'none';
  if (ownerAlive && ownerIsGate) return 'live';
  return 'stale';
}

/** Ölmüş sahibin konteynerleri: adları `-<pid>` ile biten (orkestratör pid'ine özel ad). Başka pid'ler dokunulmaz. */
export function staleContainers(names, ownerPid) {
  const suffix = `-${ownerPid}`;
  return names.filter((n) => n.startsWith('fabrika-e2e-') && n.endsWith(suffix));
}

/** CI'nin TEST_TIMING_SLACK formülü (scripts/gate-isolated.sh ile aynı): yük / çekirdek, 2x, yukarı yuvarlanır. */
export function timingSlack(load1, cpus) {
  if (!(cpus > 0)) return 1;
  const r = 2 * (load1 / cpus);
  return r <= 1 ? 1 : Math.ceil(r);
}
