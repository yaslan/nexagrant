---
kod: NG-458
gorev: TASK-MXC1U7EZ6G4Y7
ajan: sec-gnd
hüküm: "Bitti: canlıdaki sekme hatası üretim derlemesinde yeniden üretildi (Türkçe rewrite yolunda prefetch sonrası tıklama istek atmıyor), sekme bağlantılarında prefetch={false} ile düzeldi; alım kapalı boş durumu eklendi; gate yeşil, PR #530 açık (dev), CI build-and-test sonucu yazım anında bekliyordu."
platform: Linux (WSL2 Ubuntu 24.04, Windows 11 üzerinde) + headless Chromium (Playwright). Değişiklik yalnız sunucu tarafında render edilen bir Next.js Link özelliği ve API alanı; platforma bağlı kod yolu yok, mac/Windows tarayıcılarında aynı davranır (istemci yönlendiricisi tarayıcıdan bağımsız). mac koşulmadı, gerek yok.
---

# NG-458 — "Canlı Partner İlanları" sekmesi + alım kapalı boş durumu

## Ne yapıldı
1. **Kök neden (sekme):** Canlı eski sürümde değil: FO-62 sekme kodu canlı imajda (f39c47bc) var (NG-453-dev-gnd). Üretim derlemesinde (`pnpm build` + `E2E_WEB_SERVER=start`) yeniden üretildi:
   - `/tr/<ws>/ortaklar` rewrite ile `/tr/<ws>/partners`'a gidiyor (`next.config.ts`). Next 16 istemci yönlendiricisi bu Türkçe adres için `?tab=live` sekmesinin yalnız `_tree` prefetch'ini alıyor. Tıklamada sunucuya **hiç istek gitmiyor**: adres `?tab=live` oluyor, içerik ve sekme vurgusu CORDIS'te kalıyor.
   - Rewrite edilmeyen `/en/<ws>/partners?tab=live` tıklamada RSC isteği atıyor ve çalışıyor.
   - Canlı nginx logu (18:49) aynı desen: yalnız prefetch, tıklamadan sonra istek yok.
   - `next dev` prefetch yapmıyor; bu yüzden dev'de ve e2e kapısında hata görünmüyordu.
2. **Düzeltme (sekme):** `partners/page.tsx` iki sekme bağlantısında `prefetch={false}`. Tıklama üç yolda da (`/en/partners`, `/tr/partners`, `/tr/ortaklar`) gerçek gezinme isteği oluyor.
3. **Boş durum (önceki commit d090027f):** Announcements liste rotaları salt-okunur `meta.ingestionEnabled` döner (`isPartnerSearchIngestionEnabled()`, yalnız yetkili çağırana; 403'te alan yok, bayrak okunmaz). `AnnouncementBrowser` alım kapalıyken liste boşsa ayrı, i18n'li "Canlı ilan alımı şu anda kapalı" mesajını gösterir. `partner_search_ingestion_enabled` hiçbir yerde yazılmıyor.

## Kanıt (ham çıktı)

### Kırmızı → yeşil (üretim derlemesi, e2e)
Düzeltme yokken:
```
Locator: getByTestId('partners-live')   Expected: visible   Error: element(s) not found
> 302 |     await expect(page.getByTestId('partners-live')).toBeVisible();
  1 failed  [chromium] › m1-partner-signal.spec.ts:289:7 › pro (tr): the live tab replaces the CORDIS table; …
```
Ağ izi (trace), düzeltme yokken:
```
GET /tr/fo62-pro/ortaklar?tab=live&_rsc=F8yu…  prefetch=1 seg=/_tree   ← yalnız prefetch; tıklamada istek yok
```
Ayırt edici deneme (geçici, commit edilmedi):
```
PROBE en/partners url=…/en/fo62-pro/partners?tab=live live=1 | prefetch pf=1 | --- click | GET …?tab=live&_rsc=… pf=
PROBE tr/partners url=…/tr/fo62-pro/ortaklar?tab=live live=0 | prefetch pf=1 | --- click        (istek yok)
PROBE tr/ortaklar url=…/tr/fo62-pro/ortaklar?tab=live live=0 | prefetch pf=1 | --- click        (istek yok)
```
Düzeltmeyle:
```
PROBE en/partners … live=1 | --- click | GET …/en/fo62-pro/partners?tab=live&_rsc=… pf=
PROBE tr/partners … live=1 | --- click | GET …/tr/fo62-pro/ortaklar?tab=live&_rsc=… pf=
PROBE tr/ortaklar … live=1 | --- click | GET …/tr/fo62-pro/ortaklar?tab=live&_rsc=… pf=
✓ pro (tr): the live tab replaces the CORDIS table; with ingestion off an empty list says so (960ms)
  2 passed (5.9s)
```

### Kırmızı → yeşil (birim, `tests/partners-tab-prefetch.test.ts`)
```
== RED (fix reverted)
× both tab links opt out of prefetch, so a click on the rewritten /tr URL is a real navigation
AssertionError: expected '\n          href={partnersHref}\n    …' to match /\bprefetch=\{false\}/
Tests 1 failed (1)
== GREEN
✓ tests/partners-tab-prefetch.test.ts (1 test)   Tests 1 passed (1)
```

### Kapı
```
pnpm lint → 0 · pnpm typecheck → 0 · pnpm i18n:check → ✅ passed · pnpm test → 0
pre-push tam gate (izole DB fabrika_test_ng458 @127.0.0.1:55458, E2E_PORT=3459):
  Test Files 702 passed | 4 skipped (706)   Tests 10018 passed | 76 skipped (10094)
  e2e: 782 passed, 24 skipped (33.5m)
  alerts:check: ✅ Öksüz alarm yok
  * [new branch] task/ng-458 -> task/ng-458
```

### PR + CI
PR: https://github.com/yaslan/nexagrant/pull/530 (base `dev`, MERGE EDİLMEDİ).
CI anlık görüntü (PR açıldıktan ~1 dk sonra):
```
i18n-audit       pass     39s
cordis-worker    pass     44s
build-and-test   pending
lighthouse-a11y  pending
```

### Ekran görüntüleri (gerçek tarayıcı, üretim derlemesi) — `docs/agent-results/NG-458-evidence/`
- `NG-458-before-2-after-click-live.png`: düzeltmesiz; adres `?tab=live`, içerik CORDIS tablosu, sekme vurgusu CORDIS'te (canlıdaki belirti).
- `NG-458-after-1-cordis-tab.png`: düzeltmeli; başlangıç (CORDIS sekmesi).
- `NG-458-after-2-after-click-live.png`: düzeltmeli; tıklama sonrası canlı ilan bileşeni.
- `NG-458-after-3-ingestion-off-empty.png`: düzeltmeli; boş sonuçta "Canlı ilan alımı şu anda kapalı".
- `NG-458-e2e-live-section-ingestion-off.png`: e2e'nin aldığı bölüm karesi.

## Değişen dosyalar
- `src/app/[locale]/(app)/[workspace]/partners/page.tsx`: sekme bağlantılarına `prefetch={false}` + açıklama; CORDIS tablosuna `data-testid`.
- `src/modules/m1/server/partner-search/http.ts`, `src/core/contracts/partner-search.ts`: `meta.ingestionEnabled`.
- `src/modules/m1/ui/partner-search/AnnouncementBrowser.tsx`, `model.ts`: alım kapalı boş durumu.
- `messages/tr.json`, `messages/en.json`: iki yeni anahtar.
- `tests/e2e/m1-partner-signal.spec.ts`, `tests/partners-tab-prefetch.test.ts`, `tests/partner-search-http.test.ts`, `tests/partner-search-ui-model.test.ts`.
- `docs/agent-results/NG-458-evidence/*`, bu rapor.

## Güvenlik notu
- `ingestionEnabled` yalnız yetki ve kiracı kapısından geçen çağırana dönüyor; 403 yanıtında alan yok, bayrak okunmuyor (birim test). Platform genelinde tek bir boolean, kiracı verisi taşımıyor.
- Bayrak salt okunuyor; e2e de bayrağın test öncesi ve sonrası değerinin aynı kaldığını doğruluyor.
- `prefetch={false}` güvenlik yüzeyini değiştirmiyor; yalnız istemci önbellek davranışı.

## Riskler
- **Aynı Next davranışı başka Türkçe rewrite sayfalarında da olabilir:** yalnız arama parametresi değişen ve prefetch'li `<Link>` kullanan sayfalar. Bu kartta yalnız ortaklar sekmeleri düzeltildi. Örneğin `/tr/<ws>/cagrilar?...` tarzı sekme/sayfalama bağlantıları üretim derlemesinde denetlenmeli (ayrı kart önerisi).
- CI'nin e2e'si `dev` sunucusunda koşuyor; sekme geriye dönüşünü yalnız birim test tutuyor.
- Canlıya çıkış ayrı patron onayı ister; deploy yapılmadı.

## Açık sorular
Yok.

## Sonraki adım
1. PR #530 CI'sinin (`build-and-test`, `lighthouse-a11y`) sonucunu takip etmek ve tek inceleyici atamak.
2. Patron onayıyla merge + canlıya çıkış. Ardından canlıda `/tr/default/ortaklar` → sekme tıklaması tekrar denenmeli.
3. Worktree `/home/aslan/alan/FONBRIDGE-ng458` PR birleşince silinecek. `ng458-pg` konteyneri iş sonunda silindi.
4. Ayrı kart önerisi: Türkçe rewrite yollarında search-param `<Link>` taraması (üretim derlemesinde).
