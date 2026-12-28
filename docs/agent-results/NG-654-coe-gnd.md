hüküm: TAMAM — CriterionResult ayrık birliğe çevrildi; bilinmeyen kriter kodu artık derleme hatası; puanlama eşdeğerliği bayt eşit; mutasyon kırmızı, geri yükleme yeşil
tip: refactor (tip güvenliği, NG-648 N-1)
platform: hepsi (saf TypeScript tip değişikliği). Koşum: Windows 11 ana makine; testler WSL Ubuntu-24.04 içinde, Docker pgvector:pg16 (`ng648-pg`, 127.0.0.1:5648) karşı.

# NG-654 — CriterionResult ayrık birliği (N-1)

**Commit:** `1df1916b` (dal `task/ng-648`), 4 dosya: `src/lib/scoring/call-rule-score.ts`, `src/lib/scoring/call-rule-score-v2.ts`, `src/modules/m0/server/call-fit.ts`, `src/modules/m0/server/call-fit.test.ts`. Ağaç temiz.
**Not:** Bu commit'in üstünde `412b1d04` (test(m0): NG-648 guard the module-state teardown filter) ve `a2ddf8f1` (Merge origin/dev into task/ng-648) var; ikisi de `qa-gnd` kimliğiyle, bu oturumda benim yaptığım commit'ler değil. Dokunmadım. Ayrıca `bdc64411` (Yasin ASLAN, NG-591) dev merge'inin parçası.

## Ne değişti

- `UnknownCriterionCode` (7 kod) ve `KnownCriterionCode` (11 kod) ayrı listeler; `CriterionCode` ikisinin birleşimi.
- `CriterionResult`: `state: 'scored' | 'blocked'` → `code: KnownCriterionCode`; `state: 'unknown'` → `code: UnknownCriterionCode`. Bilinmeyen dala bilinen kod yazılamaz.
- `result()` yalnız bilinen dallar için (state `scored|blocked`); yeni `unknownResult()` yalnız bilinmeyen dallar için. Tüm bilinmeyen çağrı yerleri (country 2, applicantType 2, trl 2, topic 1) `unknownResult`'a geçti.
- `UnknownCriterionResult = Extract<CriterionResult, {state:'unknown'}>` tipi; `call-fit.ts` `unknown` filtresi bir tip yüklemi (`c is UnknownCriterionResult`) kullanıyor, böylece `missingInfoOf(c.code)` daraltılmış tipi alıyor.
- `missingInfoOf(code: UnknownCriterionCode)`: tablo `Record<UnknownCriterionCode, MissingInfo>`, eksik anahtar derlemeyi kırar. Çalışma zamanı koruması (`Object.hasOwn`) kaldı.
- `call-rule-score-v2.ts`: topic dönüşümü `c.criterion === 'topic' && c.state !== 'unknown'`. Topic kuralı her zaman `scored` döndüğü için davranış değişmez; bu yalnız tipin daralmasını sağlar.
- `call-fit.test.ts`: eski `missingInfoOf('NOT_A_CODE')` çağrısı `@ts-expect-error` ile negatif tip testine dönüştü (çalışma zamanı koruması hâlâ denetleniyor). Yeni negatif tip testi: `state: 'unknown'` ile `code: 'ULKE_UYGUN'` → `@ts-expect-error`.

## Etki kararı (G0/M18)
Yalnız tip değişikliği. Depo genelinde `CriterionResult`, `missingInfoOf`, `UnknownCriterionCode` taraması yapıldı: başka tüketici yok (`project-ideas`, `proje-fikri`, `project-idea-validate` bu tipi kullanmıyor; kartın eski listesi düzeltilmişti). Tüm depo `tsc --noEmit` 0 çıktı; davranış eşdeğerliği aşağıda. G0 ve M18 davranışı değişmez.

## Doğrulama (ham çıktı)

**tsc + eslint (kapsam: scoring + m0)**
```
TSC_EXIT=0
ESLINT_EXIT=0
```
(Önce bir hata oluştu: `call-fit.test.ts(426)` TS2322, `@ts-expect-error` yanlış satırda. Yönerge ifadenin başına taşındı; yeniden çalıştırmada 0.)

**Birim (`npx vitest run src/lib/scoring src/modules/m0`)**
```
Test Files  9 passed (9)
Tests  216 passed (216)
UNIT_EXIT=0
```

**Eşdeğerlik** (`scripts/m0-measure/equivalence-ng648.ts --out /home/aslan/ng654-equiv.json`)
```
wrote /home/aslan/ng654-equiv.json: 18 records over 1065 calls
EQUIV_EXIT=0
CMP_IDENTICAL   (equiv-after-final.json ile cmp eşit)
```

**Mutasyon** (`call-rule-score.ts`: `unknownResult('trl', 'TRL_BILINMIYOR')` → `unknownResult('trl', 'ULKE_UYGUN')`)
```
src/lib/scoring/call-rule-score.ts(255,47): error TS2345: Argument of type '"ULKE_UYGUN"' is not assignable to parameter of type 'UnknownCriterionCode'.
MUT_TSC_EXIT=2
```
Dosya yedekten geri yüklendi (`grep` 1 eşleşme), `RESTORED_TSC_EXIT=0`.

**Paralel 8 dosya, 3 tur** (`tests/m0-open-calls.live.test.ts`, `m0-open-calls-perf`, `call-changes`, `call-changes-replay`, `call-changes-turkish-i`, `calls-country-filter`, `g1-gate`, `gate-preview`)
```
ROUND 1 EXIT=0   Test Files 8 passed (8)   Tests 62 passed (62)
ROUND 2 EXIT=0   Test Files 8 passed (8)   Tests 62 passed (62)
ROUND 3 EXIT=0   Test Files 8 passed (8)   Tests 62 passed (62)
ROUNDS_DONE
```
Log'lar: `/home/aslan/ng654-rounds/par8-r{1,2,3}.log`, özet `/home/aslan/ng654-rounds/summary.log`.

## Riskler
- Mutasyon yalnız bir durumu denedi (`trl` dalı). Diğer bilinmeyen çağrılar aynı `unknownResult` imzasından geçtiği için aynı kuralla korunuyor; tip sistemi her çağrıyı bağımsız denetler.
- `CriterionResult` artık birlik olduğu için dışa yazan bir kod `{state:'scored'|'blocked', code: 'X'}` ile `X`'i bilinmeyen kodlardan seçerse derleme yakalar; yeni bir kod eklemek için iki listeden birine eklemek gerekir.

## Açık sorular
Yok.

## Sonraki adım
Reviewer incelemesi (`review`), ardından push/PR için onay (bu iş kapsamında push, PR ve tam gate yapılmadı).
