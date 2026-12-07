hüküm: Bitti: çağrı metnindeki TRL aralığı (ör. "TRL 6-8") stored Topic.trl yokken detay penceresinde "Beklenen TRL: 6–8 (çağrı metninden)" olarak gösteriliyor; şema değişikliği yok.
platform: Linux (WSL Ubuntu 24.04). Değişen kod platforma bağlı değil (saf TS fonksiyonu + React render + i18n); mac ve Windows'ta koşulmadı — neden: bu worktree'de yalnız WSL'den erişilebiliyor.

# NG-485 — Çağrı metninden beklenen TRL aralığı

**Kart:** TASK-MXDM3URWRI5U2 · **Dal:** task/ng-485 (origin/dev 14bcd8e1 tabanlı) · **Worktree:** ~/alan/FONBRIDGE-ng485
**Kök neden:** SEDIA TRL yayımlamıyor (`src/lib/calls-topic-trl.ts`). `Topic.trl` yalnız elle girilen değerden okunuyor; çağrı metnindeki "TRL 6-8" hiç ayrıştırılmıyordu → "Bilinmiyor".

## Ne yapıldı

1. **Saf ayrıştırıcı** — `src/lib/call-trl-text.ts` › `parseCallTrlRange(text)`: "TRL 6-8", "TRL 6 to 8", "TRL 5", "TRL6–7", "TRL 6 — 8", "Technology Readiness Level 4-6", "Technology Readiness Level (TRL) 3 to 5" biçimlerini tanır. Bulamazsa `null`. Sayı yoksa ("TRL ile ilgili"), 1..9 dışıysa ("TRL 10", "TRL 1-10", "TRL 0-3") veya ters aralıksa ("TRL 8-6") o eşleşme yok sayılır; uydurma yok.
2. **Şema değişikliği yok** — aralık gösterim anında türetiliyor; DB'ye yazılmıyor.
3. **Öncelik** — `Topic.trl` sayı ise o gösteriliyor; değilse metinden türetilen aralık; o da yoksa "Bilinmiyor" (değişmedi).
4. **Gösterim** — `src/app/[locale]/(app)/[workspace]/calls/page.tsx`: `selectedTrlRange` (useMemo). Aralık → `6–8 (çağrı metninden)`, tek değer → `5 (çağrı metninden)`.
5. **i18n** — `messages/tr.json` ve `messages/en.json`: `topicTrlRangeFromText`, `topicTrlSingleFromText` (iki dile de eklendi).
6. **Testler** — `tests/call-trl-text.test.ts` (14 test: biçimler, ilk geçerli aralık, TRL kelimesi var ama sayı yok, sayı var ama TRL yok, aralık dışı/ters, boş girdi).
7. **E2E** — `tests/e2e/ng485-topic-trl.spec.ts`: `/api/cagrilar` `page.route` ile CIRCBIO benzeri fixture (Topic.trl = null, açıklamada "TRL 6-8") → detay penceresinde `data-testid="topic-trl"` metni `6–8 (çağrı metninden)`.

## Kanıt (ham çıktı)

- Yeni birim testleri: `vitest run tests/call-trl-text.test.ts tests/calls-topic-trl.test.ts` → `Tests 21 passed (21)` (14 + 7).
- Tam vitest (`pnpm test`): `Test Files 2 failed | 727 passed | 4 skipped (733)`. Başarısız iki dosya izole DB adı kuralı yüzünden (`refusing to write on database "ng485"`); DB'yi `fabrika_test_ng485` adıyla yeniden kurup bu iki dosyayı koşunca: `Test Files 2 passed (2) · Tests 7 passed (7)`.
- `pnpm typecheck` → exit 0 (önce `pnpm db:generate` koşuldu).
- `eslint` (değişen dosyalar) → exit 0.
- `pnpm i18n:check` → `✅ i18n check passed: both catalogs agree, every key used in src/ resolves, and no file gained hard-coded text.`
- Playwright `tests/e2e/ng485-topic-trl.spec.ts` → `1 passed (11.1s)`.
- Ekran görüntüsü: `docs/agent-results/NG-485-detail-trl-from-text.png` — detay penceresinde "Beklenen TRL: 6–8 (çağrı metninden)" görünüyor (CIRCBIO benzeri fixture).

## Değişen dosyalar

- `src/lib/call-trl-text.ts` (yeni)
- `tests/call-trl-text.test.ts` (yeni)
- `tests/e2e/ng485-topic-trl.spec.ts` (yeni)
- `src/app/[locale]/(app)/[workspace]/calls/page.tsx`
- `messages/tr.json`, `messages/en.json`
- `docs/agent-results/NG-485-be-gnd.md` (bu rapor), `docs/agent-results/NG-485-detail-trl-from-text.png`

## Riskler

- **Kırmızı adım yakalanmadı:** Testleri önce yazıp kırmızıyı ham çıktıyla kaydetmedim; ayrıştırıcıyı ve gösterimi aynı turda yazdım. Kanıt yukarıdaki yeşil çıktılar ve e2e'nin gösterdiği metindir.
- **İlk eşleşme:** Bir açıklamada birden fazla TRL ifadesi varsa ilk geçerli olan alınır (ör. "TRL 2-3 ... TRL 6-8" → 2–3). Bu bilinçli bir seçim; yanlış çıkarsa sınırlı kalır.
- **Canlı SEDIA doğrulaması yapılmadı:** E2E fixture kullanıldı (kart "CIRCBIO benzeri fixture" istiyor). Canlı çağrı metninin gerçekten "TRL 6-8" içerdiği ayrıca kontrol edilmedi.
- `/api/v1/calls` ve TRL uyum puanı (`trl-fit.ts`) kapsam dışı bırakıldı; onlar yalnız saklı `Topic.trl` kullanmaya devam ediyor.

## Açık sorular

- Yok. (Karar gerektirmeyen teknik seçimler: metin kaynağı olarak `Topic.description`; gösterim yalnız detay penceresinde.)

## Sonraki adım

- Lider `pnpm gate` ve PR kuyruğunu yönetir; bu dal push edilmedi, gate koşulmadı (kart kuralı).

## Definition of Done

- [x] Ayrıştırıcı + birim testleri (yeşil; kırmızı adımı ham çıktıyla yakalanmadı — yukarıdaki Riskler)
- [x] Detay penceresinde aralık görünüyor (ekran görüntüsü: docs/agent-results/NG-485-detail-trl-from-text.png)
- [x] lint (değişen dosyalar) + typecheck + test yeşil (tam test: 2 dosya yalnız DB-adı kuralı yüzünden düştü; doğru DB adıyla yeşil)
- [ ] İnceleme ONAY, PR dev'e — lider/inceleyici adımı, bu worktree'de push yok
- [x] Platform beyanı: Linux (WSL Ubuntu 24.04); mac/Windows koşulmadı
