# NG-457 — "Aday Bul" veri yokken açık mesaj + Yönetim Konsolu'nda CORDIS durumu ve kuyruğa alma

**Kart:** TASK-MXC1TZVGEJBN · **Ajan:** DE-NG (de-gnd) · **Dal:** `task/ng-457` (taban `f41ad88e`) · **PR:** _aşağıda_ · **Platform:** web (Linux/WSL2 üzerinde doğrulandı)

**HÜKÜM: TAMAM (PR açık, birleştirme patron onayında).** Kök neden bulundu ve düzeltildi.
"Veri yok" ile "eşleşme yok" ayrı gösteriliyor; bunu birim testi, e2e ve ekran kareleri kanıtlıyor.
Yönetim menüsünde CORDIS girişi var. Tetikleme artık işi kuyruğa alıyor, durum göstergesi var.
Runbook yazıldı. İçe aktarım **çalıştırılmadı**: yalnız izole DB'de kuyruğa iş eklendi ve test sonunda silindi.

## Kök neden

1. `findCandidates` iki durumda da `[]` döndürüyordu: CORDIS ortak grafiği boşken (`CordisParticipation` tablosunda satır yokken) ve veri olduğu hâlde koltuğa uyan aday çıkmadığında. `manager.tsx` boş listeyi olduğu gibi yazıyordu. Bu yüzden "Aday Bul" 200 döndürüyor, ekranda hiçbir şey değişmiyordu. Yeni kurulumda CORDIS hep boş olduğu için düğme "bozuk" görünüyordu.
2. `/admin/cordis` sayfası vardı ama `AdminSidebarNav` içinde yoktu. Yönetici sayfayı bulamıyordu.
3. Sayfadaki tek tetik (`handleRunCordisImportAction`) içe aktarımı **istek içinde, senkron** çalıştırıyordu. Tam döküm (yüzlerce MB) bir HTTP isteğine sığmaz. Doğru yol, cron'un da kullandığı `k2-monthly-cordis` işidir.

## Ne yapıldı

- **Sunucu, neden ayrımı:** `src/modules/m8/server/matching.ts` → `emptySeatMatchReason(tx)`. Herhangi bir `CordisParticipation` satırı yoksa `NO_CORDIS_DATA`, varsa `NO_MATCH` döner.
  `findCandidates` artık `{ candidates, reason }` döndürüyor. Aday varsa `reason: null`. Reddedilen ya da bulunamayan koltukta da `{ candidates: [], reason: null }` döner; yetki mantığı değişmedi.
- **UI:** koltuk altında `data-testid="seat-candidates-empty"` kutusu (`role=status`, `data-reason`) gösteriliyor.
  - `NO_MATCH` → "CORDIS verisinde bu koltuğa uyan aday bulunamadı…".
  - `NO_CORDIS_DATA` + platform yöneticisi → açıklama ve **`/{locale}/admin/cordis`** bağlantısı.
  - `NO_CORDIS_DATA` + diğer roller → "Yöneticinizden K2 içe aktarımını çalıştırmasını isteyin" (bağlantı yok; `/admin` onlara 404 döner).
  - Daha önce bulunan adaylar boş bir aramadan sonra silinmiyor.
- **Yönetim menüsü:** `AdminSidebarNav` içine "CORDIS Ortak Verisi" girişi eklendi (K2 rozeti, Database simgesi).
- **Kuyruğa alma:** yeni server action `handleQueueK2Import`.
  - Önce `requirePlatformAdmin` çalışır. Sonra içinde bulunulan ay için `enqueueJob('k2-monthly-cordis', { month })` çağrılır.
  - Her başarılı kuyruğa alma `cordis.k2_import.queued` audit kaydı yazar. Hata olursa yalnız `enqueue_failed` kodu döner; hata metni sunucu günlüğüne gider.
  - Düğme "İçe aktarımı kuyruğa al" adını taşıyor ve üç sonuç gösteriyor: kuyruğa alındı, zaten var (`k2-monthly-cordis:manual` anahtarıyla dedupe) ve başarısız.
  - Durum kartı (son `CordisImportRun` + 4 tablo sayısı) zaten vardı (`handleGetK2Status`), aynen kullanılıyor.
- **i18n:** `Consortium.emptyState.*`, `adminNav.cordis*` ve `adminCordis.k2.queue*` anahtarları tr ve en'e eklendi.
- **Runbook:** `docs/destek/RUNBOOK-K2-CORDIS.md` yazıldı. İçeriği:
  - `pnpm jobs:k2 [-- --month YYYY-MM]` ve çıkış kodları 0/1/2; `pnpm jobs:enqueue`;
  - cron `0 4 1 * *` UTC ve worker gereksinimi;
  - Konsol düğmesi;
  - ön koşullar;
  - doğrulama SQL'i ve alarm kaynakları.

## Kanıt (ham çıktı)

**Kırmızı → yeşil:**
```
# Düzeltme öncesi kod (src+messages geri alındı, testler yeni): /tmp/ng457-red-base.log
 Test Files  3 failed (3)
      Tests  11 failed (11)
# Kuyruk action'ı yazılmadan: /tmp/ng457-red-queue.log
 ❯ tests/admin-cordis-queue-k2.test.ts (4 tests | 4 failed)
# Düğme yazılmadan: /tmp/ng457-red-button.log
      Tests  4 failed (4)
# Düzeltmeden sonra, hedef 5 dosya: /tmp/ng457-green.log
 Test Files  5 passed (5)
      Tests  19 passed (19)
```

**Kapı (worktree, izole DB `127.0.0.1:5577/fabrika_test_ng457`):**
```
pnpm lint        → exit 0
pnpm typecheck   → tsc --noEmit, hata yok
pnpm i18n:check  → ✅ i18n check passed: both catalogs agree, every key used in src/ resolves, and no file gained hard-coded text.
pnpm test        → Test Files  706 passed | 4 skipped (710)   (canlı DB testleri dahil)
```

**E2E** (`tests/e2e/ng-457-aday-bul-no-cordis.spec.ts`, Chromium headless, `E2E_PORT=3457`):
```
  3 passed (22.5s)
```
1. Platform yöneticisi koltukta "Aday Bul"a basıyor. Kutuda `data-reason=NO_CORDIS_DATA` var ve bağlantı `/tr/admin/cordis` adresine gidiyor. Tıklayınca sayfa açılıyor: kuyruğa alma düğmesi görünüyor, durum "Henüz içe aktarım yapılmadı" diyor ve menüde CORDIS bağlantısı var.
2. "İçe aktarımı kuyruğa al" düğmesine basılıyor. Kuyrukta 1 `k2-monthly-cordis` işi oluşuyor. İkinci basışta "zaten var" yazıyor ve iş sayısı 1'de kalıyor. `CordisImportRun` sayısı değişmiyor, yani istek içinde içe aktarım koşmadı. E2E'de worker yok; spec kendi kuyruğa aldığı işi siliyor. Koşu sonrası izole DB'de iş sayısı 0, `CordisImportRun` sayısı 0.
3. Çalışma alanı kullanıcısı aynı kutuyu "yöneticinize başvurun" metniyle görüyor ve bağlantı yok.

**Ekran kareleri** (`docs/agent-results/NG-457-evidence/`):
- `01-aday-bul-no-cordis-admin.png`: yönetici, veri yok mesajı + bağlantı
- `02-admin-cordis-status-queue.png`: Konsol, CORDIS menü girişi, durum kartı, kuyruğa alma düğmesi
- `03-aday-bul-no-cordis-member.png`: üye, yöneticinize başvurun, bağlantı yok
- `04-admin-cordis-queued.png`: "İş kuyruğa alındı (2026-12)…"
- `05-admin-cordis-already-queued.png`: "…zaten var; yeni iş eklenmedi"

## Değişen dosyalar

- `src/modules/m8/server/matching.ts`
- `src/app/[locale]/(app)/[workspace]/pipeline/[id]/consortium/{actions.ts,manager.tsx,page.tsx}`
- `src/app/[locale]/admin/cordis/{actions.ts,client.tsx}`
- `src/components/AdminSidebarNav.tsx`
- `messages/{tr,en}.json`
- `docs/destek/RUNBOOK-K2-CORDIS.md` (yeni)
- Yeni testler:
  - `tests/consortium-find-candidates-reason.test.ts`
  - `tests/consortium-find-candidates-empty-state.test.tsx`
  - `tests/admin-sidebar-cordis-entry.test.tsx`
  - `tests/admin-cordis-queue-k2.test.ts`
  - `tests/admin-cordis-queue-button.test.tsx`
  - `tests/e2e/ng-457-aday-bul-no-cordis.spec.ts`
- Yeni dönüş biçimine uyarlanan testler:
  - `tests/action-missing-id.live.test.ts`
  - `tests/consortium-aday-bul-m8-rule.test.ts`
  - `tests/consortium-find-candidates-pilot.live.test.ts`
  - `tests/consortium-manager-i18n.test.tsx`
  - `tests/pilot-expired-write-paths.test.tsx`
  - `tests/seat-dimension-scale.test.tsx`
- `docs/agent-results/NG-457-evidence/*.png`, bu rapor

## Riskler

- **Kuyruk bir worker gerektirir.** Canlıda `worker.sh` (cron + flock) çalışmıyorsa iş bekler. Düğme bunu açıkça söylüyor ("worker arka planda çalıştırır… sayfayı yenileyin"). Worker'ın canlıda ayakta olduğunu bu iş kapsamında doğrulamadım; üretime dokunma yetkim yok.
- **Eski senkron "Sınırlı deneme içe aktarımı" bloğu duruyor** (satır sınırlı). Seçtim, değiştirebilirsin: küçük denemeler için kullanışlı ve başka testler ona bağlı. Başlığı "Sınırlı deneme içe aktarımı (istek içinde çalışır)" oldu. Kaldırılması istenirse ayrı küçük bir iş.
- `NO_CORDIS_DATA` kararı `CordisParticipation` tablosunda herhangi bir satır olup olmamasına bakar (kiracıdan bağımsız, paylaşılan referans verisi). Profiller (`CordisPartnerProfile`) üretilmemiş ama katılımlar varsa durum `NO_MATCH` sayılır. Eşleştirici katılımlardan okuduğu için bu doğru davranış.

## Açık sorular

- Yok (kart kapsamı net). Koordinatör tekliği (#17) bu kartın kapsamı dışında.

## Sonraki adım

- Patron: PR'ı incele ve birleştir. Sonra içe aktarımı Konsol → CORDIS Ortak Verisi → "İçe aktarımı kuyruğa al" ile ya da sunucuda `pnpm jobs:k2` ile başlat (runbook §3). Doğrulama runbook §4'te.
- PR birleşince worktree silinmeli: `git worktree remove /home/aslan/alan/FONBRIDGE-ng457`. İzole DB konteyneri `ng457-pg` iş sonunda silindi.

**Platform beyanı:** web. Linux (WSL2 Ubuntu 24.04) üzerinde vitest ve Playwright Chromium headless ile doğrulandı. mac ve Windows'ta koşulmadı; değişiklik platforma bağlı kod içermiyor (Next.js server action + React).
