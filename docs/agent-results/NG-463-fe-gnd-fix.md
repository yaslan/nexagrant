---
tip: fix
hüküm: ONAY
platform: Linux (WSL2 Ubuntu 24.04, headless Chromium). mac ve Windows yerel tarayıcıda ayrıca koşulmadı; değişiklik istemci render mantığı ve platformdan bağımsız, ama bu beyan kanıtlanmış değil.
ajan: fe-gnd
görev: TASK-MXCEPK6UYG62Q (NG-463#fix)
dal: task/ng-463
---

# NG-463#fix — Başvuru aşamaları tekrarı, "2 Aşamalı" etiketi, program kodu

## Ne yapıldı

- **Tekrarlı tarihler tekilleştirildi.** SEDIA `budgetTopicActionMap` her eylem için aynı son tarihi döndürüyor; eskiden 24 kayıt 24 satır basıyordu. Artık `dedupeDeadlineStages` (yeni `src/lib/call-deadline-stages.ts`) hem adapter (`src/lib/adapters/sedia.ts`) hem UI (`src/app/[locale]/(app)/[workspace]/calls/page.tsx`) tarafından kullanılıyor. Aynı an tek satır; geçersiz tarih atılır; aşama numarası kronolojik 1..n yeniden verilir.
- **Etiket tek satırda:** tek aşama varsa satır "Son başvuru" (`tr.callsPage.finalDeadline`), birden çok gerçek aşama varsa "1. aşama / 2. aşama" (`stageNumber`).
- **"2 Aşamalı" yalnız deadlineModel'den.** Adapter'da `isTwoStage` artık "tarih sayısı > 1" kuralıyla atanmıyor; yalnız `meta` ve `budgetTopicActionMap[].deadlineModel` üzerinden geliyor. Liste rozeti (`call.isTwoStage && t('twoStage')`) değişmedi.
- **Program adı:** pencerede ham `43108390` yerine `FRAMEWORK_PROGRAMMES` eşlemesinden "Ufuk Avrupa (Horizon Europe)" (`tr.callsPage.framework.horizon`). Eşlemesi olmayan kod ham kod olarak kalır.
- Kapsam dışı bırakıldı: portal aşama adımları, hatırlatmalar, yeni özellik.

## Kanıt (ham çıktı)

### Kırmızı

1. Birim (önceki oturumda): origin/dev `sedia.ts` ile `tests/sedia-deadline-stages.test.ts` içinde 4 test kırmızı (24 tekrarlı tarih → 24 aşama; tek deadlineModel'de isTwoStage yanlış, vb.).
2. E2E, origin/dev sayfa kodu ile (`tmp` kopya spec, `calls/page.tsx` geçici olarak origin/dev sürümüne alındı, koşudan sonra geri yüklendi, `RESTORED`):

```
Error: expect(locator).toHaveCount(expected) failed

Locator:  getByTestId('topic-deadline-stages').locator(':scope > div')
Expected: 1
Received: 0
Timeout:  10000ms
```

Not: bu kırmızı tekrarı değil, eksik test kancasını (`data-testid="topic-deadline-stages"`) gösterir. Tekrar kanıtı birinci maddedeki birim kırmızısıdır.

### Yeşil

E2E (`tests/e2e/calls-deadline-stages.spec.ts`, 24 aynı tarih, `isTwoStage:false`, `frameworkProgramme:'43108390'`):

```
  ✓  1 [chromium] › tests/e2e/calls-deadline-stages.spec.ts:43:7 › NG-463 — call detail deadline stages › one date repeated 24 times shows one "Son başvuru" row, the programme name, and no two-stage label (2.6s)
  1 passed (8.0s)
E2E=0
```

Birim (hedefli):

```
 Test Files  2 passed (2)
      Tests  22 passed (22)
```

### Statik kontroller

| Komut | Sonuç |
|---|---|
| `pnpm typecheck` (tsc --noEmit) | `TYPECHECK=0` |
| `pnpm lint` | `LINT=0` |
| `pnpm i18n:check` | `I18N=0` — "both catalogs agree, every key used in src/ resolves" |
| `pnpm rls:check` | `EXIT=0` |
| `pnpm rls:bypass-check` | `SUCCESS: no new tenant bypass. 0 call site(s) allowed with a recorded reason, 76 on the sanctioned cross-tenant path, 0 still owed.` |
| `pnpm rls:verify -- --require-db` | `74 kiracıya özel tabloda politika yerinde ve izolasyon fabrika_app rolüyle GERÇEKTEN ölçüldü` |
| `pnpm db:rls-role` | `EXIT=0` |
| `pnpm alerts:check` | `Öksüz alarm yok` |

### Tam vitest (`pnpm test`, izole DB `fabrika_test_ng463`'ten önce koşuldu)

```
Test Files  2 failed | 705 passed | 4 skipped (711)
      Tests  1 failed | 10070 passed | 81 skipped (10152)
```

İki başarısızlık, ikisi de ortam kaynaklı; kod değişikliğiyle ilgisi yok:

- `tests/jobs-enqueue-force.live.test.ts`: guard şu hatayı verdi: `refusing to write on database "ng463"... Point DATABASE_URL at fabrika_test or fabrika_test_ng<number>`. Veritabanı adı `fabrika_test_ng463` olarak yeniden kuruldu (`pnpm db:setup`, DBSETUP=0). Yeniden koşu: `Tests 5 passed (5)`, `LIVE_EXIT=0`.
- `tests/core-bare-guard.test.ts` (1 test: linked-worktree commit refusal): bu worktree'nin git metadata'sı elle kuruldu (bkz. Riskler). Aynı dosya ana checkout `FONBRIDGE-dev`'de koşuldu: `Tests 4 passed (4)`, `CB_EXIT=0`.

### Ekran kanıtı

- Sonuç: `docs/agent-results/NG-463-fix/tr-detail-single-deadline.png`. Pencerede "Program: Ufuk Avrupa (Horizon Europe)", "Son Başvuru Tarihi" tek satır, "BAŞVURU AŞAMALARI" altında tek satır "Son başvuru", "2 Aşamalı" etiketi yok.
- Önce görüntüsü: alınamadı. Eski koddaki koşuda, ekran görüntüsü adımından önce `toHaveCount` assertion'ı patladı; kırmızı kanıt yukarıdaki assertion çıktısıdır.

## Değişen dosyalar

- `src/lib/call-deadline-stages.ts` (yeni)
- `src/lib/adapters/sedia.ts`
- `src/app/[locale]/(app)/[workspace]/calls/page.tsx`
- `messages/tr.json`, `messages/en.json` (`finalDeadline`, `stageNumber` güncellendi)
- `tests/sedia-deadline-stages.test.ts` (yeni)
- `tests/e2e/calls-deadline-stages.spec.ts` (yeni)
- `docs/agent-results/NG-463-fix/tr-detail-single-deadline.png` (yeni)
- `docs/agent-results/NG-463-fe-gnd-fix.md` (bu rapor)

## Riskler

1. **Mevcut DB kayıtları:** `isTwoStage` ve `deadlines` değerleri eski kuralla yazılmış olabilir. Düzeltme yalnız yeni senkron sonrası geçerli: `pnpm jobs:k1` ile yeniden senkron gerekir. Canlıya dokunulmadı.
2. **SEDIA tarih formatı:** `budgetOverview` tarih biçimi (düz tarih mi, `T` içeren mi) canlı veriyle doğrulanmadı. Test verisi düz tarih (`2027-09-23`) kullanıyor; `T` içeren değerde saat korunur (17:00Z), bu da test edilmedi.
3. **Bilinmeyen program kodları:** `FRAMEWORK_PROGRAMMES` dışındaki kodlar ham kod olarak görünür.
4. **Worktree ortamı:** `/home/aslan/alan/FONBRIDGE-ng463` git worktree'si Windows/WSL yol sorunları nedeniyle `.git/worktrees/` metadata'sı elle oluşturularak kuruldu. Bu yüzden `core-bare-guard` yalnız bu worktree'de düşüyor. Ayrıca e2e koşusu `docs/agent-results` altına ekran görüntüleri yazdı; bunlar kaynak değişikliği değildir ve commit'e alınmadı (geri alındı).
5. **Mod farkları:** `.claude/skills/*`, `.gemini/*`, `.qwen/*`, `deploy/*`, `githooks/*`, `scripts/*` dosyalarında yalnız dosya modu (`100755`→`100644`) farkı var; içerik değişikliği yok. Commit'e dahil edilmedi.

## Açık sorular

- Tam `pnpm gate` (e2e paketinin tamamı dahil) koşulmadı: makine diğer ajanların gate/e2e koşularıyla yoğundu ve tam e2e paketi tamamlanamadan durduruldu. Koşulan: yeni e2e spec (1/1 geçti), yukarıdaki statik kontroller, gate alt-kontrolleri ve tam vitest.
- Canlı verideki kayıtların yeniden senkron edilip edilmeyeceği (`pnpm jobs:k1`) kararı lidere ait.

## Sonraki adım

- PR (base `dev`) açıldı; birleştirme istendi. Birleştirmeden önce tam `pnpm gate` CI'da (ya da izole makinede) bir kez koşulmalı.
- Canlı DB'de `isTwoStage` ve `deadlines` yeniden senkron edilmeli.

## Definition of Done

- [x] Tekrarlı tarih tek satır (birim + e2e yeşil)
- [x] "2 Aşamalı" yalnız deadlineModel'den (birim yeşil; origin/dev'de kırmızı)
- [x] Program adı ham kod yerine (e2e yeşil, ekran kanıtı)
- [x] Ekran kanıtı (sonra) — önce görüntüsü yok, kırmızı assertion çıktısı var
- [x] typecheck, lint, i18n:check temiz
- [x] rls:check, rls:bypass-check, rls:verify --require-db, db:rls-role, alerts:check temiz
- [ ] Tam `pnpm gate` koşulmadı
- [x] Platform beyanı: Linux (WSL2 Ubuntu 24.04, headless Chromium); mac/Windows yerel tarayıcı koşulmadı
