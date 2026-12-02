# NG-414 — Çağrı listesi boş sayfa takibi (NG-404 Ö1–Ö3)

**Hüküm:** KISMI — Ö1, Ö2, Ö3 kodu yazıldı ve yerelde doğrulandı. `pnpm gate` henüz KOŞMADI (makine çapı kilidinde sırada bekliyor); PR, gate yeşil olana kadar push edilmedi.
**Tip:** test / takip
**Platform:** Linux (WSL Ubuntu-24.04). Windows native `pnpm install` Rust native paketinde panik verdi; bağımlılıklar ve tüm testler WSL içinde koşuldu. macOS koşulmadı (koşulamadı: makine yok).

## Ne yapıldı

- **Ö1 — pencere sınırı saf fonksiyonla test edildi.** `src/lib/calls-paging.ts` içine `hasNextPage(page, totalResults, pageSize)` eklendi; `page < lastReachablePage(...)`. Calls sayfasında "Sonraki" düğmesi (`disabled={!canGoNext || loading}`) ve `emptyPageWithMoreAhead` için `hasNextPage` alanı bu fonksiyona bağlandı. Birim testi `tests/calls-paging.test.ts` içinde (10 vaka + pencere sonrası asla "sonraki" yok). **Mutant M3** (`page < Math.ceil(totalResults / pageSize)`) geçici uygulandı: 4 test kırmızı (`page 500 of 16651 hits at size 20`, `page 501 …`, `page 200 … size 50`, `never offers a next page past the window`). Dosya geri alındı.
- **Ö2 — gerçek route testi.** `tests/api/cagrilar-status-filter.test.ts` içine iki test: (a) SEDIA sayfası yalnızca geçmiş son tarihli OPEN satırlardan oluşunca `200`, `topics=[]`, SEDIA toplamı (1234) ve `totalIsUpperBound=true`; (b) `page=500&limit=20` SEDIA'ya gider, `page=501` `400 page_out_of_window` döner ve SEDIA çağrılmaz. SEDIA dış çağrısı mock fikstürüyle yapıldı.
- **Ö3 — ekran karesi.** `pnpm exec playwright test tests/e2e/calls-app-deadline-closed.spec.ts -g "empty LAST page"` ile `E2E_PORT=3414`, `E2E_SHOTS_ROOT=docs/agent-results`: **1 passed (11.8 s)**. Üretilen kare `docs/agent-results/NG-404-screenshots-3/04-calls-app-last-page-empty-tr.png` (görsel kontrol: "2 / 2", "Seçilen filtrelere uygun çağrı bulunamadı", "Sonraki" pasif).

## Kanıt (ham çıktı)

```
pnpm typecheck                       → tsc --noEmit  EXIT=0
eslint (4 değişen dosya)             → EXIT=0
vitest tests/api/cagrilar tests/calls tests/call-topic-route.test.ts
  Test Files  10 passed (10)
  Tests  151 passed (151)
vitest tests/calls-paging.test.ts (M3 yokken)  29 passed
vitest tests/calls-paging.test.ts (M3 ile)     4 failed | 25 passed (29)
playwright ... -g "empty LAST page"  → 1 passed (11.8s)
db:setup (izole DB ng414, 127.0.0.1:55633)  → db-setup: done
```

## Gate durumu

`pnpm gate` (`E2E_PORT=3414`) başlatıldı; makine çapı kilidinde **3. sırada** bekliyor (önde `task/ng-48` ve bir iş; tahmini başlama ≈ 02:42). Ayrıca gate çıktısı: `tam gate: çalışma ağacı kirli` — worktree'de yalnızca bu iş dışı kaynaklı değişiklikler var (aşağıya bakın). Gate sonucu gelince bu dosya güncellenecek; yeşil değilse PR açılmayacak.

## Değişen dosyalar (commit'e girecek)

- `src/lib/calls-paging.ts` — `hasNextPage`
- `src/app/[locale]/(app)/[workspace]/calls/page.tsx` — `canGoNext` bağlama
- `tests/calls-paging.test.ts` — `hasNextPage` testleri
- `tests/api/cagrilar-status-filter.test.ts` — Ö2 route testleri
- `docs/agent-results/NG-404-screenshots-3/04-calls-app-last-page-empty-tr.png` — Ö3 karesi
- `docs/agent-results/NG-414-de-gnd.md` — bu dosya

**Commit'e GİRMEYECEK (worktree ortam artefaktı):** `scripts/*.sh`, `githooks/*` (CRLF → LF ve `chmod +x`), `tests/seed-st6-backup-restore.test.ts` (yalnız mod), `.env`, `.git` işaretçisi (WSL gitdir yolu düzeltmesi).

## Riskler

- Worktree'deki CRLF/izin farkları gate'in "çalışma ağacı kirli" kontrolünü tetikliyor olabilir; gate koşmadan önce temizlenmeli (scripts için `git checkout -- scripts githooks` yeterli değil, CRLF dönüşümü geri alınmalı).
- `pnpm gate` makine çapı kuyruğunda; ~1 saat beklenebilir.
- Taslak PR hedefi `dev`; pre-push kancası tam gate'i koşar, bu yüzden push gate yeşil olmadan yapılmayacak.

## Açık sorular

- Gate kuyruğunda beklemek mi, yoksa kart şimdiden `review` mi? Şu an `in_progress`.

## Sonraki adım

1. Gate sonucunu bekle; kırmızıysa düzelt, yeşilse commit (yalnız yukarıdaki dosyalar) → `task/ng-414` push → taslak PR hedef `dev`.
2. Kart DoD işaretlerini gate sonucuna göre güncelle.
3. Hafıza: "worktree gitdir yolu WSL'de çözülmüyor; pnpm/Playwright WSL'de koş; scripts CRLF" — kalıcı gotcha olarak kaydedilecek.
