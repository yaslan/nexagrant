# NG-440 — Ajans paneli ve rapor indirme rol kapısı (sec-gnd)

**Hüküm:** Açık canlı olarak üretildi ve kapatıldı. GUEST_PARTNER artık `/ajans` ve `/api/agency/reports/[id]` için 403 alıyor; MEMBER ve üstü 200 alıyor. Tam `pnpm gate` bu oturumda henüz GEÇMEDİ (aşağıda neden var); PR draft olarak açılacak, CI ve gate sonucu beklenecek.

## Ne yapıldı

1. **Açığı canlı yeniden üretme (düzeltme öncesi).** İzole worktree (`task/ng-440`, tabanı `origin/dev` 0f50d7c6), izole Postgres (5581) ve `pnpm db:setup`. GUEST_PARTNER ile:
   - `GET /tr/ajans` → 200 (ajans paneli açıldı).
   - `GET /api/agency/reports/ng440-agency-report-e2e?format=csv` → 200, gövdede dönem, tablo, grup, adım, değer satırları (ham).
2. **Kapı (`can()` arkasına alma).** `src/lib/rbac.ts`'e yeni eylem `agency_read` eklendi; TENANT_OWNER, TENANT_ADMIN, PIPELINE_MANAGER, WRITER, MEMBER'a verildi, GUEST_PARTNER'a verilmedi.
   - **rbac.ts gerekçesi:** mevcut eylemler anlamca uymuyor (`view_proposal` GUEST'te yok ama proposal'a bağlı; `view_tenant_branding` ajans verisi değil). MEMBER+ için ayrı, en dar eylem seçildi.
3. **Uygulama noktaları:**
   - `src/app/[locale]/(app)/ajans/page.tsx`: `requireTenantPageRole(locale, 'agency_read')` (önce kapı, sonra `isAgencyTenant`).
   - `src/app/api/agency/reports/[id]/route.ts`: `can(asRole(role), 'agency_read')` kapısı, ilk tenant okumasından önce; refusal `{error:'Forbidden', code:'FORBIDDEN_ROLE'}` 403.
   - `src/app/[locale]/(app)/ajans/actions.ts` `listInviteCodes()` ve `src/lib/agency/actions.ts` `listAgencyInviteCodesAction()`: davet kodu listesi de aynı kapıyla korundu (ikinci okuma yolu; rapor değil ama aynı ajans verisi).
4. **EXPERT.** `asRole('EXPERT')` null döner ve `can` reddeder; EXPERT rolü dev'de yok, kendisi test edilmedi, yalnız reddi test edildi. PR #512 ve `task/ng-61`'e dokunulmadı.

## Kanıt (ham çıktı)

**Düzeltme öncesi (GUEST_PARTNER, e2e ilk koşu):** test "1 failed" — GUEST testi beklenen 403'ü alamadı:
```
[NG-440] GUEST_PARTNER GET /tr/ajans -> 200
[NG-440] GUEST_PARTNER GET /api/agency/reports/ng440-agency-report-e2e?format=csv -> 200 ﻿Dönem,Tablo,Grup,Adım,Değer 2026-11,Tüm kurumlar,...
```

**Düzeltme sonrası (aynı canlı çağrılar, `scratchpad/ng440-e2e.sh after`):**
```
[NG-440] GUEST_PARTNER GET /tr/ajans -> 403
[NG-440] GUEST_PARTNER GET /api/agency/reports/ng440-agency-report-e2e?format=csv -> 403 {"error":"Forbidden","code":"FORBIDDEN_ROLE"}
[NG-440] MEMBER GET /tr/ajans -> 200
[NG-440] MEMBER GET /api/agency/reports/ng440-agency-report-e2e -> 200
  2 passed (12.2s)
```
Ekran görüntüsü (GUEST, düzeltme sonrası): `test-results/ng440-guest-ajans.png` (worktree içinde, commit'e girmez).

**Birim testleri (vitest, üç dosya):** `tests/page-role-gate.test.ts`, `src/app/[locale]/(app)/ajans/actions.test.ts`, `tests/cobrand-shell-door.test.ts` → **304 / 304 geçti**. Eklenenler: ajans sayfası için AST kapı taraması; `agency_read` tüm Role enum'unda (yalnız GUEST_PARTNER red); EXPERT ve null rol red; rapor API'si her rol için (GUEST 403 + `withTenant` çağrılmadı, diğerleri 200).

**Mutant (kanıt, kapı testleri gerçekten bağlı mı):** sayfa `requireTenantPageRole` ve rapor route'undaki `can(...)` kaldırıldığında:
```
FAIL tests/page-role-gate.test.ts > NG-440 ... ajans/page.tsx names its door and no longer calls the plain tenant lookup
FAIL ... no call or DB token runs before the agency_read door in the panel body
FAIL ... GUEST_PARTNER gets 403 before any tenant read
Test Files 1 failed (1)
```
Kapılar geri konunca: `Tests 304 passed (304)`.

**Lint ve typecheck:** `pnpm lint` → çıkış 0 (`$ eslint`); `pnpm typecheck` → çıkış 0 (`$ tsc --noEmit`).

**Tam gate (`E2E_PORT=5623 pnpm gate`) — GEÇMEDİ, henüz koşmadı:**
```
tam gate: çalışma ağacı kirli
⏳ Gate sırası: #1 (önünde 0 iş). Kilit meşgul: .../coe-gnd-ng433 [task/ng-433] — pnpm run gate:core ...
[ELIFECYCLE] Command failed.
```
İki neden: (a) gate kirli ağaçta başlamıyor (commit'lenmemiş değişiklikler ve aşağıdaki mod farkı); (b) makine çapı gate kilidi başka bir oturumun (`coe-gnd-ng433`) gate'indeydi, bekleme ~28 dk'ydi ve 1800 sn bekleme süresi dolunca düştü. Kilit başka oturuma aittir, zorla kaldırılmadı.

## Değişen dosyalar

- `src/lib/rbac.ts` — `agency_read` eylemi ve 5 rol listesi (GUEST_PARTNER hariç)
- `src/app/[locale]/(app)/ajans/page.tsx` — `requireTenantPageRole(locale, 'agency_read')`
- `src/app/api/agency/reports/[id]/route.ts` — `can(..., 'agency_read')` kapısı, 403 FORBIDDEN_ROLE
- `src/app/[locale]/(app)/ajans/actions.ts` — `listInviteCodes()` kapısı
- `src/lib/agency/actions.ts` — `listAgencyInviteCodesAction()` kapısı
- `src/app/[locale]/(app)/ajans/actions.test.ts` — rol mock'u (`TENANT_MEMBER` sahte rol kaldırıldı, enum'da yoktu), GUEST/EXPERT red testleri
- `tests/page-role-gate.test.ts` — ajans kapı testleri, rapor API testleri
- `tests/e2e/agency-role-gate.spec.ts` (yeni) — canlı GUEST 403 / MEMBER 200
- `docs/agent-results/NG-440-sec-gnd.md` (bu dosya)

Commit'e girmeyen, bilerek bırakılan: `tests/seed-st6-backup-restore.test.ts` dosyasının yalnız çalıştırma biti (100755 → 100644); bu iş onu değiştirmedi.

## Riskler

- **EXPERT rolü dev'de yok.** Yalnız reddi test edildi; EXPERT'in davet ve oturum yolu bu işin kapsamı dışında.
- **NG-61 B2 (rol tablosu tam küme testi) ve B3 (koltuk kontrolü EXPERT davetinde)** kapsam dışı; `agency_read` tam küme testi yalnız mevcut Role enum'u üzerinden yapıldı.
- **Ajans sayfası tarama kapsamı:** AST taraması yalnız `ajans/page.tsx` için; `[workspace]` altındaki PAGE_DOORS tabloları değişmedi.
- **Sonuç dosyası yolu çelişkisi:** brif `D:\agentdesk/docs/agent-results/NG-440-sec-gnd.md` diyordu, sistem talimatı repo içi yolu istiyordu. Repo içi yol kullanıldı.
- **Gate kanıtı eksik:** tam gate geçmeden bu iş "bitti" sayılmaz.

## Açık sorular

- Gate kilidini tutan `coe-gnd-ng433` oturumu bitince gate'in yeniden koşması onaylanacak mı? Bu oturum kilidi zorla kaldırmadı.

## Sonraki adım

1. Değişen dosyaları commit'le (`git commit -- <yollar>`), seed dosyasının mod farkını dışarıda bırak.
2. `E2E_PORT=5623 git push -u origin task/ng-440` (pre-push tam gate koşar; `--no-verify` yok).
3. Draft PR (base `dev`), CI yeşil olunca bırak; **merge etme**.

## Platform beyanı

Windows 11 ana makine; gate, e2e ve birim testleri WSL Ubuntu-24.04 worktree'sinde koştu.
