---
görev: TASK-MX3SF63GMPJMD
kod: NG-411
ajan: qa-gnd
tip: test
platform: Linux (WSL2 Ubuntu 24.04, jsdom/vitest + Playwright gate). mac ve Windows'ta koşulmadı; test jsdom'da çalışır, platforma bağlı kod yolu yok.
---

**hüküm:** Bitti: M17 odak testi eklendi; odak korumasını kaldıran mutantta 2 test kırmızı, temiz kodda 6/6 yeşil, push kapısı PUSH_RC=0 (e2e 757 geçti). Taslak PR #491 (base dev), merge yapılmadı.

# NG-411 — M17 rapor odağı: yenileme/yoklamada çalınmama testi

## Ne yapıldı
- Yeni test: `tests/m17-interreg-review-no-steal.test.tsx` (2 test, jsdom).
  1. Sayfa açılışında hazır bir analiz (`DONE`) gösterilince rapor başlığı odak almıyor.
  2. Başka yerde başlatılmış koşunun yoklamasıyla (`ANALYZING` → `DONE`) gelen rapor odak almıyor.
- Test, `client.tsx` içindeki `focusReport` korumasının `if (!result || !focusReport.current) return;` yerine `if (!result) return;` olduğu mutantta kırmızıya düşüyor; ham çıktı aşağıda.
- Kod değişikliği yok: ürün kodu (`client.tsx`) commit'te değişmedi. Mutant denemesi sonrası dosya `git checkout` ile geri alındı.
- Commit: `0c74f072` (`test(m17): pin that a report arriving without a check does not take focus (NG-411)`), dal `task/ng-411`, base `origin/dev` (`c1259a5e`).

## Kanıt (ham çıktı)
Mutant (koruma kaldırıldı), son koşu:
```
 ✓ tests/m17-interreg-review-poll.test.tsx (2 tests) 92ms
 ✓ tests/m17-interreg-review-focus.test.tsx (2 tests) 98ms
 × a finished analysis shown on page load does not take focus 57ms
 × a report that arrives from the poll of a run started elsewhere does not take focus 30ms
 FAIL  tests/m17-interreg-review-no-steal.test.tsx > ... > a finished analysis shown on page load does not take focus
 AssertionError: expected 'm17-report-title' not to be 'm17-report-title' // Object.is equality
 FAIL  tests/m17-interreg-review-no-steal.test.tsx > ... > a report that arrives from the poll of a run started elsewhere does not take focus
 AssertionError: expected 'm17-report-title' not to be 'm17-report-title' // Object.is equality
 Test Files  1 failed | 2 passed (3)
 Tests  2 failed | 4 passed (6)
```
Temiz kod (korumayla), aynı üç dosya:
```
 ✓ tests/m17-interreg-review-no-steal.test.tsx (2 tests) 89ms
 ✓ tests/m17-interreg-review-focus.test.tsx (2 tests) 99ms
 ✓ tests/m17-interreg-review-poll.test.tsx (2 tests) 143ms
 Test Files  3 passed (3)
 Tests  6 passed (6)
```
Lint ve tip:
```
npx eslint tests/m17-interreg-review-no-steal.test.tsx   → ESLINT_RC=0 (ilk koşuda kullanılmayan beforeEach importu uyarısı vardı, kaldırıldı)
pnpm typecheck (tsc --noEmit)                             → TC_RC=0
```
Push kapısı (`pnpm gate:isolated git push -u origin task/ng-411`, izole Postgres, 3000 portu kullanılmadı):
```
e2e: 757 passed (30.4m)
PUSH_RC=0
origin: 0c74f0720b7fe757c903b2619994f0e875c85a31 refs/heads/task/ng-411
```

## Neden önemli
NG-409'un testleri yalnız kontrol akışını (check) kilitliyordu. `focusReport` korumasını kaldırmak NG-409 testlerini kırmızıya çevirmiyordu; yani sayfa açılışında ya da yoklamayla gelen raporun odak çalması kimse tarafından fark edilmeden girebilirdi (crw-gnd Öneri 1). Yeni test bu boşluğu kapatıyor.

## Değişen dosyalar
- `tests/m17-interreg-review-no-steal.test.tsx` (yeni)
- `docs/agent-results/NG-411-qa-gnd.md` (bu rapor)

## Riskler
- Düşük. Yalnız test eklendi; ürün kodu değişmedi.
- Testler jsdom'da çalışıyor. Gerçek tarayıcıda odak davranışı NG-409'un e2e testleri tarafından (`m17-interreg-review.spec.ts`) ayrıca kapsanıyor; bu iş onları değiştirmedi.
- Tam paket koşusunda (`npx vitest run`, Prisma client üretilmeden) 327 dosya kırmızıydı; sebep `.prisma/client` eksikliğiydi, `pnpm db:generate` sonrası gate yeşil geçti. Bu rapor tam paket sayısını kanıt olarak kullanmıyor.

## Açık sorular
- Yok.

## Sonraki adım
- PR #491 (taslak, base dev) kod incelemesi ve dev'e birleştirme kararı leed-gnd/lider tarafında.
