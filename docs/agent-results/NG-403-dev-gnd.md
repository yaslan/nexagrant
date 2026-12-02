# NG-403 — K2 aylık CORDIS: `payload.month` YYYY-MM doğrulaması (NG-389 K3-1)

**Kart:** TASK-MX1M6SKEQK64C · **Ajan:** dev-gnd · **Dal:** `task/ng-403` · **Taban:** `origin/dev` (3c8e0a91)
**Commit:** `8762ad94` · **Taslak PR:** #476 (dev'e, birleştirilmedi)

## Hüküm
**TAMAM (DONE).** Bozuk ay artık worker'a gitmeden reddediliyor. Kartın istediği davranış (`success:false` + neden, worker çağrılmaz) uygulandı. Tek sapma kararı: NG-389'un job katmanındaki `throw`'u kaldırdım (aşağıda "Açık sorular").

## Ne yapıldı
1. `src/lib/jobs/year-month.ts` (yeni): ortak Zod `YearMonthSchema` (`/^\d{4}-(0[1-9]|1[0-2])$/`) + `isYearMonth`.
2. `runK2MonthlyCordis` (`src/lib/jobs/tasks/k2-monthly-cordis.ts`): ay geçersizse worker çağrılmadan `success:false`, `message`/`error` = "CORDIS run refused: month must look like YYYY-MM, got …", error `SystemAlert` (`dedupeKey: k2:invalid-month`). Tüm girişler (tick, `pnpm jobs:k2`, spike) bu fonksiyondan geçtiği için kontrol tek yerde.
3. `k2MonthlyCordisTask`: `payload.month` tanımlıysa her tipte `String(...)` ile iletilir; sayı/null da reddedilir, tick ayına sessizce düşülmez. NG-389'un `throw` + inline regex'i kaldırıldı. `success:false` zaten `defineJob`'ta "loglanır, retry edilmez" (ADR-0008 §6.3) yoluna girer.
4. Testler:
   - `tests/cordis-k2-job.test.ts`: `2026-09` kabul; `2026-9`, `2026-13`, `2026-00`, `abc`, boş, ISO timestamp → reddedilir, fetch çağrılmaz.
   - `src/lib/jobs/__tests__/k2-monthly-cordis-month.test.ts` (NG-389): `throw` beklentisi → `resolves`, `success:false`, `warn` "reported failure".

## Kanıt (ham çıktı)

**Birim testleri (hedef, son hali):**
```
 Test Files  20 passed | 1 skipped (21)
      Tests  164 passed | 16 skipped (180)
TEST_RC=0
```

**Tam birim paketi (`pnpm test`):**
```
FULLTEST_RC=0
 Test Files  650 passed | 4 skipped (654)
      Tests  9291 passed | 76 skipped (9367)
```

**Lint / typecheck:**
```
LINT_RC=0
TYPECHECK_RC=0   ($ tsc --noEmit)
```

**Mutant (doğrulama `if (false && !isYearMonth(month))`):**
```
MUTANT_APPLIED: 1
MUTANT_RC=1
 Test Files  2 failed (2)
      Tests  14 failed | 11 passed (25)
RESTORED: 0 mutant markers left
RESTORE_OK
```
(14 kırmızı = 6 `cordis-k2-job` + 8 ay testi. Geri konunca 39/39 ve 164/164 yeşil.)

**Gerçek CLI koşumu (sahte worker 127.0.0.1:8123, `WORKER_TOKEN` set):**
```
== CASE A: --month 2026-9
CLI_A_RC=2
[jobs:k2] --month must look like YYYY-MM, got "2026-9"
== CASE B: --month 2026-09
CLI_B_RC=0
[jobs:k2] {"success": true, "message": "CORDIS pipeline finished successfully", ...}
== worker request log
2026-11-29T09:10:10.008Z POST /jobs/cordis?month=2026-09
```
Not: CLI'daki `YYYY-MM` kontrolü (`scripts/run-k2-monthly.ts:31`) bu değişiklikten ÖNCE de vardı; `2026-9` CLI'da zaten reddediliyordu. Asıl açık job/tick yoluydu.

**Job yolu (CLI atlanarak, geçici probe ile — silindi):**
```
[probe] RESULT {"success":false,"message":"CORDIS run refused: month must look like YYYY-MM, got \"2026-9\"","error":"CORDIS run refused: month must look like YYYY-MM, got \"2026-9\""}
== worker request log
(no requests received)
```

**Pre-push gate (`git push`, izole DB `fabrika_test_ng403`, port 5612, E2E_PORT=3112):**
```
742 passed (28.0m)   [22 skipped]
Öksüz alarm yok ...
PUSH_RC=0
To https://github.com/yaslan/nexagrant.git
 * [new branch]        task/ng-403 -> task/ng-403
```
`git ls-remote origin refs/heads/task/ng-403` = `8762ad947b97675791464e348222dfa9db24d46d` = yerel HEAD.

**PR #476 CI (ham, `gh pr checks 476`):**
```
build-and-test   pass  9m44s
cordis-worker    pass  41s
e2e (1)          pass  14m30s
e2e (2)          pass  14m33s
e2e (3)          pass  15m46s
e2e (4)          pass  15m12s
e2e (heavy)      pass  6m36s
e2e-gate         pass  2s
i18n-audit       pass  31s
lighthouse-a11y  pass  2m55s
```
PR durumu: `isDraft: true`, `mergeStateStatus: CLEAN`, `headRefOid: 8762ad94…`. Birleştirilmedi.

## Değişen dosyalar
- `src/lib/jobs/year-month.ts` (yeni)
- `src/lib/jobs/tasks/k2-monthly-cordis.ts`
- `src/lib/jobs/__tests__/k2-monthly-cordis-month.test.ts`
- `tests/cordis-k2-job.test.ts`
- `docs/agent-results/NG-403-dev-gnd.md` (bu rapor)

`workers/` (Python) dokunulmadı. `scripts/run-k2-monthly.ts` dokunulmadı.

## Platform beyanı
- **Koşulan platform: Linux (Ubuntu-24.04 / WSL2).** Tüm testler, CLI koşumu, gate ve CI burada/CI'da (Linux runner) çalıştı.
- **Windows (ana makine) ve mac'te koşulmadı.** Değişiklik platforma bağlı değil: dosya yolu, süreç, kabuk, ekran veya izin kodu içermiyor; yalnız string doğrulama (regex/Zod) ve kayıt yazımı var. Beklenen davranış aynı.

## Riskler
- **Davranış değişikliği (NG-389):** Bozuk `payload.month` artık kuyruk retry'ı ve "exhausted" alarmı üretmez; bunun yerine `success:false` + error `SystemAlert` (`dedupeKey: k2:invalid-month`). Görünürlük korunuyor ama kanal farklı.
- Kuyruk tarafında bozuk bir payload'ı yeniden denemek zaten sonuç vermezdi (değer her denemede aynı); risk düşük.
- `credits-monthly-grant.ts:72` hâlâ kendi inline regex'ini kullanıyor (kapsam dışı; ortak helper'a geçirilebilir, ayrı iş).

## Açık sorular (lider kararı)
1. NG-389 `throw` tasarımına karşı `success:false` tercihi doğru mu? Onaylanmazsa `k2MonthlyCordisTask` içindeki değişikliği ve `k2-monthly-cordis-month.test.ts` beklentisini geri alırım; `runK2MonthlyCordis` guard'ı kalır.
2. `credits-monthly-grant.ts` ve `scripts/run-k2-monthly.ts` ortak `year-month.ts` helper'ına geçsin mi? (Kart kapsamı dışında bıraktı.)

## Sonraki adım
- Lider onayı: PR #476 birleştirme (dev'e) — dev-gnd birleştirmez.
- Sorular 1–2'ye karar.

## Hafıza
Bu görevde kalıcı yeni bilgi çıktı: (a) `recordAlert` `dedupeKey`'i row'da `meta.alertDedupeKey` altında saklar; (b) `defineJob` sarmalayıcısı bir graphile `Task` döndürür, handler sonucunu çağırana vermez — `success:false` loglanır. Test yazarken bunu bilmek gerekiyor.
