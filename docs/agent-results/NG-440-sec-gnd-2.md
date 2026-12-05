# NG-440 — Ajans paneli ve rapor indirme rol kapısı (sec-gnd)

**Hüküm:** Bitti (kanıtla): Düzeltme öncesi GUEST_PARTNER `/tr/ajans` ve rapor indirmeyi 200 ile açıyordu; düzeltme sonrası 403 alıyor, MEMBER 200 almaya devam ediyor. Mutant testi kapıların gerçekten bağlı olduğunu gösterdi. Lint ve typecheck temiz. Tam `pnpm gate` bu oturumda yeniden koşulmadı; önceki kanıt pre-push kancasının geçişi (aşağıda). PR #518 CI'da `e2e (4)` hâlâ `pending` — yeşil değil. PR merge edilmedi.

## Ne yapıldı (bu oturum: yalnız kanıt toplama, kod değişikliği yok)

Düzeltme commit'i `4b140b8d` ve kanıt commit'i `40928498` branch'te duruyordu (`task/ng-440`, PR #518 draft, base `dev`). Bu oturum kodu yeniden yazmadı; yalnız:
1. Düzeltme öncesi/sonrası canlı e2e (GUEST_PARTNER ve MEMBER) koşuldu.
2. Birim testleri ve mutant (kapı kaldırılınca kırmızı, geri konunca yeşil) yeniden koşuldu.
3. Lint, typecheck, PR 518 check durumu ve Role enum'u kontrol edildi.

Her koşuda worktree'nin kendi `.env`'i kullanıldı: `DATABASE_URL=postgresql://***@127.0.0.1:5581/fabrika_test_ng440` (izole DB, paylaşılan `fabrika` değil).

## Kanıt (ham çıktı)

### a) Düzeltme öncesi (dev'in kapısız sayfa ve route'u geri konarak) — `E2E_PORT=3582 npx playwright test tests/e2e/agency-role-gate.spec.ts`
```
[NG-440] GUEST_PARTNER GET /tr/ajans -> 200
[NG-440] GUEST_PARTNER GET /api/agency/reports/ng440-agency-report-e2e?format=csv -> 200 ﻿Dönem,Tablo,Grup,Adım,Değer 2026-11,Tüm kurumlar,...
    Error: expect(received).toBe(expected) // Object.is equality
  1 failed
```
Test kırmızı: GUEST beklenen 403'ü alamadı. Kod sonra geri yüklendi; `git diff --stat` boş.

### b) Düzeltme sonrası (fix branch) — aynı spec
```
[NG-440] GUEST_PARTNER GET /tr/ajans -> 403
[NG-440] GUEST_PARTNER GET /api/agency/reports/ng440-agency-report-e2e?format=csv -> 403 {"error":"Forbidden","code":"FORBIDDEN_ROLE"}
[NG-440] MEMBER GET /tr/ajans -> 200
[NG-440] MEMBER GET /api/agency/reports/ng440-agency-report-e2e -> 200
  2 passed (10.9s)
```
(Ekran görüntüsü önceki oturumdan `test-results/ng440-guest-ajans.png`; worktree içinde, commit'e girmez. Bu oturumda ayrıca alınmadı.)

### c) Birim testleri — `npx vitest run tests/page-role-gate.test.ts "src/app/[locale]/(app)/ajans/actions.test.ts" tests/cobrand-shell-door.test.ts`
```
 ✓ src/app/[locale]/(app)/ajans/actions.test.ts (6 tests)
 ✓ tests/cobrand-shell-door.test.ts (10 tests)
 ✓ tests/page-role-gate.test.ts (304 tests)
 Test Files  3 passed (3)
      Tests  320 passed (320)
```
Not: önceki rapor "üç dosya 304/304" yazmıştı; doğrusu üç dosyada toplam 320, `page-role-gate` tek başına 304.

### d) Mutant — `page.tsx` `requireTenantPageRole(…'agency_read')` → `requireTenantPage(locale)` ve route'taki `can(…'agency_read')` bloğu silindi
```
 src/app/[locale]/(app)/ajans/page.tsx    | 2 +-
 src/app/api/agency/reports/[id]/route.ts | 3 ---
 × ajans/page.tsx names its door and no longer calls the plain tenant lookup
 × no call or DB token runs before the agency_read door in the panel body
 × GUEST_PARTNER gets 403 before any tenant read
 Test Files  1 failed (1)
      Tests  3 failed | 301 passed (304)
```
Kodlar geri yüklendi:
```
== RESTORED diff (bos olmali) ==
== RESTORED run ==
 Test Files  1 passed (1)
      Tests  304 passed (304)
```

### e) Lint ve typecheck
```
== lint ==  exit=0   $ eslint
== typecheck ==  exit=0   $ tsc --noEmit
```

### f) Role enum (dev şeması)
```
enum Role {
  TENANT_OWNER
  TENANT_ADMIN
  PIPELINE_MANAGER
  WRITER
  MEMBER
  GUEST_PARTNER
}
```
EXPERT bu enum'da yok. `asRole('EXPERT')` null döner ve `can` reddeder; bu yolun birim testi var, canlı EXPERT koşusu yok.

### g) `pnpm gate`
Bu oturumda tam gate yeniden koşulmadı (süre ve gate kilidi nedeniyle; kilit paylaşımlı). Önceki oturumun kaydı: commit öncesi deneme kilit/kirli ağaç yüzünden düştü; pre-push'ta ilk denemede `tests/jobs-enqueue-force.live.test.ts` DB adı koruması (`ng440` → `fabrika_test_ng440` ile düzeltildi) yüzünden kırıldı; üçüncü pre-push denemesi geçti ve push tamamlandı. Bu, pre-push kancasının kaydı; bu oturumun doğrudan çıktısı değildir.

### h) PR #518 check durumu — `gh pr checks 518` (bu oturum)
```
e2e (1)        pass     15m48s
e2e (2)        pass     20m21s
e2e (3)        pass     18m0s
e2e (heavy)    pass     6m20s
e2e (4)        pending  0
build-and-test pass     6m39s
cordis-worker  pass     55s
i18n-audit     pass     38s
lighthouse-a11y pass    1m58s
```
Önceki rapordaki "tüm kontroller yeşil" ifadesi artık doğru değil: `e2e (4)` henüz bitmedi. `e2e-gate` satırı bu oturumda görünmedi.

## Değişen dosyalar (branch `task/ng-440`, 9 dosya, düzeltme commit'i `4b140b8d`)

- `src/lib/rbac.ts` — `agency_read` eylemi; TENANT_OWNER, TENANT_ADMIN, PIPELINE_MANAGER, WRITER, MEMBER'da var; GUEST_PARTNER'da yok
- `src/app/[locale]/(app)/ajans/page.tsx` — `requireTenantPageRole(locale, 'agency_read')`
- `src/app/api/agency/reports/[id]/route.ts` — `can(asRole(role), 'agency_read')` kapısı; 403 `FORBIDDEN_ROLE`
- `src/app/[locale]/(app)/ajans/actions.ts` — `listInviteCodes()` kapısı
- `src/lib/agency/actions.ts` — `listAgencyInviteCodesAction()` kapısı
- `src/app/[locale]/(app)/ajans/actions.test.ts` — birim testleri
- `tests/page-role-gate.test.ts` — sayfa ve API kapı testleri
- `tests/e2e/agency-role-gate.spec.ts` (yeni) — canlı GUEST 403 / MEMBER 200
- `docs/agent-results/NG-440-sec-gnd.md` — bu rapor

Bu oturumda kod değişmedi (mutant ve pre-fix denemeleri sonunda geri yüklendi, `git diff` boş).

## Riskler

- **`e2e (4)` pending:** PR CI tam yeşil değil; merge öncesi bitmesi gerekir.
- **Tam gate bu oturumda yeniden koşulmadı:** pre-push kaydı var, ama bu oturumun `pnpm gate` çıktısı yok.
- **EXPERT canlı test edilmedi:** Role enum'unda yok; yalnız birim düzeyinde red test edildi. NG-61 (PR #512) ile birleşince yeniden bakılmalı.
- **Kapsam dışı:** NG-61 B2 (rol tablosu tam küme) ve B3 (EXPERT davetinde koltuk kontrolü).
- **AST kapı taraması** yalnız `ajans/page.tsx` için; `[workspace]` altı PAGE_DOORS tabloları değişmedi.
- **Sonuç dosyası yolu:** kart ve brif `D:\agentdesk/docs/agent-results/NG-440-sec-gnd.md` diyor; sistem talimatı ve mevcut dosya repo içi `docs/agent-results/` yolunu kullanıyor. Repo içi yol kullanıldı.

## Açık sorular

- Yok. (Kapıların davranışı ve kanıtı yukarıdaki çıktılarla tamam; EXPERT'in canlı yolu NG-61 birleşince ayrı iş.)

## Sonraki adım

1. `e2e (4)` bitince `gh pr checks 518` ile yeniden bak; yeşilse kartı `review` durumuna al.
2. İnsan incelemesi (PR #518). **Merge edilmeyecek**; karar insana ait.
3. İsteğe bağlı: `pnpm gate`'i tek seferlik, gate kilidi boşken yeniden koş ve çıktısını bu rapora ekle.

## Platform beyanı

Windows 11 ana makine; e2e, birim testleri, mutant, lint ve typecheck WSL Ubuntu-24.04 worktree'sinde (`sec-gnd-ng440`) koştu. Kodun platforma bağlı bir yolu yok (sunucu tarafı HTTP kapısı); macOS ve Linux yerel koşusu yapılmadı, davranışın aynı olması beklenir ama doğrulanmadı.
