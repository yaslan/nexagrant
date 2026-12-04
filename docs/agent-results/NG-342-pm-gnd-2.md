---
görev: TASK-MWSWJWFAYNC6G
kod: NG-342
ajan: pm-gnd
motor: claude
tip: belge-düzeltme
okur: ekip
hüküm: "FAIL: K1–K7 belge düzeltmesi tamam (yerel commit 8e157e18); push yapılmadı. Pre-push gate fo392-invite-code-limit.spec.ts:228 kırmızı (iki koşu, aynı hata)."
platform: "Windows 11 + WSL2 Ubuntu-24.04 (git yalnız WSL). Yalnız belge; platforma bağlı kod yolu yok."
tarih: 2026-11-23
pr: https://github.com/yaslan/nexagrant/pull/420
dal: task/ng-342
önceki_kanıt: NG-342-pm-gnd.md (0492000f)
---

# NG-342 — PR #420 inceleme düzeltmesi (K1–K7), ikinci kanıt dosyası

## Sonuç: FAIL — push yapılmadı

- Belge düzeltmeleri yerelde commit'li: `8e157e18` (`docs/legal/HUKUK-SORULARI-2026-09.md`, `docs/legal/agency-channel-notice-addendum.md`).
- Uzak dal `task/ng-342` hâlâ `0492000f`'de; PR #420 güncellenmedi.
- Pre-push tam gate iki kez koştu (`--no-verify` yok). İki koşuda da aynı tek test düştü; 718 test geçti.
- Düşen test: `tests/e2e/fo392-invite-code-limit.spec.ts:228` ("the agency panel: 'Sınıra ulaştı' ... hidden limit of 500..524").
- Hata: `Error: response.text: Protocol error (Network.getResponseBody): No data found for resource with given identifier` — `spec.ts:279`, yanıt gövdesi navigasyondan sonra okunuyor.

## Ne yapıldı (K1–K7)

- **K1:** "Base dalında bulunamadı" cümlesi kaldırıldı. Yorum `src/lib/agency/funnel.ts:167-169`'da (`git grep` ile doğrulandı; base `8d920fcd` ve dal aynı). Metin: "At 10 all three ways read 0 of 900"; belgedeki 4-6/900 ile farkı NG-339 ölçümü kapatacak.
- **K2:** CI atfı `ci.yml:116` (yorum bloğu) yerine birim test adımı `.github/workflows/ci.yml:217` (`pnpm exec vitest run`).
- **K3:** `docs/legal/agency-channel-notice-addendum.md:30`: `md.28/1-ç` → `md.28/1-b` (yalnız bu atıf; ek metnin geri kalanı NG-344).
- **K4:** Yönetmelik atfı resmi RG sayfasından teyit edildi: https://www.resmigazete.gov.tr/eskiler/2017/10/20171028-10.htm
  - md.7/3: silme kayıtları "en az üç yıl", "diğer hukuki yükümlülükler hariç".
  - md.11/1: periyodik imha.
  - md.11/2: "Bu süre her halde altı ayı geçemez."
  - Gerekçe satırı ve saklama maddesi güncellendi. Not: sayfa aracı Türkçe karakterleri bozuk döndürdü; ifadeler bağlamdan yeniden kuruldu. Hukukçu teyidi değildir.
- **K5:** "Cevaba göre ne değişir" tablosunda seçilen beş satır "✔ seçildi (23.11.2026)" ile işaretlendi.
- **K6:** Ek metin öneri listesi `NG-342-crw-gnd.md` K6'da; uygulama NG-344'te.
- **K7:** Alıntılarda "resmi" yazımı; §3.1 md.28/1-b kapsam maddesindeki "resmî" → "resmi".
- **Sürüm:** kartta 1.12 istenmişti ama dosyada zaten vardı; **1.16** kullanıldı.

## Kanıt (ham çıktı)

```
$ git grep -n "SMALL_CELL_THRESHOLD =|FUNNEL_ROUND_STEP =|export function roundForDisplay|export const NO_PROVINCE|export function suppressedCells|export function buildAgencyFunnel|At 10 all three" -- src
src/lib/agency/funnel.ts:65, :167, :168, :169, :173, :183, :200, :284, :374
$ git grep -n "vitest run" -- .github/workflows/ci.yml
.github/workflows/ci.yml:217:        pnpm exec vitest run --passWithNoTests ...
$ git diff --stat 0492000f..8e157e18
 docs/legal/HUKUK-SORULARI-2026-09.md         | 26 +++++-----
 docs/legal/agency-channel-notice-addendum.md |  2 +-
```

Gate çıktısı (ikinci koşu, log `/home/aslan/ng342-push.log`):
```
→ veritabanı: 127.0.0.1:5521/fabrika_test_ng342
  ✘  235 [chromium] › tests/e2e/fo392-invite-code-limit.spec.ts:228:5 › ... (1.7s)
  1 failed
  718 passed (23.8m)
error: failed to push some refs to 'https://github.com/yaslan/nexagrant.git'
PUSH_RC=1
```
İlk koşunun logu: `/home/aslan/ng342-push-run1.log` (aynı hata).

## Değerlendirme

- Hata test kodunda (`fo392-invite-code-limit.spec.ts:279`). Değişikliğim yalnız belge; bu test dosyalarına dokunmuyor.
- Base dalında (`8d920fcd`) aynı testin düşüp düşmediğini **doğrulamadım**; önceden var olup olmadığını kesin söyleyemem.
- Testi gevşetmedim ya da değiştirmedim.

## Riskler

- PR #420 güncel değil; uzak dal eski incelenmiş sürümde.
- Gate kırmızı; push için bu testin çözülmesi gerekiyor.

## Açık sorular

1. `fo392-invite-code-limit.spec.ts:228` base dalında da düşüyor mu? Düşüyorsa sorun bu PR'dan bağımsız.
2. Testin düzeltilmesi (yanıt gövdesini navigasyondan önce okumak) bu kartın kapsamı mı, yoksa FO-392 sahibinin mi?

## Sonraki adım

- Liderin kararıyla test sahibine ya da FO-392 hattına bildirim.
- Test çözülünce `task/ng-342` yeniden push edilir (`--no-verify` yok); ardından PR #420 `gh pr checks` ile izlenir.
- Birleştirme yok.

## Hüküm

**FAIL.** Belge düzeltmeleri (K1–K7) tamam, yerel commit `8e157e18`. Push engeli: `fo392-invite-code-limit.spec.ts:228` gate'te kırmızı.
