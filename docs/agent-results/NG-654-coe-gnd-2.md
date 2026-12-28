hüküm: DÜZELTME UYGULANDI — skorlar değişmedi; "yalnız tip" iddiası düzeltildi (boş anahtar kelimede davranış değişti)
tip: düzeltme turu (NG-654 delta incelemesi B-1 ve N-1); önceki rapor `docs/agent-results/NG-654-coe-gnd.md` değiştirilmedi
platform: Windows 11 ana makine; testler, tip denetimi ve lint WSL Ubuntu-24.04 (Linux) içinde koştu. Windows'ta `pnpm exec` worktree'deki `node_modules` için yeniden `pnpm install` istedi (etkileşimsiz ortamda durdu); bu yüzden Windows'ta koşulamadı. Kod yolu platforma bağlı değil (saf TypeScript + test); mac koşulamadı: bu oturumda mac yok.

# NG-654 — düzeltme turu (B-1, N-1)

## Ne yapıldı

1. **B-1 regresyon testi (`src/modules/m0/server/call-fit.test.ts`, dosya sonu):** `keywords: []` profilde `scoreOpenCalls` atmıyor; ilk öğenin `missingInfo` listesi `profile.keywords` içeriyor; `topic` ölçütü `state: 'unknown'`, `code: 'PROFIL_ANAHTAR_YOK'`, `points: 0`. Üretim kodu değiştirilmedi.
2. **Mutasyon (kanıt):** `src/lib/scoring/call-rule-score-v2.ts` 104. satırdaki `&& c.state !== 'unknown'` koşulu geçici olarak kaldırıldı; test kırmızı oldu (aşağıda ham çıktı). Dosya `git checkout --` ile geri alındı; `git diff --quiet` temiz.
3. **N-1 yorum düzeltmesi (`src/lib/scoring/call-rule-score.ts`):** `UnknownCriterionCode` üstündeki yanlış yerde kalmış eski yorum bloğu (NG-648 N-1 metni; "MISSING_INFO_OF_CODE yalnız çalışma zamanında denetleniyor" cümlesi) kaldırıldı. `CriterionCode` üstündeki yorum zaten doğru olduğu için olduğu gibi kaldı.
4. **Bu rapor:** önceki raporun "yalnız tip" iddiası burada düzeltildi (aşağıdaki "Düzeltilen iddia").

## Düzeltilen iddia

Önceki rapor (`NG-654-coe-gnd.md`) "Topic kuralı her zaman `scored` döndüğü için davranış değişmez" diyordu. Bu yanlıştı. Doğrusu:

- **Skorlar aynı:** per-call `score`, `knownWeight`, `earned` ve ölçüt durumları değişmedi (delta incelemesinde iki sürüm ve iki profil için sha256 eşitliği doğrulanmıştı).
- **Değişen:** boş anahtar kelimeli profilde `topic` ölçütünün `code` alanı `KONU_ORTUSMUYOR` yerine `PROFIL_ANAHTAR_YOK` oldu (`topicRule` boş profilde `unknown` döndürüyor, v2 koşulu `unknown`'ı atlıyor).
- **Route davranışı:** eski sürümde boş anahtar kelimeli profilde `call-fit: no missingInfo entry for code KONU_ORTUSMUYOR` hatası ile 500 dönüyordu; artık 200 dönüyor ve `missingInfo` içinde `profile.keywords` yer alıyor.

## Kanıt (ham çıktı)

### Regresyon testi (düzeltilmiş üretim kodunda)

```
 ✓ src/modules/m0/server/call-fit.test.ts (38 tests | 35 skipped)
 Test Files  1 passed (1)
      Tests  3 passed | 35 skipped (38)
```

(`-t "B-1"` filtresi yeni `empty keyword profile (NG-654 B-1 regression)` bloğunu da seçti.)

### Mutasyon: `call-rule-score-v2.ts` 104. satırdan `&& c.state !== 'unknown'` kaldırıldı

```
--- mutated line:
    c.criterion === 'topic'
 FAIL  src/modules/m0/server/call-fit.test.ts > empty keyword profile (NG-654 B-1 regression) > does not throw; topic is unknown with PROFIL_ANAHTAR_YOK and missingInfo lists profile.keywords
Error: call-fit: no missingInfo entry for code KONU_ORTUSMUYOR
 Test Files  1 failed (1)
      Tests  1 failed | 2 passed | 35 skipped (38)
RESTORED_CLEAN
    c.criterion === 'topic' && c.state !== 'unknown'
```

Test çalışma zamanında kırmızı oluyor (vitest tip denetlemez; hata `missingInfoOf` içinden geliyor). Geri alınınca dosya orijinal haline döndü.

### Doğrulama (`pnpm typecheck`, `pnpm lint`, `vitest`)

```
== typecheck
$ tsc --noEmit
exit=0

== lint
✖ 9 problems (0 errors, 9 warnings)     (exit=0; uyarılar değişen dosyalarda değil)

== vitest src/lib/scoring src/modules/m0 tests/teardown-where-guard.test.ts
 Test Files  10 passed (10)
      Tests  223 passed (223)
exit=0
```

Lint uyarıları (`stuck-leads.ts`, `m18-readiness-to-pipeline.spec.ts` vb.) bu değişikliğe ait değil; değişen üç dosyanın hiçbiri uyarı listesinde yok.

## Değişen dosyalar

- `src/lib/scoring/call-rule-score.ts` — N-1: 5 satır yorum kaldırıldı (davranış yok).
- `src/modules/m0/server/call-fit.test.ts` — B-1: 13 satır regresyon testi eklendi.
- `docs/agent-results/NG-654-coe-gnd-2.md` — bu rapor (yeni dosya; `NG-654-coe-gnd.md` değiştirilmedi).

Üretim kodu (`call-rule-score-v2.ts`, `call-fit.ts`) bu turda değiştirilmedi.

## Riskler

- Boş anahtar kelimeli profilde route artık 500 yerine 200 dönüyor. Bu, `missingInfo` sözleşmesine uygun ama ürün davranışı değişikliğidir (bkz. açık sorular).
- Regresyon testi `scoreOpenCalls` seviyesinde; route katmanı (HTTP) uçtan uca koşulmadı.

## Açık sorular

- Boş anahtar kelimeli profil için 200 + `missingInfo: profile.keywords` dönmesi ürün kararı mı? Teknik olarak doğru; G0/M18 etkisi için ürün onayı gerekebilir. Karar kullanıcıda; kod bu davranışı koruyor.

## Sonraki adım

- Lider: push, tam gate ve PR kararı (bu turda yapılmadı).
- Commit: yalnız üç dosya; kart durumu `review` kalıyor.
