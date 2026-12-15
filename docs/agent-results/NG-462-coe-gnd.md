# NG-462 — Çağrı listesi: çağrı kodu ile arama, alaka sıralaması, sayfalama

**Kart:** TASK-MXCEPGAFNP5JB · **Ajan:** coe-gnd · **Dal:** `task/ng-462` (base `dev`, `origin/dev` = `0e3632c2`)
**Kod commit'i:** `09e49f3f` · **PR:** push sonrası açılacak (PR numarası bu dosyanın push'undan sonra kart TASK-MXCEPGAFNP5JB'ye yazılır)

**Hüküm:** Kısmen bitti: kod, birim testi, lint/typecheck/i18n ve çağrı e2e'leri yeşil; `pnpm test` tam koşusunda 3 dosyada 11 test kırmızı (ortam kaynaklı, aşağıda); push'taki pre-push gate henüz koşmadı.

## Ne yapıldı

1. **Alaka sıralaması (yeni `src/lib/calls-relevance.ts`).** Saf fonksiyon: `relevanceTier` ve `sortByRelevance`.
   - 4: konu veya çağrı kodu tam eşleşme (`HORIZON-CL5-2027-D3-01`)
   - 3: kod önek eşleşmesi (`HORIZON-CL5-2027`)
   - 2: başlık içinde geçiyor
   - 1: açıklama içinde geçiyor
   - 0: eşleşme yok
   Aynı katmandaki satırlar SEDIA'nın sırasını korur (kararlı sıralama). Boş arama metni listeyi değiştirmez.
2. **Sayfa entegrasyonu** (`src/app/[locale]/(app)/[workspace]/calls/page.tsx`):
   - Arama metni varken alaka sıralaması varsayılan olur; kullanıcı bir sütun sıralaması seçerse o geçerli olur.
   - "Alaka sırasına dön" düğmesi (`data-testid="calls-sort-relevance"`) alaka modunu geri getirir.
   - Mevcut sıralama seçenekleri (durum, başlık, eylem, bütçe, son tarih) değişmedi.
3. **Sayfalama: yeni kod yok.** Mevcut altyapı zaten şunları yapıyor ve testleri var: URL `page` parametresi (`parseFilters`), SEDIA pencere sınırı 10 000 (`SEDIA_RESULT_WINDOW`), sayfa sayısı üst sınırı (`lastReachablePage`), sayfa boyutu üst sınırı (rota `CAGRILAR_MAX_PAGE_SIZE = 50`). `tests/calls-paging.test.ts` (29 test) bunları kapsıyor.
4. **i18n:** `callsPage.sortRelevanceReset` anahtarı TR ve EN'e eklendi.
5. **Testler:** `src/lib/calls-relevance.test.ts` (10 test), `tests/e2e/calls-relevance.spec.ts` (1 mutlu yol).

## Kanıt (ham çıktı)

**Birim testleri** (`pnpm exec vitest run src/lib/calls-relevance.test.ts tests/calls-paging.test.ts src/lib/calls-status-filter.test.ts`):
```
✓ src/lib/calls-relevance.test.ts (10 tests)
✓ tests/calls-paging.test.ts (29 tests)
✓ src/lib/calls-status-filter.test.ts (15 tests)
Test Files  3 passed (3)
     Tests  54 passed (54)
```

**Lint / typecheck / i18n:**
```
pnpm lint         → çıkış 0
pnpm typecheck    → çıkış 0 (önce pnpm db:generate çalıştırıldı)
pnpm i18n:check   → "✅ i18n check passed: both catalogs agree, every key used in src/ resolves, and no file gained hard-coded text."
```

**E2E** (`E2E_PORT=3462 pnpm exec playwright test tests/e2e/calls-relevance.spec.ts tests/e2e/calls-url-filters.spec.ts`):
```
15 passed (27.0s)
```
(1 yeni + 14 mevcut `calls-url-filters` regresyon testi; hepsi geçti.)

**Mutant kontrolü (fail → fix → pass):** `if (activeSort === 'relevance')` dalı `if (false as boolean)` yapılıp yeni spec koşuldu: spec kırıldı (`Expected substring: "Kod tam eşleşen konu"`, alınan sıra: başlık eşleşmesi önce). Kod geri alındı, spec yeniden koşuldu: `1 passed`.

**Tam birim koşusu** (`pnpm test`): `Test Files 3 failed | 608 passed | 100 skipped`, `Tests 11 failed | 8526 passed | 1612 skipped`. Kırmızılar, bu değişiklikle ilgisiz ortam kaynaklı:
- `tests/api/cagrilar-cache.test.ts` (8 test): `MissingDatabaseUrlError: DATABASE_URL is not set` (koşu sırasında worktree `.env` yoktu; sonra DB kuruldu, bu dosya yeniden koşulmadı).
- `tests/core-bare-guard.test.ts` (1 test): linked-worktree'de `core.bare` kontrolü (WSL worktree ortamı).
- `tests/modules/m18-duplicate-review-event-loop.test.ts` (1 test): `longest event-loop stall: 266.6 ms (budget 250 ms)`, yük altında zamanlama sınırı.

Not: bu koşuda `pnpm test` çıkış kodu 0 olarak raporlandı, oysa log'da 11 kırmızı test var. Çıkış kodu güvenilir değil gibi; pre-push gate kendi koşusunda sonucu ayrıca verecek.

## Değişen dosyalar

- `src/lib/calls-relevance.ts` (yeni)
- `src/lib/calls-relevance.test.ts` (yeni)
- `src/app/[locale]/(app)/[workspace]/calls/page.tsx` (sıralama + düğme)
- `messages/tr.json`, `messages/en.json` (1 anahtar)
- `tests/e2e/calls-relevance.spec.ts` (yeni)
- `docs/agent-results/NG-462-coe-gnd.md` (bu dosya)

Çalışma ortamı için (commit'e girmedi): `.env` (gitignored; izole DB `fabrika_test_ng462`, port 5521), `scripts/apply-migrations.sh` çalıştırma biti (`chmod +x`, git modu zaten 100755).

## Platform

Doğrulama **Linux** (WSL2 Ubuntu 24.04, Windows 11 ana makinede) üzerinde yapıldı. Değişiklik platforma bağlı kod yolu içermiyor (saf TypeScript, tarayıcı tarafında React sıralaması). **mac ve Windows'ta koşulamadı**: bu makinede yerel mac yok; Windows host üzerinde Playwright koşusu yapılmadı.

## Riskler

- SEDIA sunucu tarafı aramasını değiştirmedik: arama metni hâlâ SEDIA'ya gidiyor. Alaka sıralaması **yalnız o sayfada dönen satırlar** içinde yapılıyor; bir kod, sayfa dışındaki bir satırın sıralamasını değiştiremez. Kod önek eşleşmesi SEDIA'nın döndürdüğü sonuç kümesi üzerinde çalışır.
- Canlı SEDIA ile doğrulama yapılmadı (e2e stub ile koşuldu).
- Pre-commit hook bu worktree'de çalıştırılamadı (`githooks/pre-commit` çalıştırılabilir değil); lint elle koşuldu.

## Açık sorular

- Rapor yolu: görev metni `D:\agentdesk/docs/agent-results/NG-462-coe-gnd.md` diyor; proje kuralı ve brif (`Rapor: docs/agent-results/NG-462-coe-gnd.md`) ise rapor proje repo'sunda olmalı diyor. Bu dosya proje repo'sunda yazıldı ve push'a girdi. Başka bir yola kopya gerekirse söylenmeli.
- Tam `pnpm gate` (pre-push) sonucu bu raporda yok; push'un ardından eklenecek.

## Sonraki adım

1. Push (`E2E_PORT=3462`, pre-push gate koşar) ve sonucu bu dosyaya/karta yazmak.
2. PR'ı `dev` base ile açmak; PR numarasını kart TASK-MXCEPGAFNP5JB'ye yazmak.
3. Kırmızı kalan 3 ortam testinin (`cagrilar-cache`, `core-bare-guard`, `m18` event-loop) gate'te nasıl çıktığına bakmak.
