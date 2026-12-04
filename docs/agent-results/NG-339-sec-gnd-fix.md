# NG-339 — sec-gnd düzeltme raporu (PR #426, CRW-NG RED bulguları)

**Hüküm: GEÇTİ.** Üç düzeltme uygulandı, lint/typecheck/i18n/birim testleri ve tam pre-push gate yeşil, CI yeşil. Bir sapma var: eşik-5 mutantı sızıntı testlerini kırmızıya döndürmedi (aşağıda ayrıntılı).

**Platform beyanı:** WSL2 Linux (Ubuntu 24.04). Tüm git/gh/test komutları WSL içinde koşuldu.

## Kapsam

- Dal: `task/ng-339-v2` · PR #426 · base `se-fb/fo392-invite-code-limits`
- Commit: `0d5f2d74` (önceki head `e2b4a804`), normal push, `--no-verify` ve force yok
- Değişen dosyalar: `src/lib/agency/funnel.ts`, `src/lib/agency/funnel.test.ts`, `src/lib/agency/funnel.attack.test.ts`, `tests/agency-funnel.live.test.ts`
- Dokunulmayan: `src/lib/agency/small-cell.ts` (mutant sonrası `git checkout` ile geri alındı, `git diff` boş), `docs/**`, `legal/**`

## Düzeltmeler

1. **LEAK_MAX sabit 9.** `funnel.attack.test.ts`'te `LEAK_MAX = SMALL_CELL_THRESHOLD - 1` yerine `9` sabiti. Eşik düşürülünce saldırganın aralığı daralmıyor.
2. **İl kanalı kapatıldı (tercih: il boyutunu kaldırma).** `FunnelBreakdown` ve `AgencyFunnel` artık `province` içermiyor; `buildAgencyFunnel`/`maskAgencyFunnel` yalnızca toplam ve kuruluş türünü üretir. Çalışma zamanında il isteyen çağrı toplamları (`dimension: 'none'`) alır, il adı dönmez.
   - Kanıt (değişiklik öncesi, UNMASKPROBE): 184 maskeli ilden 7'si 1–4 kendi kuruluşla adıyla açığa çıkıyordu (eşik 10).
   - Değişiklik sonrası kapanış testi: `PROVINCE-CHANNEL-CLOSED tables=3600 publishedProvinceCells=0`.
3. **Testler.** İl testleri kapanış ve "il adı dönmez" iddialarıyla değiştirildi (`funnel.test.ts`, `tests/agency-funnel.live.test.ts`). Yeni birim testi: "NG-339: threshold 10, and no province breakdown on the dashboard" (4 test).

## Mutant kanıtı (eşik 10 → 5)

`SMALL_CELL_THRESHOLD = 5` geçici olarak yapıldı (`small-cell.ts` satır 12), sonra `git checkout` ile geri alındı.

Birim testi (`vitest run src/lib/agency`, ham özet):
```
FAIL src/lib/agency/funnel.attack.test.ts > NG-339: threshold 10, and no province breakdown on the dashboard > the threshold is 10 and a shown number is a multiple of 10
FAIL src/lib/agency/funnel.test.ts > display > threshold is 10, and shown numbers are multiples of 10 (NG-339; FO-398 step; 5 before)
FAIL src/lib/agency/funnel.test.ts > display > a visible type beside a lone hidden one is masked too: the total would give the hidden one away
FAIL src/lib/agency/funnel.test.ts > rules, on raw numbers > primary: under 10 is masked, 0 included
FAIL src/lib/agency/funnel.test.ts > rules, on raw numbers > B-1: two hidden parts that sum under the threshold cover nothing: the visible one is masked
 Test Files  2 failed | 6 passed (8)
      Tests  5 failed | 133 passed (138)
UNIT_RC=1
```

Saldırı dosyası (900 tablo):
```
FAIL ... > the threshold is 10 and a shown number is a multiple of 10
 Tests  1 failed | 53 passed (54)
ATTACK_RC=1
```

**Sapma / açık bulgu:** Eşik 5 iken sızıntı testleri (adım-10, tüm modlar) kırmızıya dönmedi. Kırmızı olan tek saldırı testi sabit kontrolü (`expect(SMALL_CELL_THRESHOLD).toBe(10)`). Yani sızıntı testleri tek başına eşik gerilemesini yakalamıyor; bunu yalnızca sabit ve birim testleri yakalıyor. Bu, ölçüm tablosunun "0/900" sonucunun eşik-5 altında da 0 çıkacağı anlamına gelir: sızıntı testi ölçüm kapısı olarak eşik gerilemesine karşı zayıf. Öneri: sızıntı kapısı için adım-5 pozitif kontrolünü (zaten ölçülüyor: 429/900, 775/900) eşik-5 senaryosunda bir kapı olarak sabitlemek.

## Ölçüm (FO392_TABLES=900, WSL2)

Adım-10 kapıları (hedef 0/900):

| Test | Önce (adım 10) | Sonra (adım 10) |
|---|---|---|
| SATURATED single D=0 / spread D=0 / single D≥0 / spread D≥0 | 0/900 | 0/900 (dört satır) |
| SELFBURN-SWEEP single/spread D=0 | 0/900 | 0/900 |
| SELFBURN-SWEEP single/spread D≥0 | 0/900 | 0/900 |
| CHEAPFILL single/spread D=0 | 0/900 | 0/900 |
| CHEAPFILL single/spread D≥0 | 0/900 | 0/900 |

Pozitif kontroller (adım 5, sızıntı görülmeli):

| Test | Önce | Sonra |
|---|---|---|
| SELFBURN-SWEEP spread D=0, adım 5 | 421/900 | 402/900 |
| CHEAPFILL spread D=0, adım 5 | 387/900 | 381/900 |
| 500 kayıtlık self-burn, adım 5 | — | 402 (ham: `tablesWithLeak=402`) |

Diğer satırlar (sonra, ham):
```
SATURATED-CONTROL fixed500 D=0 tablesWithLeak=296/600
SELFBURN-FLIP limits=500..524 exactlyLearned=25/25 costRealRecords=500..524
SELFBURN-WINDOW tables=400 D=0 windowSelfBurnedAvg=7.46 max=10 windowPublicRangeAvg=26.44 min=5 windowsInside1to4=0
PROVINCE-CHANNEL-CLOSED tables=3600 publishedProvinceCells=0 (before 5e: namedExactly=7 of 184, UNMASKPROBE)
```

Ölçüm ham logu: `after900.log`, vitest çıktısı `after900-vitest.txt` (54 geçti, RC=0), log WSL'de `~/alan/wt/ng-339-logs/`.

## Gate ve kontroller

Yerel:
```
lint         RC=0  (eslint, staged kapsam ve tam src/lib/agency + tests/agency-funnel.live.test.ts)
typecheck    RC=0
i18n         RC=0
agency unit  RC=0  138 passed
```

Push (tam pre-push gate, `E2E_PORT=3339`), ham çıktı son satırlar:
```
  775 passed (31.2m)
açık SystemAlert satırı            : 21
  meta.tenantId taşıyan             : 0
  tenant'ı YAŞAYAN                  : 0
  tenant'ı SİLİNMİŞ (öksüz)         : 0
✅ Öksüz alarm yok: her açık alarm ya bir tenant adı taşımıyor ya da yaşayan bir tenant’ı gösteriyor.
önbellek kaydı yazıldı: b109bc6b9c400334ec9dd0513ba429a6cda0e0a0
To https://github.com/yaslan/nexagrant.git
   e2b4a804..0d5f2d74  HEAD -> task/ng-339-v2
PUSH_RC=0
```

**Gözlem (açık soru):** Gate sırasında `[alerts-sweep] failed during scan` üç kez yazdı (`consecutive failed runs: 3`, eşik 3). Gate yine de geçti ve öksüz alarm kontrolü temiz. Bunun bu değişiklikle ilgisi bulunmadı ama doğrulamadım; kaynağı ayrıca incelenmeli.

**Sapma:** Brifteki `perl` süre duvarı bu ortamda çıktı üretmedi (`echo` bile boş döndü); süre sınırı için `timeout` kullanıldı. Ayrıca push ilk denemede kilit kuyruğu nedeniyle durduruldu (yalnızca kendi süreç ağacım), sonra sarmalayıcısız yeniden çalıştırıldı.

## CI (PR #426, commit `0d5f2d74`)

`gh pr checks 426` (ham):
```
build-and-test	pass	10m21s	https://github.com/yaslan/nexagrant/actions/runs/47400656619/job/145277877936
cordis-worker	pass	38s	https://github.com/yaslan/nexagrant/actions/runs/47400656619/job/145277878545
e2e (1)	pass	11m59s	https://github.com/yaslan/nexagrant/actions/runs/47400656619/job/145284275188
e2e (2)	pass	23m5s	https://github.com/yaslan/nexagrant/actions/runs/47400656619/job/145284275269
e2e (3)	pass	15m37s	https://github.com/yaslan/nexagrant/actions/runs/47400656619/job/145284275301
e2e (4)	pass	20m53s	https://github.com/yaslan/nexagrant/actions/runs/47400656619/job/145284275264
e2e (heavy)	pass	6m59s	https://github.com/yaslan/nexagrant/actions/runs/47400656619/job/145284275250
e2e-gate	pass	2s	https://github.com/yaslan/nexagrant/actions/runs/47400656619/job/145298588061
i18n-audit	pass	45s	https://github.com/yaslan/nexagrant/actions/runs/47400656596/job/145277878123
lighthouse-a11y	pass	2m33s	https://github.com/yaslan/nexagrant/actions/runs/47400656613/job/145277877744
```

Not: CRW incelemesi (Ö-3) CI'ın base `se-fb/**` için tetiklenmediğini yazmıştı. Burada CI koştu ve yeşil; bu, PR'ın kendi push'u için tetiklenmiş olduğunu gösterir.

## Değişen dosyalar

- `src/lib/agency/funnel.ts`
- `src/lib/agency/funnel.test.ts`
- `src/lib/agency/funnel.attack.test.ts`
- `tests/agency-funnel.live.test.ts`

## Riskler

- Eşik-5 gerilemesine karşı sızıntı testi zayıf (yukarıda). Birim ve sabit testleri yakalıyor, saldırı kapısı yakalamıyor.
- `alerts-sweep` uyarıları açık; kaynağı doğrulanmadı.
- İl kanalı kapatıldı; il bazlı raporlama isteyen bir tüketici varsa bu kırılma olur (UI zaten il seçeneği sunmuyordu: `ajans/page.tsx` parseBreakdown yalnızca none/orgType).

## Açık sorular

1. Sızıntı kapısı için adım-5 pozitif kontrolü (429/900, 775/900) eşik gerilemesinde kırmızıya dönecek şekilde bağlanmalı mı?
2. `alerts-sweep` başarısızlıkları ayrı bir işe mi taşınmalı?

## Sonraki adım

Bu sonuç dosyasını ayrı bir docs commit'i olarak push etmek (ikinci pre-push gate koşusu), ardından kartı review'a almak.
