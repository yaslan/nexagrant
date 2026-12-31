// NG-688: yerel e2e'nin yalıtılmış parçalarda aynı anda koşması için SAF karar fonksiyonları.
// Süreç, konteyner ve dosya işi scripts/gate-e2e-parts.mjs'te; burada yalnız girdi→karar var, böylece birim testi
// gerçek Docker, Postgres ya da Playwright istemez.
//
// Düzen (CI `e2e` işiyle aynı): N shard (`--shard=i/N`, ağır spec `--grep-invert` ile dışarıda) + ağır spec için
// ayrı bir parça. Her parça kendi sunucusunu, veritabanını, posta kutusunu ve depolamasını alır.
// Hiçbir test atlanmaz: sayım denetimi listelenen toplamın tam listeye eşit olmasını ve her parçanın koşan
// sayısının listelenene eşit olmasını ister. Sıralı koşu da aynı denetimi kullanır (auditRun).
// Dosya sonundaki atomik yazım / özel oluşturma / kayıt çözme yardımcıları (Ö-1) da burada: birim testi için.
import fs from 'node:fs';
import { randomBytes } from 'node:crypto';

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
 * Aynı anda açık en çok `next dev` sunucusu (ağır spec dahil). Üç sınırın en küçüğü geçerlidir: bu sabit, bellek
 * (PER_PART_MIB) ve çekirdek (CORES_PER_SERVER). 4 = koşulmuş en yüksek düzen: 3 parça + ağır spec (NG-688 FAZ 2 koşu 2, bir testi kırmızı:
 * tepe bellek 28,2 GiB, en az boş 34,6 GiB, tepe yük 17,8 / 24 çekirdek). 5 ve üstü hiç ölçülmedi; ölçülmeden
 * artırılmaz. Ayrıntı docs/GATE.md.
 */
export const MAX_CONCURRENT_SERVERS = 4;

/** Bir eşzamanlı sunucu için en az bu kadar çekirdek. 24 çekirdekte çekirdek sınırı 6. */
export const CORES_PER_SERVER = 4;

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
 * Koşu yolunun ortamı (B-B). Sıralı yol (tek sunucu, tek veritabanı, adres çakışması yok) çağıranın E2E_* değerlerini
 * aynen alır: E2E_MAILPIT_URL, E2E_SMTP_* gibi değerler config'e ulaşır. Parçalı yol süzer (adres çakışır).
 */
export function suiteEnv(processEnv, { sequential }) {
  return sequential ? { ...processEnv } : sanitizeEnv(processEnv);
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
  maxConcurrent = MAX_CONCURRENT_SERVERS,
  coresPerServer = CORES_PER_SERVER,
}) {
  const sequential = (reason) => ({ shards: 1, reason, sequential: true });
  if (!(requested >= MIN_PARALLEL_PARTS)) return sequential(`parça sayısı ${requested}: sıralı koşu`);
  if (!dockerOk) return sequential('docker yok: parçalar kendi konteynerini açamaz; sıralı koşu');
  const perCpu = cpus > 0 ? load1 / cpus : Number.POSITIVE_INFINITY;
  if (!(perCpu <= maxLoadPerCpu)) {
    return sequential(`yük ${load1.toFixed(2)} / ${cpus} çekirdek (${perCpu.toFixed(2)} > ${maxLoadPerCpu}): sıralı koşu`);
  }
  // Eşzamanlı sunucu sayısı (ağır spec dahil): sabit, bellek ve çekirdek sınırlarının en küçüğü.
  const limits = {
    sabit: maxConcurrent,
    bellek: Math.floor((memAvailMiB - reserveMiB) / perPartMiB),
    cekirdek: cpus > 0 ? Math.floor(cpus / coresPerServer) : 0,
  };
  const total = Math.min(limits.sabit, limits.bellek, limits.cekirdek);
  const binding = Object.keys(limits).find((k) => limits[k] === total) ?? 'sabit';
  const LABEL = { sabit: 'eşzamanlı sunucu', bellek: 'bellek', cekirdek: 'çekirdek' };
  const shards = Math.min(requested, total - extra);
  if (shards < MIN_PARALLEL_PARTS) {
    return sequential(
      `${LABEL[binding]} sınırı ${total}; ${MIN_PARALLEL_PARTS} parça + ${extra} ağır spec için en az ${MIN_PARALLEL_PARTS + extra} gerekir: sıralı koşu`,
    );
  }
  const reason = shards < requested
    ? `${LABEL[binding]} sınırı: ${requested} yerine ${shards} shard`
    : `${shards} shard`;
  return { shards, reason, sequential: false };
}

/** Çağıran ortamda parçaya geçmeyecek (süzülen) E2E_* değişkenlerinin ADLARI. Değerleri döndürülmez, loglanmaz. */
export function droppedE2eNames(env, passthrough = PASSTHROUGH_E2E) {
  return Object.keys(env)
    .filter((k) => k.startsWith('E2E_') && !passthrough.includes(k))
    .sort();
}

/**
 * Süreç tablosuna göre hâlâ canlı üyesi olan süreç grupları (pgid). Lider çıkmış ama torunu yaşayan grup kalır;
 * üyesi kalmamış grup düşer. Böylece bitmiş bir grubun pid'i yeniden kullanılıp ilgisiz bir grubu öldürmez (Ö-2).
 */
export function liveGroups(groupIds, table) {
  const live = new Set();
  for (const r of table) if (!r.zombie && groupIds.has(r.pgid)) live.add(r.pgid);
  return live;
}

/** Parçanın Next tip yolu: Next'in `getTypeDefinitionGlobPatterns` ile aynı biçim (dev ve build). */
export function tsconfigGlobs(distDir) {
  const d = distDir.replaceAll('\\', '/');
  return [`${d}/types/**/*.ts`, `${d}/dev/types/**/*.ts`];
}

/**
 * tsconfig.json metnine `include` girdileri ekler (yalnız eksik olanlar), metnin geri kalanına dokunmadan.
 * Ekleme `"include": [` satırının hemen altına yapılır. Dönüş: yeni metin ve eklenen satırların TAM metni (geri
 * almak için kullanılır). Bu ekleme, Next'in parça başına tsconfig'i yeniden yazmasını engeller (B-A: yazı yok,
 * yarış yok). Çapa yoksa hata: betik tsconfig'i anlamadan dokunmaz.
 */
export function planTsconfigInsert(text, globs) {
  const eol = text.includes('\r\n') ? '\r\n' : '\n';
  const lines = text.split(/\r?\n/);
  const anchor = lines.findIndex((l) => /^\s*"include"\s*:\s*\[\s*$/.test(l));
  if (anchor < 0) throw new Error('tsconfig.json: "include" dizisi bulunamadı; parçalı koşu tsconfig\'e dokunmadan durur');
  const missing = globs.filter((g) => !text.includes(`"${g}"`));
  const inserted = missing.map((g) => `    "${g}",`);
  if (inserted.length === 0) return { text, inserted };
  lines.splice(anchor + 1, 0, ...inserted);
  return { text: lines.join(eol), inserted };
}

/**
 * Koşunun eklediği satırları (tam metin) tsconfig metninden siler; her satır en çok bir kez. Kullanıcının eklediği
 * ya da değiştirdiği diğer satırlara dokunmaz. Dönüş: yeni metin ve bulunamayan (elle silinmiş) satır sayısı.
 */
export function removeTsconfigLines(text, insertedLines) {
  const eol = text.includes('\r\n') ? '\r\n' : '\n';
  const lines = text.split(/\r?\n/);
  let missing = 0;
  for (const want of insertedLines) {
    const i = lines.indexOf(want);
    if (i < 0) {
      missing += 1;
      continue;
    }
    lines.splice(i, 1);
  }
  return { text: lines.join(eol), missing };
}

/**
 * Koşunun eklediği glob'lardan (tam satırlardan) hâlâ tsconfig metninde DURANLARIN listesi (N-2). Satır tam
 * eşleşmeyle silinmişse glob metinde görünmez; biçimi değişip satır eşleşmediyse glob yine durur ve kırmızı sayılır.
 * Kullanıcının kendi satırları bu glob'ları (`.e2e-parts/…/next/types`) içermediği sürece tek başına kırmızı yapmaz.
 */
export function leftoverGlobs(text, insertedLines) {
  const globs = insertedLines.map((l) => /"([^"]+)"/.exec(l)?.[1]).filter((g) => typeof g === 'string');
  return globs.filter((g) => text.includes(`"${g}"`));
}

/** Kayıt dosyası adı, sahiplenilmiş biçimde: `owner.json.stale-<pid>`. Pid, sahiplenen kurtarma koşusunun pid'i. */
const STALE_RE = /^owner\.json\.stale-(\d+)$/;

/**
 * Kurtarılacak kayıt girdileri (K-1): `owner.json` (sahiplenilmemiş) ve sahiplenilmiş `owner.json.stale-<pid>`
 * kalıntıları (tümü, pid sırasıyla). `claimer`: sahiplenen kurtarma koşusunun pid'i (sahiplenilmemişse null).
 * Ölmüş bir kurtarma koşusunun yarıda kalan kalıntısı da böyle bulunur: sonraki koşu onu temizler.
 */
export function recoveryEntries(names) {
  const entries = [];
  if (names.includes('owner.json')) entries.push({ file: 'owner.json', claimer: null });
  for (const n of names) {
    const m = STALE_RE.exec(n);
    if (m) entries.push({ file: n, claimer: Number(m[1]) });
  }
  return entries.sort((a, b) => (a.claimer ?? 0) - (b.claimer ?? 0));
}

/**
 * Koşuyu durduran ilk girdi: kayıt sahibi ya da sahiplenen kurtarma koşusu (claimer) yaşıyorsa. `kindOf(pid)` pid'in
 * ne olduğunu söyler: 'none' (yok ya da bu betik değil), 'this-tree', 'other', 'unknown' (bkz. procLocation). 'none'
 * dışındaki her değer durdurur. Dönüş: girdi + durduran pid ve konumu; yoksa null. Koşu hiçbir şeye dokunmadan durur.
 */
export function blockingEntry(entries, kindOf) {
  for (const e of entries) {
    const pids = e.claimer === null ? [e.ownerPid] : [e.claimer, e.ownerPid];
    for (const pid of pids) {
      const kind = kindOf(pid);
      if (kind !== 'none') return { ...e, pid, kind };
    }
  }
  return null;
}

/**
 * Yaşayan bir pid'in bu ağacın koşusu olup olmadığı (E-1). `cwd`: /proc/<pid>/cwd (okunamadıysa undefined: /proc yok,
 * macOS ya da Windows). Okunamıyorsa bilinmiyor ('unknown'); koşu durur ama öldürme önerilmez.
 */
export function procLocation({ cwd, root }) {
  if (cwd === undefined) return 'unknown';
  return cwd === root ? 'this-tree' : 'other';
}

/**
 * Koşuyu durduran girdinin mesajı. Yalnız bu ağacın koşusu ('this-tree') ise `kill <pid>` önerir. Başka ağaç ya da
 * bilinmeyen süreçte öldürme önerilmez: kayıt bayat olabilir, süreç ilgisiz olabilir; kullanıcı kayıtı elle siler.
 */
export function blockedMessage(blocker) {
  const { pid, kind, claimer, ownerPid } = blocker;
  const role = pid === claimer ? `kurtarmayı yürüten pid ${pid} (kayıt sahibi ${ownerPid})` : `kayıt sahibi pid ${pid}`;
  const head = `bu ağaçta başka bir parçalı e2e koşusu ya da kurtarması sürüyor (${role}); bu koşu başlamadı, hiçbir şeye dokunmadı.`;
  const leftovers = 'Ölmüş bir koşunun konteyner kalıntısı varsa (docker ps -a, fabrika-e2e-…-<pid>) elle kaldırın.';
  if (kind === 'this-tree') return `${head} Onu bekleyin ya da kendi kararınızla durdurun: kill ${pid}`;
  if (kind === 'other') {
    return `${head} Bu pid bu ağacın koşusu değil (başka bir dizinde çalışıyor); kayıt bayat olabilir. Bu süreci öldürmeyin. Ne olduğunu kontrol edin; işi bitmişse .e2e-parts/owner.json* dosyalarını elle silip yeniden koşun. ${leftovers}`;
  }
  return `${head} Bu pid'in bu ağacın koşusu olup olmadığı bu platformda doğrulanamadı (/proc yok). Süreç bu ağacın koşusuysa onu bekleyin; değilse .e2e-parts/owner.json* dosyalarını elle silin. Sürecin ne olduğunu kontrol etmeden öldürmeyin. ${leftovers}`;
}

/** Ölmüş sahibin tsconfig glob'ları geri alma sonrası hâlâ duruyorsa kurtarma kırmızı (N-2): hata metni, yoksa null. */
export function recoveryTsconfigError(ownerPid, left) {
  if (left.length === 0) return null;
  return `ölmüş koşunun (pid ${ownerPid}) tsconfig glob'ları hâlâ duruyor: ${left.join(' ')}. Elle kaldırın (git diff -- tsconfig.json), sonra yeniden koşun.`;
}

/** Koşunun sonunda tsconfig glob'u hâlâ duruyorsa kırmızı sebebi (N-2): metin, yoksa null. */
export function tsconfigLeftFailure(left) {
  if (left.length === 0) return null;
  return `tsconfig: koşunun glob'ları hâlâ duruyor (${left.join(' ')}); elle kaldırın`;
}

/**
 * Koşunun son kararı: parça/sayım sonucuna (verdict) tsconfig kalıntısı eklenir (N-2). Kalıntı varsa kod en az 1 olur.
 * Dönüş: { code, failed }; çağıran yalnız bu sonucu uygular.
 */
export function finishVerdict(verdict, tsconfigLeft) {
  const failed = [...verdict.failed];
  let code = verdict.code;
  const tsErr = tsconfigLeftFailure(tsconfigLeft);
  if (tsErr) {
    failed.push(tsErr);
    code = code || 1;
  }
  return { code, failed };
}

/** Sahip kaydı silinebilir mi: süreçler öldü VE tsconfig'te koşunun glob'u kalmadı (K-1, N-2). */
export function recordDeletable({ stopOk, tsconfigLeft }) {
  return stopOk && tsconfigLeft.length === 0;
}

/** Sıralı yolun günlük satırları: çağıranın E2E_* adları ve adres/veritabanı uyarıları (değer asla yok). */
export function sequentialWarnings(env) {
  const { names, risky } = sequentialE2eNames(env);
  const out = [];
  if (names.length) out.push(`sıralı yol: çağıranın E2E_* değişkenleri geçti (yalnız ad): ${names.join(' ')}`);
  for (const n of risky) {
    out.push(`UYARI: ${n} sıralı koşuya geçiyor; testler bu hedefe gider (parçalı koşudaki izolasyon yok). Değer loglanmadı.`);
  }
  return out;
}

/**
 * tsconfig geri alma özeti (N-3b). `total`: koşunun eklediği satır sayısı; `missing`: tam biçimiyle bulunamayan.
 * Hiç satır silinmediyse "korundu" demez: satırlar tam biçimde yoktu (zaten silinmiş ya da biçimi değişmiş).
 */
export function revertSummary({ total, missing, reason }) {
  const removed = total - missing;
  if (removed === 0) {
    return `tsconfig.json: koşunun eklediği ${total} include satırı tam biçimiyle bulunamadı (zaten silinmiş ya da biçimi değişmiş) (${reason}); dokunulmadı`;
  }
  return `tsconfig.json: koşunun eklediği ${removed} include satırı kaldırıldı (${reason}); kullanıcı düzenlemeleri korundu`;
}

/** Sıralı yolda çağıranın E2E_* değişken ADLARI (değerler dönmez) ve adres/veritabanı hedefleyenler (B-B, N-1). */
export const SEQ_RISKY_E2E = ['E2E_BASE_URL', 'E2E_DATABASE_URL'];

export function sequentialE2eNames(env) {
  const names = Object.keys(env).filter((k) => k.startsWith('E2E_')).sort();
  return { names, risky: names.filter((n) => SEQ_RISKY_E2E.includes(n)) };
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

/**
 * Sahip kaydı metninden kaydı çözer. Boş, bozuk ya da pid'siz kayıt "kayıt yok" DEĞİLDİR: hata fırlatır (Ö-1).
 * Kullanıcıya ne yapacağını söyler; kalıntı varsa temizlenmemiş olabilir.
 */
export function parseOwnerRecord(text, file = 'owner.json') {
  let rec = null;
  try {
    rec = JSON.parse(text);
  } catch {
    rec = null;
  }
  if (!rec || !(Number(rec.pid) > 0)) {
    throw new Error(`${file} okunamıyor (bozuk ya da yarım yazılmış). Koşu durdu, hiçbir şeye dokunmadı. Bu dosya ölmüş bir koşunun kaydıysa: ps -Eww -axo pid,command ile E2E_PARTS_OWNER=<pid> süreçlerini bulup kill edin, konteynerleri (docker ps -a) elle kaldırın, sonra dosyayı silip yeniden koşun.`);
  }
  return rec;
}

/** Geçici dosya adı: pid ve rastgele parça; aynı anda iki yazıcı çakışmasın. */
function tmpName(file) {
  return `${file}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`;
}

/** Metni atomik yazar: önce geçici dosya, sonra rename. Okuyan yarım dosya görmez (Ö-1). */
export function writeFileAtomic(file, text) {
  const tmp = tmpName(file);
  try {
    fs.writeFileSync(tmp, text);
    fs.renameSync(tmp, file);
  } finally {
    fs.rmSync(tmp, { force: true });
  }
}

/**
 * Dosyayı ÖZEL oluşturur: tam içerikli geçici dosya, sonra hard link. Hedef varsa link EEXIST verir (hata fırlatır)
 * ve hedef değişmez. İki orkestratör aynı anda başlarsa yalnız biri kazanır; kayıt ya hiç yoktur ya da tam içeriğiyle
 * vardır (Ö-1).
 */
export function createExclusive(file, text) {
  const tmp = tmpName(file);
  fs.writeFileSync(tmp, text);
  try {
    fs.linkSync(tmp, file);
  } finally {
    fs.rmSync(tmp, { force: true });
  }
}

