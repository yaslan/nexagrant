# NG-404 — Uygulama içi çağrı listesi: geçmiş deadline KAPALI, bütçe yoksa "bilinmiyor"

- **Kart:** TASK-MX2BJ5NV3RDRX (NG-404), kaynak: NG-45 F1 (crw-gnd / PR #481 incelemesi)
- **Ajan:** de-gnd
- **PR:** #484 — taslak, base `dev`, head `task/ng-404`, merge yok
- **Head commit:** `35931115` (kod) — uzak dal `3593111526a16bdc63f6fa5ecc13d1dede9bcf32`
- **Platform beyanı:** Doğrulama Linux (WSL Ubuntu 24.04) üzerinde yapıldı. macOS ve Windows'ta **koşulmadı**. Değişen kodda platforma özgü dal yok (Intl tarih/para biçimi ve React bileşeni); bu yüzden diğer platformlarda davranış aynı beklenir, ama kanıtlanmadı.

## Ne yapıldı

1. Uygulama içi çağrı listesinin (`src/app/[locale]/(app)/[workspace]/calls/page.tsx`) durum rozeti artık #481'in `effectiveTopicStatus` yardımcısından geçiyor: deadline geçmişse stored status OPEN olsa bile KAPANDI/CLOSED. Kural kopyalanmadı, `src/lib/call-display.ts` yeniden kullanıldı.
2. Bütçe null/0 ise "Bütçe bilinmiyor" / "Budget unknown" (`budgetDisplay`). "0 EUR" ya da "Bütçe Detayda" artık görünmüyor.
3. Deadline hem kullanıcının yerel saatiyle hem Brüksel saatiyle gösteriliyor (CLAUDE.md kural 10). Biçimlendirme, saf fonksiyon olan yeni `src/lib/deadline-display.ts` içinde.
4. `messages/{tr,en}.json` içinde `callsPage` namespace'ine `budgetUnknown` ve `brusselsTime` eklendi (iki dilde de).
5. Tarih hücresi `whitespace-nowrap`'tan `min-w-[12rem]`'e çekildi; ekran görüntüsünde taşma görüldüğü için.

## Kanıt (ham çıktı)

**Birim testi** (`pnpm exec vitest run src/lib/deadline-display.test.ts src/lib/call-display.test.ts`):
```
 ✓ src/lib/deadline-display.test.ts (3 tests)
 ✓ src/lib/call-display.test.ts (13 tests)
 Test Files  2 passed (2)
      Tests  16 passed (16)
```

**Typecheck / lint / i18n:** `pnpm typecheck` → 0 hata (önce `pnpm db:generate`, aksi halde Prisma tipleri eksik); `pnpm lint` temiz; `pnpm i18n:check` → "i18n check passed: both catalogs agree, every key used in src/ resolves".

**E2E** (izole DB `fabrika_test_ng404`, port 3544, `playwright test tests/e2e/calls-app-deadline-closed.spec.ts`):
```
[1/2] TR: passed deadline reads KAPANDI, no budget reads "Bütçe bilinmiyor", Brussels time shown
[2/2] EN: passed deadline reads CLOSED, budget unknown, Brussels time shown
  2 passed (9.5s)
```
(İkinci koşum, deadline hücresi düzeltmesinden sonra.)

**Pre-push gate** (`git push -u origin task/ng-404`, `--no-verify` yok): yeşil. Özet: `744 passed (26.2m)`, `Öksüz alarm yok` (açık SystemAlert 12, öksüz 0), `önbellek kaydı yazıldı: 9a664fe8…`. Push: `* [new branch] task/ng-404 -> task/ng-404`.

**Uzak dal kanıtı** (`git ls-remote --heads origin task/ng-404`):
```
3593111526a16bdc63f6fa5ecc13d1dede9bcf32	refs/heads/task/ng-404
```

**PR #484 CI** (`gh pr checks 484`, hepsi pass):
```
build-and-test     pass  6m51s
cordis-worker      pass  48s
e2e (1)            pass  15m11s
e2e (2)            pass  15m42s
e2e (3)            pass  19m11s
e2e (4)            pass  18m49s
e2e (heavy)        pass  6m42s
e2e-gate           pass  3s
i18n-audit         pass  35s
lighthouse-a11y    pass  2m50s
```

**Ekran görüntüleri** (repo içinde, commit'lendi):
- TR: `docs/agent-results/NG-404-screenshots/01-calls-app-tr.png` — "KAPANDI" rozeti, "Bütçe bilinmiyor", "15 Oca 2020 19:00 · Brüksel saati…"
- EN: `docs/agent-results/NG-404-screenshots/02-calls-app-en.png` — "CLOSED", "Budget unknown", "Jan 15, 2020, 7:00 PM · Brussels time: Jan 15, 2020, 5:00 PM"

## Değişen dosyalar

- `src/app/[locale]/(app)/[workspace]/calls/page.tsx` (+46/−17)
- `src/lib/deadline-display.ts` (yeni)
- `src/lib/deadline-display.test.ts` (yeni)
- `messages/tr.json`, `messages/en.json` (+2 satır her biri)
- `tests/e2e/calls-app-deadline-closed.spec.ts` (yeni)
- `docs/agent-results/NG-404-screenshots/*.png` (yeni, 2 dosya)
- `docs/agent-results/NG-404-de-gnd.md` (bu rapor)

## Riskler

- **Filtre tutarsızlığı:** Liste API'den geliyor; `status=OPEN` filtresi sunucuda kalıyor. Süresi geçmiş bir çağrı OPEN filtresinde hâlâ görünebilir, ama KAPANDI rozetiyle. Sunucu tarafı filtrenin de deadline'a bakması ayrı bir iş.
- **Çeviri:** Kart "KAPALI" diyor; mevcut `callsPage.statusClosed` tr'de "KAPANDI". Mevcut anahtar kullanıldı (ek kopya ve yeni metin üretilmedi). Değiştirilmek istenirse ayrı karar.
- **Platform:** macOS ve Windows'ta koşulmadı (yukarıda).
- **Gate flake şüphesi:** İlk push denemesinde `tests/double-charge-prevention.test.ts` ("expected 2 debits, got 1") kırmızıydı. Aynı dosya izole DB'de yeniden koşulunca geçti ve son tam gate yeşil. Paylaşılan DB/yarış kaynaklı görünüyor; ayrıca izlenmeli.

## Açık sorular

1. "KAPALI" mı "KAPANDI" mı? (Kart ile mevcut çeviri uyuşmuyor.)
2. Liste filtresi sunucuda da son tarihi dikkate alsın mı? (Ayrı kart önerilir.)

## Sonraki adım

- PR #484'ü patron/inceleme onayından sonra taslaktan çıkarmak (merge yok).
- Ardından kart TASK-MX2BJ5NV3RDRX → `review`.
