# NG-590 — Fırsat detay modalı: odak tuzağı, odak dönüşü, Esc

**Hüküm:** Tamam — detay modalında klavye odak sözleşmesi (açılışta odak, Tab/Shift+Tab sarmalama, Esc ile kapanış, odak dönüşü) eklendi ve gerçek tuşlarla e2e ile kanıtlandı. Eski kodda aynı testler 6/6 kırılıyor, yeni kodda geçiyor.

**Dal:** `task/ng-590` (base `origin/dev`, `533867c3`) · **Worktree:** `/home/aslan/alan/FONBRIDGE-worktrees/ng-590`

## Ne yapıldı

- Kartın tarifi kısmen eskimiş çıktı: detay modalında `role="dialog"`, `aria-modal="true"` ve `aria-labelledby` (başlık `id`'si `pipeline-modal-title-<id>`) **zaten vardı** (`board.tsx` ~1054–1056). Eksik olan üç davranış vardı: açılışta odak, Tab sarmalama, kapanışta odak dönüşü. Esc zaten pencere düzeyinde dinleniyordu ve çalışıyor; değiştirilmedi.
- **Native `<dialog>`'a geçilmedi** (kartın 2. adımı). Gerekçe: modal, kartın DOM'u içinde `fixed` bir `div` ve kart `draggable`. Native dialog'a geçiş yerleşim ve sürükleme davranışını değiştirirdi. Bu yüzden sözleşme elle kuruldu (kartın "geçilemezse elle kur" yolu).
- Odak yönetimi (`board.tsx`, `selectedOppId` yanında):
  - `selectedOppId` `null → id` geçişinde açan öğe (`document.activeElement`) kaydedilir; odak modalın ilk odaklanabilir öğesine (✕ kapat) gider.
  - `id → null` geçişinde odak açan öğeye döner. Açan odaklanabilir değilse (başlığa fare ile tıklama → odak `body`'de kalır) o kartın ⛶ (`pipeline-card-expand-modal-<id>`) düğmesine düşer.
  - Modal `onKeyDown={handleDetailKeyDown}`: Tab son öğedeyken ilke, Shift+Tab ilk öğedeyken sona sarar. Kapsam, oluşturma modalındaki `handleCreateKeyDown` ile aynı seçici.
- Kaydedilmemiş durumlar ve aksiyon düğmeleri (✕, Kapat, "Ayrıntılı İncele", not ekleme, aşama seçici) değiştirilmedi.
- i18n: yeni metin eklenmedi (`i18n:check` geçti).
- Yeni e2e: `tests/e2e/ng590-opp-detail-modal-a11y.spec.ts` (tr + en), gerçek `keyboard.press` ve `click` ile.

## Kanıt (ham çıktı)

Lint / typecheck / i18n (ilk koşu, yalnız bu worktree):
```
✖ 9 problems (0 errors, 9 warnings)        # pnpm lint — uyarılar mevcut, bu değişiklikle ilgisiz
LINT=0
TC=0                                        # pnpm typecheck (db:generate sonrası), 0 error TS
✅ i18n check passed: both catalogs agree, every key used in src/ resolves, and no file gained hard-coded text.
```

Yeni spec, DÜZENLENMİŞ kod (fail→pass için "sonra"):
```
9 passed (21.8s)        # 3 test × tr/en + 3 ekran görüntüsü testi (390/768/1440)
```

Aynı spec, `origin/dev` ORİJİNAL `board.tsx` ile (fail kanıtı; düzenleme sonra geri yüklendi):
```
  6 failed
  3 passed (1.4m)
    Error: expect(locator).toBeFocused() failed
           - unexpected value "inactive"
```
Kırılan 6 test: klavye akışı ve fare akışı, tr+en, odak `✕`'e ve ⛶'ye dönmüyor. Geçen 3 test ekran görüntüsü testleri (yalnız render).

Regresyon (ng586 + ng582 spec'leri):
```
10 passed (22.2s)
```

Tam gate (`pnpm gate`, izole DB `fabrika_test_ng590`, `E2E_PORT=3101`):
```
✔ [1/11] pnpm db:generate · ✔ [2/11] pnpm lint · ✔ [3/11] pnpm typecheck
✔ [4/11] pnpm test · ✔ [5/11] pnpm i18n:check · ✔ [6/11] pnpm rls:check
✔ [7/11] pnpm rls:bypass-check · ✔ [8/11] pnpm rls:verify --require-db
✔ [9/11] pnpm db:rls-role · ✔ [10/11] pnpm test:e2e (2596317 ms) · ✔ [11/11] pnpm alerts:check
GATE_EXIT=0
885 passed (39.7m), 25 skipped
```

Ekran görüntüleri (`test-artifacts/NG-590-evidence/`, git dışı):
- Önce (origin/dev kodu): `before-tr-modal-open-390.png`, `before-tr-modal-open-768.png`, `before-tr-modal-open-1440.png`
- Sonra (bu değişiklik): `after-tr-modal-open-390.png`, `after-tr-modal-open-768.png`, `after-tr-modal-open-1440.png`, `after-en-modal-open-1440.png`
- Görsel değişiklik beklenmiyor (yalnız odak davranışı değişti); 390'da modal sığıyor, ✕ ve Esc/Enter ipuçları görünüyor.

Birim test: bu değişikliğin saf fonksiyonu yok (DOM odağı ve olay yönetimi); kapsam e2e ile kanıtlandı. `pnpm test` gate'in 4. adımında geçti (`node --test` süre duvarı kullanılmadı; `pnpm test` vitest).

## Değişen dosyalar

- `src/app/[locale]/(app)/[workspace]/pipeline/board.tsx` (+42 satır: odak refleri, iki effect, `handleDetailKeyDown`, modal `ref`/`onKeyDown`)
- `tests/e2e/ng590-opp-detail-modal-a11y.spec.ts` (yeni)
- `docs/agent-results/NG-590-fe-gnd.md` (bu rapor)

## Riskler

- **Esc, kaydedilmemiş not/metinle de modalı kapatır.** Bu pencere düzeyindeki eski davranış, bu işte değiştirilmedi (kartın "kaydedilmemiş durumları bozma" kuralı). Not alanında yazılı ama gönderilmemiş metin Esc'te kaybolabilir. Ayrı bir karar gerektirir.
- Fare ile açılan modalda odak, ilk odaklanabilir öğeye (✕) gider; bu bir tasarım seçimi. Esc sonrası odak ⛶'ye döner (başlığa tıklamanın odak hedefi olmadığı için).
- Odak sözleşmesi, modal DOM'unda olmayan bir odak durumunu (örn. modal açıkken odağın dışarıda kalması) yakalamaz; `focusin` dinleyicisi eklenmedi (oluşturma modalındaki sınırlamayla aynı).
- Testler yalnız Chromium'da (Playwright) koştu. Firefox/WebKit koşulmadı.

## Açık sorular

- Esc'in not taslağını kaybettirmesi istenmiyorsa: Esc'i "taslak varsa önce onay iste" davranışına çevirmek ayrı bir ürün kararı; bu iş kapsamında yapılmadı.

## Sonraki adım

- Push + PR (base `dev`). PR açılınca durulacak; birleştirme yapılmayacak.
- Ardından izole DB konteyneri (`ng590-pg`) kaldırılacak (yalnız bu iş tarafından açılan).

## Platform beyanı

- **Doğrulandı:** Windows 11 host, komutlar WSL (Ubuntu-24.04) içinde; tarayıcı Playwright Chromium (headless).
- **Koşulamadı:** mac — bu makinede yok. Neden: ortam yalnız Windows + WSL.
- Kod yolu platforma bağlı değil (DOM odağı ve klavye olayları); mac'te aynı olay modeli beklenir ama Safari'de `button` odaklanma davranışı farklıdır (Safari fare ile düğmeye tıklamada odak vermez). Fallback (⛶'ye odak) bu durumu da kapsar; yine de mac/Safari'de ayrıca doğrulama önerilir.
