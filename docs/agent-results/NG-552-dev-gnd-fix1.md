---
görev: NG-552
kod: NG-552
ajan: dev-gnd
hüküm: DÜZELTME TAMAM — push gate kuyruğunda (ayrıntı: Push bölümü)
tip: fix
platform: Windows 11 ana makine + Linux (WSL Ubuntu-24.04, worktree ve canlı DB orada); mac koşulamadı (bu makinede yok)
---

# NG-552 fix1 — REVIEW-NG552-crw5 (DÜZELTME GEREKLİ) bulgularının kapanışı

**Dal:** `task/ng-552` (PR #610). **Görev kartı:** TASK-MXK5X542RC8SY.
**Kaynak inceleme:** `docs/agent-results/REVIEW-NG552-crw5.md` (Ö-1 bloke, Ö-2, Ö-3). Ö-4 ve Ö-5 zaten kapalıydı.

## Ne yapıldı

0. **Dev ile eşitleme.** `git merge origin/dev` (origin/dev `b26db544`). Çakışma yok; merge commit `3f76315b`. Dev'den gelen `resubscribe-limit.ts`, `rate-limit-window.ts` ve `prisma/migrations/add-rate-limit-window.sql` bu dalda da. Eski push süreci (pid 2518176) kontrol edildiğinde zaten yoktu, öldürme gerekmedi.
0b. **Sır taraması.** Otomatik birleştirmenin taraması `resubscribe-request-route.test.ts`'de bulgu verdi. Taramanın kuralı **bu repoda yok**: `githooks/pre-push`, `.github/workflows/*`, `.gitleaks*`, `.secretlintrc` gibi yapılandırma bulunamadı; AgentSpace tarafında da bulamadım. Bu yüzden kuralı tam olarak tespit edemedim ve taramayı yerelde koşamadım (taramanın kendisi bu repoda değil). Yapılan: literal sahte değerler kaldırıldı; `SECRET` ve `SUBJECT_KEY` artık `'x'.repeat(40)` ile çalışma anında üretiliyor. Yapılandırmaya izin listesi eklenmedi, tarama gevşetilmedi. Değişen 6 dosyada literal sır benzeri desen sayısı: `unit-test-|-secret-|32-char` → **0** (`ng552-secretcheck.sh` çıktısı, aşağıda).
1. **Ö-1 (BLOKE) kapatıldı.** `src/lib/email/opt-out-store.ts`, `resubscribeBlocked`: `if (block) return true;` kısa devresi kaldırıldı. Üç okuma (ContactBlock, liftedSince, auditEvent) her adreste yapılıyor; sonuç en sonda `block !== null || row !== null` ile birleşiyor. Yeni test: `src/lib/email/__tests__/opt-out-resubscribe-blocked-parity.test.ts` — sorgu sayacı; engelli ve engelsiz adreste sayaçlar eşit (`{contactBlockFindUnique: 1, liftedSinceFindFirst: 1, optOutFindFirst: 1}`), engelli dalda auditEvent çağrılıyor.
2. **Ö-2 kapatıldı — seçilen yol: render iki dalda da.** `route.ts`: `const mail = link && send ? renderResubscribeRequestMail(address, link) : null;` her adreste koşuyor; gönderim yalnız `if (blocked && mail && send)` ile engelli adreste. Gönderim hâlâ `void` (yanıtı beklemiyor). Test: `renderMail` sayacı `workDone()` içinde; engelli ve engelsiz eşit.
3. **Ö-3 kapatıldı.** `src/lib/email/once-per-window.ts` (yeni): süreç içi `oncePerWindow(windowMs)`; aynı anahtar için pencerede tek `take`. Route: `mailConfigReports = oncePerWindow(60_000)`, anahtar `resubscribe-request:<reason>`. Rapor yanıttan sonra ve `void` (değişmedi). Testler: `once-per-window.test.ts` (5 test) + route testinde 60 sn sonra yeniden raporlama.

## Kanıt (ham çıktı)

**Hedefli testler (yeşil):**
```
 ✓ src/lib/email/__tests__/once-per-window.test.ts (5 tests)
 ✓ src/lib/email/__tests__/opt-out-resubscribe-blocked-parity.test.ts (4 tests)
 ✓ src/lib/email/__tests__/opt-out-clock-and-lift.test.ts (18 tests)
 ✓ src/lib/email/__tests__/resubscribe-request-route.test.ts (2 tests)
 Test Files  4 passed (4)
      Tests  29 passed (29)
```

**Mutasyon — her düzeltme geri konunca ilgili test KIRMIZI** (`ng552-mutate.sh`, her adımdan sonra dosyalar yedekten geri alındı):
```
== M1 (Ö-1): early return on a block restored in resubscribeBlocked ==
1
FAIL  opt-out-resubscribe-blocked-parity > the same three reads ... 
AssertionError: expected { contactBlockFindUnique: 1, …(2) } to deeply equal { contactBlockFindUnique: 1, …(2) }
FAIL  ... > a blocked address still reads the lift and the opt-out (the auditEvent lookup runs)
AssertionError: expected +0 to be 1 // Object.is equality
== M2 (Ö-R3 canary): mail gate on blocked removed in route ==
FAIL  resubscribe-request-route > ... only a blocked address gets a mail
AssertionError: expected 1 to be +0 // Object.is equality
== M3 (Ö-2): render back behind the blocked gate ==
FAIL  resubscribe-request-route > ... the same mail rendering ...
AssertionError: expected { resubscribeBlocked: 1, …(5) } to deeply equal { resubscribeBlocked: 1, …(5) }
== M4 (Ö-3): throttle removed (take always true) ==
FAIL  once-per-window > the first take for a key is true; a second one inside the window is false
AssertionError: expected true to be false // Object.is equality
FAIL  once-per-window > a take exactly one window later is true again
FAIL  once-per-window > uses the current time when none is given
FAIL  resubscribe-request-route > ... report again after a minute
AssertionError: expected 1 to be +0 // Object.is equality
Test Files  2 failed (2)
== RESTORED ==
restore OK
```

**Lint ve typecheck:**
```
LINT_EXIT=0      ($ eslint)
TC_EXIT=0        ($ tsc --noEmit, pnpm db:generate sonrası)
```
İlk typecheck denemesi `tests/resubscribe-rate-limit.live.test.ts` için 4 × `TS2339 rateLimitWindow` verdi: Prisma istemcisi dev'den gelen `RateLimitWindow` modeli için yeniden üretilmemişti. `pnpm db:generate` (gate'in ilk adımı) sonrası temiz.

**Tam birim paketi (`pnpm test`):**
```
 Test Files  3 failed | 796 passed | 4 skipped (803)
      Tests  18 failed | 11047 passed | 76 skipped (11141)
```
Başarısız 3 dosya canlı-DB testleri (`email-opt-out.live`, `email-resubscribe-b1.live`, `resubscribe-rate-limit.live`); neden: yerel DB'de `add-rate-limit-window` migration'ı uygulanmamıştı (`Invalid admin.rateLimitWindow.deleteMany()`, 500'ler). Bu, bizim değişikliğimizden değil.

**DB kurulumu (worktree'nin kendi DB'si `127.0.0.1:5552/fabrika_test_ng552`):** `pnpm db:setup` → `db-setup: done (127.0.0.1:5552/fabrika_test_ng552)`, exit 0.

**Canlı testler (CI=true, verbose):**
```
LIVE_EXIT=0
 Test Files  3 passed (3)
      Tests  41 passed (41)
```
(`email-opt-out.live`, `email-resubscribe-b1.live`, `resubscribe-rate-limit.live`.) CI=true olduğu için DB yoksa sessiz atlanma olmadı.

**Sır deseni sayımı (`ng552-secretcheck.sh`):**
```
0 src/app/api/email/resubscribe-request/route.ts
0 src/lib/email/once-per-window.ts
0 src/lib/email/__tests__/resubscribe-request-route.test.ts
0 src/lib/email/__tests__/opt-out-resubscribe-blocked-parity.test.ts
0 src/lib/email/__tests__/once-per-window.test.ts
0 src/lib/email/opt-out-store.ts
```

## Değişen dosyalar

Commit `16534455` (`fix(email): NG-552 fix1 blocked and unblocked answers do the same work`):
- `src/lib/email/opt-out-store.ts` (Ö-1)
- `src/app/api/email/resubscribe-request/route.ts` (Ö-2, Ö-3)
- `src/lib/email/once-per-window.ts` (yeni, Ö-3)
- `src/lib/email/__tests__/resubscribe-request-route.test.ts` (yeniden yazıldı: render sayacı, throttle senaryosu, çalışma anında sır)
- `src/lib/email/__tests__/opt-out-resubscribe-blocked-parity.test.ts` (yeni, Ö-1)
- `src/lib/email/__tests__/once-per-window.test.ts` (yeni, Ö-3)

Merge commit `3f76315b` (`origin/dev` → `task/ng-552`), çakışma yok.

## Push

Tek push (`git push origin task/ng-552`, pre-push kancası tam gate'i koşar). `setsid nohup` ile, zaman aşımsız, `ng552-push3.sh` betiğiyle, `E2E_PORT=3150`. Log: `ng552-push3.log` (WSL ev dizini). Gate kilidi meşgul: sıra #5, ng551 kilidinin arkasında, tahmini bekleme ~3 saat. Bu rapor yazılırken push henüz bitmedi; son durum bu dosyanın altındaki "Push sonucu" bölümünde (push bitince eklenecek).

## Riskler

- Sır taraması kuralı tespit edilemedi (repo ve AgentSpace'te bulunamadı). Literal değerler kaldırıldı ama tarayıcının gerçekten geçtiği bir kontrol koşulamadı.
- Ö-1 bilinçli bir maliyet: engelli adres artık engelsiz adresle aynı üç okumayı yapıyor; yanıt süresi eşitleniyor, DB yükü bu adres için bir okuma kadar artıyor (rate limit zaten 20/dk).
- Ö-3 throttle süreç içi: çok instance'ta her süreç kendi penceresini tutar; alarm sayısı instance sayısı kadar olabilir (dedupeKey yine satır çoğaltmayı engeller).
- Ö-2 seçimi: render iki dalda; gönderim `void` olarak hâlâ yanıt öncesi çağrılıyor. Engelli ve engelsiz arasında sadece `send` çağrısının senkron başlangıcı farklı; ölçülebilir fark bekleniyor mu, karar ayrıca değerlendirilmeli.

## Açık sorular

- Ö-3 için yazma/alarm bütçesi: crw5'in sorduğu karar sahibi tarafından hâlâ belirlenmedi; bu düzeltme (dakikada bir) geçici bir kabul.

## Sonraki adım

1. Push'un gate'ten geçmesini bekle; `git ls-remote origin task/ng-552` ile doğrula.
2. Bu raporu push sonucuyla tamamla ve docs commit'i olarak gönder (docs-only gate hafif).
3. crw5 yeniden incelemesi.

## Push sonucu

(push bitince doldurulacak)
