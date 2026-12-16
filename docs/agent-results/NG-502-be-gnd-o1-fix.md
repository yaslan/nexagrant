**Hüküm: KISMEN — kod ve testler hazır ve yeşil; `pnpm gate` henüz koşmadı (kuyrukta, ~230 dk bekleme), push ve `gh pr checks 598` bekliyor. Bu rapor "bitti" demiyor.**

**PR:** #598 (taslak, dal `task/ng-502-o1`, base dev) — henüz push edilmedi; birleştirilmedi.
**SHA:** `b962788b` (yerel commit, `8c171c54` üstüne). Push sonrası SHA değişmez.
**CI:** henüz yok (push bekliyor). `gh pr checks 598` önceki durum: build-and-test ve lighthouse-a11y IN_PROGRESS (inceleme anında), i18n-audit ve cordis-worker SUCCESS.
**Platform:** Linux (WSL Ubuntu-24.04) üzerinde doğrulandı; kod platformdan bağımsız sunucu kodu (Next.js route + Prisma/Postgres). Windows/mac'te koşulmadı; yol/kabuk bağımlılığı yok.

## Kart ve kapsam notu
- Kart TASK-MXEL4GLTJXUOI'nin açıklaması ESKİ NG-54 kapsamını anlatıyor (Ö-1 / Ö-3 / Ö-4: lift rotası, HMAC, FirstContact temizliği). Teslim metni ve `REVIEW-NG502-crw5-3.md` ise PR #598 (o1-fix) için B-1, B-2, D-3..D-6 istiyor. Kart "çelişirse kart geçerlidir" diyor, ama kartın açıklaması teslimle örtüşmüyor; işi teslim + inceleme dosyasına göre yaptım. Kart açıklamasını lider güncellemeli.
- **B-1 (kaldırma bağlantısı üretimi ve sayfa): dokunulmadı**, patron kararı bekliyor (teslime göre).
- Sonuç dosyası iki yere yazıldı: `D:\agentdesk\docs\agent-results\NG-502-be-gnd.md` (teslimdeki zorunlu yol) ve repo içinde `docs/agent-results/NG-502-be-gnd-o1-fix.md` (teslimdeki repo yolu).

## Ne yapıldı
- **B-2 (saat kaynağı):** `recordOptOut` ve `liftOptOut` artık `new Date()` kullanmıyor. Zaman, kilit altında `SELECT clock_timestamp()` ile DB saatinden alınıyor ve `monotonicAfter(clock, newest)` ile hedefin en yeni opt-out-state satırından en az 1 ms sonra zorlanıyor. Eşit damga oluşamıyor; sıralama yazım sırasını izliyor. `optedOutIn` aynı satırları okuyor. Yanlış "commit sırası" yorumu düzeltildi.
- **D-3 (token):** Token'a `i` (iat, ms) eklendi. 30 gün (`RESUBSCRIBE_MAX_AGE_MS`) dolunca veya 5 dk'dan fazla gelecekte imzalanmışsa reddediliyor (`RESUBSCRIBE_CLOCK_SKEW_MS`). `liftOptOut` bayat token'ı reddediyor: (a) aynı `iat` ile bir lift zaten yapılmışsa (`data.issuedAt` eşleşmesi; saate bağlı değil), (b) `iat`, adresin en yeni opt-out/lift satırından eskiyse. Yani her lift tek kullanımlık ve eski bir link yeni opt-out'u kaldıramaz. Route bayat token'a 400 `INVALID_RESUBSCRIBE` döner.
- **D-4 (yazım):** `liftOptOut` artık `lifted | nothing | stale` döner. Silinecek ContactBlock ve geçerli opt-out yoksa AuditEvent yazmaz; tekrarlı POST yazım üretmez. Hız sınırı hâlâ süreç-içi (`ReportLimiter`); çoklu instance'ta limit çarpılır — bu bir kalan risk, aşağıda.
- **D-5:** `unblockContactBySubject` `@deprecated` işaretlendi. Tek kullanımı (`tests/first-contact.live.test.ts`) `liftOptOut`'a taşındı.
- **D-6:** Testler eklendi (aşağıda ham çıktı).

Değişen dosyalar: `src/lib/email/opt-out.ts`, `src/lib/email/opt-out-store.ts`, `src/app/api/email/resubscribe/route.ts`, `src/lib/email/first-contact-store.ts`, `src/lib/email/__tests__/opt-out-store.test.ts`, `src/lib/email/__tests__/opt-out-clock-and-lift.test.ts` (yeni), `tests/email-opt-out.live.test.ts`, `tests/first-contact.live.test.ts`.

## Kanıt (ham çıktı)
**Tip + lint:** `pnpm typecheck` → hata yok (ilk koşuda 3 test tipi hatası vardı, düzeltildi). `pnpm lint` → 0 hata (bir uyarı düzeltildi).

**Birim testleri (yeni kod):** `pnpm exec vitest run src/lib/email`
```
✓ opt-out-clock-and-lift.test.ts (16 tests)
✓ opt-out-store.test.ts (10 tests)
✓ opt-out.test.ts (32 tests)  ... (diğer 5 dosya dahil)
Test Files  8 passed (8)
Tests  142 passed (142)
```

**Canlı testler (izole DB `127.0.0.1:55502/fabrika_test_ng502`):** `pnpm exec vitest run tests/email-opt-out.live.test.ts tests/first-contact.live.test.ts`
```
✓ tests/first-contact.live.test.ts (20 tests)
✓ tests/email-opt-out.live.test.ts (24 tests)
Test Files  2 passed (2)
Tests  44 passed (44)
```

**Fail→pass (HEAD uygulaması + yeni testler):** `ng502-failcheck.sh` ile uygulama dosyaları geçici olarak HEAD sürümüne döndürüldü, yeni testler koşuldu, sonra geri yüklendi.
- Birim: `Tests 15 failed` (B-2 tie/DB saati, D-4 "nothing", D-3 replay/bayat/30 gün/skew/iat yok). Geçen tek test: opt-out token ↔ lift token ayrımı (zaten HEAD'de vardı).
- Canlı: `3 failed | 21 passed`: "lift token works once" (D-3 replay), "token signed before a later opt-out cannot lift" (D-3 bayat), "nothing to lift writes no AuditEvent" (D-4).
- Not: 413 ve 429 canlı testleri HEAD'de de geçti. Bu testler mevcut sınırları karakterize ediyor (kod değişmedi); D-6'nın "eksik test" maddesini kapatıyor ama fail→pass kanıtı değil.

**Gate:** `pnpm gate` (izole DB, `E2E_PORT=3100`) arka planda başlatıldı, log: `/home/aslan/ng502o1-gate.log`. Durum: `⏳ Gate sırası: #6 (önünde 5 iş)… ≈ 06:08`. Kilit makine çapında (FO-55); atlanmadı. Sonuç çıkınca bu rapora eklenecek.

## Riskler
- **Çoklu instance hız sınırı:** `ReportLimiter` süreç-içi. Birden çok instance'ta 20/dk limit çarpılır. DB-tabanlı sayaç veya platform limiti gerekir; bu PR'da yok.
- **Token iat saat kayması:** Token `iat` uygulama saatinden gelir, satırlar DB saatinden. (1) Uygulama saati DB'den **geride** ise, opt-out'tan sonra imzalanmış taze bir token bayat sayılır: fail-closed (opt-out kalır, kullanıcı yeni link ister). (2) Uygulama saati DB'den **ileride** ise, opt-out'tan önce imzalanmış bir token, opt-out'tan sonra görünür; bu durumda en fazla kayma kadar (birkaç ms–dakika) yeni opt-out'u kaldırabilir: fail-open penceresi. Tek kullanım kuralı (a) saate bağlı olmadığı için tekrar kullanım yine engellenir. Kapatmak için token'ı DB saatiyle imzalamak ya da kayma ölçümü gerekir.
- **Sorgu maliyeti:** `newestStateAt` ve replay sorgusu `AuditEvent.target` üzerinde indeks yok (mevcut `optedOutIn` ile aynı sınıf). Büyük tabloda index (`target, createdAt`) gerekebilir; migration bu PR'da yok, ayrı iş.
- **B-1 açık:** Kaldırma bağlantısı hâlâ üretilmiyor; Ö-1 kullanıcıya ulaşmıyor. Patron kararı bekliyor.
- **Çakışma (NG-535 / fe-gnd):** `opt-out.ts`, `opt-out-store.ts`, `messages` ve `scripts/tenant-bypass-baseline.json` dokunulan alanlar; hangi PR önce birleşirse diğeri dev ile senkronlanmalı.

## Açık sorular
- Kart açıklaması (TASK-MXEL4GLTJXUOI) eski NG-54 kapsamında; lider güncellesin mi?
- Token geçerlilik süresi 30 gün (teslimdeki öneri) onaylı mı?

## Sonraki adım
1. Gate bitince `GATE_EXIT=0` doğrula; değilse log'daki hatayı düzelt.
2. `git push` (pre-push kancası gate'i yeniden koşturabilir) → PR #598 SHA'sını ve `gh pr checks 598` sonucunu bu rapora ekle.
3. Birleştirme yok.

## Hafıza
Yazıldı: `D:\.agentspace\memory\agents\be-gnd\git-bash-wsl-yol-ve-tirnak.md` (Git Bash/WSL yol ve tırnak tuzağı, `MSYS_NO_PATHCONV=1`) ve `D:\.agentspace\memory\agents\be-gnd\ng502-lift-token-db-saati-tasarimi.md` (DB saati + token tasarımı, saat kayması penceresi).
