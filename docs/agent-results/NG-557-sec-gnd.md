---
görev: TASK-MXKK2HY2FALWF
kod: NG-557
ajan: sec-gnd
hüküm: Düzeltildi ve kanıtlı (kapı yokken test kırmızı, kapı varken yeşil, mutasyonda kırmızı); lint, typecheck ve tam test temiz. Push gate'i ve dev'e taslak PR push sonrası sohbette/kartta bildirilecek.
tip: fix (güvenlik / modül kapısı, NG-555 Ö-6 devamı)
platform: Windows 11 ana makine; koşum WSL2 Ubuntu-24.04 (Linux) üzerinde. mac: koşulamadı (erişim yok). Kod yolu platforma bağlı değil (saf TS + Postgres).
---

# NG-557 — M8 takip adımları: modül kapalı kiracıda dursun, açılınca devam etsin

Kaynak: NG-555 raporu Ö-6 (`docs/agent-results/NG-555-sec-gnd.md`). Patron kararı K-0022 = A.
Dal: `task/ng-557`, `origin/dev` (f566382d) üzerinden. NG-555 dalına ekleme yapılmadı.
Worktree: `/home/aslan/alan/.agentspace/worktrees/nexagrant/sec-gnd-ng557`. İzole DB: `fabrika_test_ng557` (konteyner `ng557-pg`, `127.0.0.1:5571`).

## Ne yapıldı

**Sorun.** `runOutreachSteps` (`src/lib/jobs/tasks/m8-outreach-steps.ts`) tüm canlı kiracıları dolaşıp `runTenantOutreachSteps`'i çağırıyordu. `ModuleState` hiç okunmuyordu: M8 kapalı bir kiracının PENDING takip adımları taslağa dönüşüyor, `autoSend` açıkken gönderim fonksiyonu çağrılıyordu.

**Düzeltme.**
1. Kiracı başına kapı: `checkModuleAccessForTenant(tenantId, 'M8', JOB_VIEWER)` (`src/lib/modules/tenant-access.ts`). Mantık kopyalanmadı; `ModuleState` + plan kararı tek fonksiyonda (`decideModuleAccess`). Erişim yoksa kiracı `continue` ile atlanır; `runTenant` (ve dolayısıyla hiçbir okuma/yazma/gönderim) çağrılmaz.
2. Bekleyen adımlar silinmez, iptal edilmez, durumları değişmez. M8 açılınca bir sonraki koşuda `planOutreachSeries` normal akışıyla işlenir.
3. Atlanan kiracı sayısı sonuca eklendi: `tenantsSkipped` (hem `OutreachStepsResult` hem job'ın döndürdüğü özet).
4. Erişim kontrolü `try` bloğunun içinde: bir hata `tenantsFailed` olarak sayılır, diğer kiracıları durdurmaz.

**Viewer seçimi (karar, geri alınabilir).** Job bir kullanıcı oturumu olmadan koşar. `access.ts` oturum istediği için kullanılmadı; `MachineViewer` yalnız API anahtarı için tanımlı olduğundan sahte bir makine kimliği de verilmedi. Yerine `JOB_VIEWER = { role: 'SYSTEM', isPlatformAdmin: false }`: yalnız tenant-geneli `ON` açıktır. `PILOT` (yönetici kitlesi) ve `DEV` job için kapalıdır. Bkz. Açık sorular.

**Testler.**
- Yeni: `tests/m8-outreach-module-gate.live.test.ts` (canlı, `fabrika_app` RLS rolü, gerçek DB).
- Güncellendi: `tests/outreach-schedule.live.test.ts` — fikstür kiracılarına `Subscription(pro)` + `ModuleState M8 ON` eklendi, teardown'a iki silme eklendi. Aksi halde yeni kapı bu mevcut canlı testleri "kapalı" sayıp bozardı (10/10 geçiyor).
- `tests/e2e/ng524-fix1-consortium-too-long.spec.ts` zaten M8 `ON` + `pro` kuruyor; değişiklik gerektirmedi.

## Kanıt (ham çıktı)

### Kırmızı — kapı yokken (`/home/aslan/ng557-red.log`)
```
 × M8 OFF: the run leaves every step exactly as it was, drafts and sends nothing, and counts the tenant as skipped 63ms
 × M8 ON again: the next run works the pending steps from where they stood 14ms
AssertionError: expected "vi.fn()" to not be called at all, but actually been called 1 times
  Array [ { "day": 5, "id": "cmxkk9exe0006x8fspkb7kuxb", "organizationId": "ng557-mxkk9emd-org", "seatId": "cmxkk9ex60004x8fsv6kt9fgu" } ]
 Test Files  1 failed (1)
      Tests  2 failed (2)
VITEST_EXIT=1
```
Yorum: M8 kapalıyken gönderim fonksiyonu gün-5 adımı için çağrılıyor (sızıntı kanıtı).

### Yeşil — düzeltme ile (`/home/aslan/ng557-green.log`)
```
 ✓ tests/m8-outreach-module-gate.live.test.ts (2 tests) 224ms
 Test Files  1 passed (1)
      Tests  2 passed (2)
VITEST_EXIT=0
```

### Mutasyon — kapı kaldırılınca (`if (false && !access.allowed)`) (`/home/aslan/ng557-mutant.log`)
```
 × M8 OFF: ... counts the tenant as skipped 50ms
 × M8 ON again: ... from where they stood 13ms
 Test Files  1 failed (1)
      Tests  2 failed (2)
VITEST_EXIT=1
```
Mutasyon geri alındı; son koşumlar gerçek koda göre.

### Lint, typecheck, tam test (`/home/aslan/ng557-lint.log`, `ng557-typecheck.log`, `ng557-test-all.log`)
```
$ eslint            → LINT_EXIT=0
$ tsc --noEmit      → TYPECHECK_EXIT=0
 Test Files  797 passed | 4 skipped (801)
      Tests  11054 passed | 76 skipped (11130)
 ✓ tests/outreach-schedule.live.test.ts (10 tests)
 ✓ tests/m8-outreach-module-gate.live.test.ts (2 tests)
TEST_EXIT=0
```
Atlanan 76 test / 4 dosya: bu koşumda hata yok; atlama nedenleri tek tek doğrulanmadı.

### DB kurulumu
`pnpm db:setup` çıkış 0 (`fabrika_test_ng557`, `ng557-pg`). Not: aşağıdaki "Riskler" bölümündeki worktree çalıştırma biti sorunu nedeniyle ilk koşum yarıda kalmış, ikinci koşum tamamlanmıştır.

## Değişen dosyalar
- `src/lib/jobs/tasks/m8-outreach-steps.ts` — kapı, `tenantsSkipped`, `JOB_VIEWER`, `moduleAccess` opsiyonu (test enjeksiyonu için; varsayılan `checkModuleAccessForTenant`).
- `tests/m8-outreach-module-gate.live.test.ts` — yeni canlı test (2 test).
- `tests/outreach-schedule.live.test.ts` — M8 ON + plan fikstürü ve teardown.
- `docs/agent-results/NG-557-sec-gnd.md` — bu rapor.

`git status` içinde `.claude/skills/*`, `.gemini/skills/*`, `.qwen/skills/*` "T" (tip değişikliği) olarak görünüyor; bunlar Windows checkout'un symlink farkı, bu işin parçası değil ve commit'e alınmadı.

## Riskler
- **PILOT tenant'lar.** Job artık yalnız `ON` kiracılarda koşar. Bir kiracının M8'i `PILOT` ise (yönetici önizlemesi) takip taslakları durur. Bu, "kapalı kiracıda dursun" kararına en dar okuma; PILOT'u da açmak tek satırlık değişiklik (`JOB_VIEWER` yerine PILOT_ROLES'ten biri) ama bu bir ürün kararı.
- **Sessiz kayıp yok, ama gecikme var.** Kapalı kiracının adımları vadesi geçmiş kalır. M8 açıldığında `planOutreachSeries` vadesi geçen adımları yalnız en son vadeli olanla işler (diğerleri MISSED olur). Bu, mevcut "geç koşu iki hatırlatmayı birden atmasın" kuralının aynısıdır; yeni bir davranış değil.
- **Ek sorgu.** Her kiracı için bir `moduleState` + `subscription` okuması eklendi (kiracı sayısı × 2). Kiracı başına tek okuma; toplu okuma yapılmadı.
- **Platform.** Job kodu platforma bağlı değil. Yalnız Linux/WSL'de koşuldu; mac'te koşulamadı (erişim yok).

## Açık sorular
1. **PILOT kiracılar job için açık mı kapalı mı?** Varsayılan: kapalı (yalnız ON). Patron kararı gerekirse `JOB_VIEWER` değişir.
2. **Worktree çalıştırma biti.** `git ls-files` 100755 diyor, WSL dosyaları 644. Worktree Windows git'iyle açıldığı için bit uygulanmamış; `chmod +x scripts/*.sh` ile düzeltildi (commit'e girmiyor). Bu, Windows'ta açılan tüm worktree'lerde tekrar olabilir.

## Sonraki adım
- Push: `git push -u origin task/ng-557` (pre-push tam gate, `E2E_PORT=3157`, veritabanı `127.0.0.1:5571/fabrika_test_ng557`). Timeout'suz, `setsid nohup` ile başlatılır; `PUSH_EXIT` log'a yazılır.
- Push yeşilse `git ls-remote` ile doğrula ve dev'e TASLAK PR aç. Merge etme.
- Dev PR'ında `runOutreachSteps` çağıranların (`tests/e2e/ng524...`) gate'den etkilenmediği e2e ile doğrulanmalı (push gate'i bunu kapsar).
