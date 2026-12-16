---
görev: NG-540 · TASK-MXJ775YK77HWB — NG-19 takip O-7: markOutreachStepSentAction M8 modül ve plan kapısı
kod: NG-540
ajan: fe-gnd
motor: Claude Code (Haiku 5.5)
tip: fix (bug) + test
okur: lider
hüküm: TAMAM — kapı eklendi, yerelde yeşil. Push ve PR yok (lider dalı sırayla taşıyacak).
platform: Linux (WSL Ubuntu-24.04). Windows ve macOS koşulamadı: değişiklik web server action'ı, platforma bağlı yol/süreç/ikili kodu içermiyor; Windows ve macOS'ta davranış aynı beklenir.
sürüm: task/ng-540 @ 376e231f (taban: task/ng-538 @ 1783d3be)
tarih: 2026-12-11
---

# NG-540 — "Gönderdim" aksiyonuna M8 modül ve plan kapısı

**Ajan:** FE--NG (fe-gnd) · **Tip:** fix (bug) + test · **Sprint:** NG-S1-FAZ3-ORTAK
**Kart:** TASK-MXJ775YK77HWB (NG-540) · **Dal:** `task/ng-540` · **Worktree:** `~/alan/FONBRIDGE-ng540` (WSL)
**Commit:** `376e231f fix(m8): gate outreach mark-sent on M8 module and plan (NG-540)`
**Taban:** `task/ng-538` (`1783d3be`, NG-538 commit'lenmişti: `860189d8` + `1783d3be`).

## Sorun

`markOutreachStepSentAction` (src/app/[locale]/(app)/[workspace]/pipeline/[id]/consortium/actions.ts) yalnız rol yetkisini (`can(asRole(role), 'send_first_message')`) kontrol ediyordu. M8 modülü kapalı (`OFF`) ya da planın dışında olan bir kiracıda da `DRAFTED → SENT` yazımı yapılabiliyordu. CLAUDE.md kural 3-4 buna izin vermez.

## Ne yapıldı

1. **Kapı (`actions.ts`):** rol kontrolünden hemen sonra, Zod girdi kontrolünden ve yazımdan önce `await assertModuleWrite('M8');` eklendi. Import: `import { assertModuleWrite } from '@/lib/modules/access';`.
2. **Neden `assertModuleWrite`:** bu bir yazım aksiyonu. `assertModuleWrite` = `assertModuleAccess` (durum + plan) + "plan modülü yalnız okunur veriyorsa reddet" (FO-41). Aynı kalıp M2 aksiyonlarında (`src/modules/m2/server/actions.ts`) kullanılıyor.
3. **Kullanılan mevcut yardımcılar (kopya yok):**
   - `assertModuleWrite` / `assertModuleAccess` → `src/lib/modules/access.ts`
   - karar: `decideModuleAccess` → `src/lib/modules/tenant-access.ts` (entitlement sonra status; durum makinesi `state-machine.ts`)
   - rol: `requireTenantAction` + `can` (`src/lib/rbac.ts`), mevcut `ForbiddenRoleError`
   - hata metni: mevcut `MODULE_UNAVAILABLE_DIGEST` (`src/lib/module-unavailable.ts`) → `useActionErrorText` → `Common.moduleUnavailable` (TR/EN, zaten vardı)
   - `requireModule` yalnız client hook'udur (`src/lib/modules/hooks.tsx`); server action için kullanılmadı, kullanılması da doğru değildi.
4. **i18n:** yeni anahtar eklenmedi. Reddin metni mevcut `Common.moduleUnavailable` anahtarından gelir (TR: "Bu modül çalışma alanınızda şu an kullanılamıyor (kapalı ya da planınızın dışında); hiçbir şey kaydedilmedi…", EN karşılığı `messages/en.json`).
5. **Testler (`mark-outreach-sent-action.test.ts`, 9 test):** gerçek aksiyon ve gerçek karar fonksiyonu çalışır; yalnız oturum (`@/lib/auth`), entitlement (`@/lib/billing`), `ModuleState` okuması (`withTenant`) ve satır yazıcısı taklit edilir (`module-plan-gate.test.ts` ile aynı kalıp).
   - M8 `OFF` → `ModuleAccessError`, `reason: MODULE_OFF`, digest `MODULE_ACCESS_DENIED`, yazım yok
   - M8 `ON`, plan dışı → `PLAN_UPGRADE_REQUIRED`, yazım yok
   - M8 `ON`, plan salt-okunur → `READ_ONLY_PLAN`, yazım yok
   - M8 `ON` + `TENANT_OWNER` / `TENANT_ADMIN` → `{ ok: true }`, satır yazıldı
   - `PIPELINE_MANAGER` / `WRITER` / `MEMBER` (M8 `ON`) → `ForbiddenRoleError` (mevcut FORBIDDEN_ROLE B-1), yazım yok
   - geçersiz step id → `outreachNotMarkable` (mevcut davranış)

## Kanıt (ham çıktı)

### Birim testi — yeşil

```
✓ src/app/[locale]/(app)/[workspace]/pipeline/[id]/consortium/mark-outreach-sent-action.test.ts (9 tests) 9ms
Test Files  1 passed (1)
     Tests  9 passed (9)
```

### Mutasyon — modül kapısı satırı kaldırılınca KIRMIZI

`assertModuleWrite('M8')` satırı geçici olarak silindi (yalnız import kaldı), testler koşuldu, sonra yedekten birebir geri yüklendi.

```
mutant: assertModuleWrite lines left = 1        (yalnız import satırı)
     × M8 switched off (OFF) → refused with MODULE_OFF, nothing written
     × M8 on but outside the plan → refused with PLAN_UPGRADE_REQUIRED, nothing written
     × M8 on and in the plan, but the plan grants it read only → refused with READ_ONLY_PLAN (a write)
FAIL … > M8 switched off (OFF) → refused with MODULE_OFF, nothing written
AssertionError: expected { ok: true } to be an instance of ModuleAccessError
FAIL … > M8 on but outside the plan → refused with PLAN_UPGRADE_REQUIRED, nothing written
AssertionError: expected { ok: true } to be an instance of ModuleAccessError
FAIL … > M8 on and in the plan, but the plan grants it read only → refused with READ_ONLY_PLAN (a write)
AssertionError: expected { ok: true } to be an instance of ModuleAccessError
      Tests  3 failed | 6 passed (9)
mutant vitest exit = 1
RESTORE-CMP-OK                                   (cmp: yedek ile actions.ts birebir aynı)
gate lines after restore = 1
```

Mutasyon çıktısı geri yüklendikten sonra `git diff` yalnız commit'teki değişikliği gösterir (commit öncesi `cmp` ile doğrulandı).

### Hedefli kapsam koşuları — yeşil

```
npx vitest run tests/server-action-rbac-guard.test.ts tests/server-action-rbac.test.ts \
  tests/modules/module-gate-coverage.test.ts tests/modules/module-plan-gate.test.ts \
  tests/pilot-expired-write-paths.test.tsx mark-outreach-sent-action consortium
 ✓ tests/server-action-rbac-guard.test.ts (65 tests)
 ✓ tests/server-action-rbac.test.ts (73 tests)
 ✓ tests/modules/module-gate-coverage.test.ts (1 test)
 ✓ tests/modules/module-plan-gate.test.ts (12 tests)
 ✓ tests/pilot-expired-write-paths.test.tsx (12 tests)
 ✓ …consortium/mark-outreach-sent-action.test.ts (9 tests)
 Test Files  19 passed (19)
      Tests  338 passed | 2 skipped (340)
```

Atlanan 2 test `consortium-find-candidates-pilot.live.test.ts` (canlı DB gerektiren) içindeki testlerdir; bu koşuda çalıştırılmadı.

### Lint, typecheck, i18n

```
pnpm lint        → $ eslint                          exit 0
pnpm typecheck   → $ tsc --noEmit                    exit 0
pnpm i18n:check  → ✅ i18n check passed: both catalogs agree, every key used in src/ resolves,
                   and no file gained hard-coded text.   exit 0
commit kancası   → ✓ Kapı temiz (staged kapsamı).
```

### NG-19 e2e (gerçek tarayıcı, Playwright chromium)

İzole DB: docker `ng540-pg` (pgvector:pg16, `127.0.0.1:55540`, DB `ng540`), `pnpm db:setup` → `db-setup: done (127.0.0.1:55540/ng540)`. Sunucu `E2E_PORT=3540`.

```
$ E2E_PORT=3540 pnpm exec playwright test tests/e2e/ng19-outreach-calendar.spec.ts
[1/4] … the calendar shows day 1 ready; "Gönderdim" marks it SENT and the line changes
[2/4] … (EN): the same calendar in English
[3/4] … (mobile 390px): the calendar stays readable and the mark is reachable
[4/4] … B-1: a PIPELINE_MANAGER sees the calendar but no "Gönderdim" button
  4 passed (15.0s)                                   e2e-exit=0
```

Not: e2e, yeni M8-kapalı senaryosunu kapsamıyor; M8-kapalı davranış birim testlerle kanıtlandı. Yeni bir e2e senaryosu eklenmedi (kart birim test istiyor, e2e yalnız hedefli koşu).

## Değişen dosyalar

- `src/app/[locale]/(app)/[workspace]/pipeline/[id]/consortium/actions.ts` (+3 satır: import, `await assertModuleWrite('M8');`, yorum)
- `src/app/[locale]/(app)/[workspace]/pipeline/[id]/consortium/mark-outreach-sent-action.test.ts` (9 test; önceki 3 test korundu, yeni 6 test eklendi)
- `docs/agent-results/NG-540-fe-gnd.md` (bu rapor)

## Riskler

- **Sıra:** modül kapısı rol kontrolünden SONRA. M8'i kapalı ve rolü `MEMBER` olan bir kullanıcı rol hatası görür (önceki davranışla aynı). Modül + rol aynı anda yanlışsa kullanıcıya tek neden gösterilir.
- **Salt-okunur plan:** `assertModuleWrite`, M8'i salt-okunur veren bir planda da yazımı kapatır (FO-41 kuralı). Katalog (`src/lib/billing/catalog.ts`) kontrol edildi: salt-okunur sınır yalnız M1'e veriliyor (`M1_LIMITED`); M8 hiçbir planda salt-okunur değil. Yani bu dal bugün M8 için ölü kod; yalnız ileride bir plan M8'i salt-okunur yaparsa devreye girer.
- **Gate:** `pnpm gate` elle koşulmadı (talimat). Hedefli koşular yukarıda; tam kapı pre-push kancasında (lider dalı taşırken) koşacak.

## Açık sorular

1. (Kapatıldı: M8 hiçbir planda salt-okunur değil; bkz. Riskler.) Yeni bir plan M8'i salt-okunur yaparsa "Gönderdim" o planda reddedilir; bu kasıtlı ve ürün kararı gerektirir.
2. Raporun iki yerde bulunması: görev metninde yol `docs/agent-results/NG-540-fe-gnd.md` (bu repo); harness notunda `D:\agentdesk/docs/agent-results/NG-540-fe-gnd.md`. Dosya iki yere de yazıldı, içeriği aynı.

## Hafıza / ritüel

Yeni kalıcı bilgi: NG-540 kapsamındaki kalıp (server action'da M2 örneğini izleyen `assertModuleWrite`, `requireModule`'un yalnız client hook olduğu) mevcut kodda zaten belgeli (`src/lib/modules/access.ts` açıklamaları); kayda yeni bir şey eklenmedi. Gotcha olarak: Windows'tan WSL worktree'ye yazarken `\\wsl.localhost\Ubuntu-24.04\home\aslan\…` yolu kullanılır; kabuk tırnaklarında `$`/`\x27` karışırsa betik dosyası yazıp `bash ~/betik.sh` ile koşmak güvenlidir (bu oturumda yaşandı).

## Sonraki adım

- Lider `task/ng-540` dalını (`376e231f` ve rapor commit'i) #592 birleşince sırayla dev'e taşıyıp push eder. PR açılmadı.
- Worktree `~/alan/FONBRIDGE-ng540` ve dal, birleşme sonrası temizlenecek (izole DB konteyneri `ng540-pg` kapatıldı).
