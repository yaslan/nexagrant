hüküm: GEÇTİ — Ö1, Ö2, Ö3 kapandı; her biri mutasyonla kırmızı→yeşil kanıtlandı. Push pre-push gate kuyruğunda (dal #575'e yığılı, PR açılmadı).
tip: bug/test
platform: Linux (WSL2 Ubuntu 24.04, izole DB `fabrika_test_ng513` @127.0.0.1:5513). Koşuldu. mac/Windows yerel koşulamadı; kod yolu platforma bağlı değil (TS + Postgres advisory lock, dosya yolu/süreç/kabuk yok).

# NG-513 — NG-97 takip (REVIEW-NG97-crw2-2 Ö1–Ö3)

## Ne yapıldı
- **Ö1 — deterministik kilit yarış testi.** `tests/first-contact.live.test.ts`: `Promise.all` ile iki claim'i yarıştıran test kaldırıldı. Yerine: bir admin işlemi `claimFirstContact`'in aldığı advisory kilidi (`hashtextextended(subjectHash, 54)`) tutar, A'nın satırını yazar, commit etmez. B'nin kilitte kuyruğa girdiği `pg_locks`'tan doğrulanır (5 sn süre duvarı), sonra bırakılır; B'nin `wait` dönmesi beklenir. Kilit kaldırılırsa B kuyruğa girmez → test kırmızı.
- **Ö2 — `recordOptOut` aynı kilidi alır.** `src/lib/email/opt-out-store.ts`: `payload.subject` varsa `withSystemScope` işleminin başında `pg_advisory_xact_lock(hashtextextended(subject, 54))`. Aynı test dosyasında yeni test: kilit tutulurken opt-out kuyruğa girer, commit sonrası yazılır, B'nin claim'i `blocked` döner.
- **Ö3 — ret audit hatası 500 dönmez.** `src/lib/email/first-message-send.ts`: iki ret audit çağrısı (claim-red ve SMTP-red) `recordRefusal` yardımcısına alındı. Audit hatası yutulur, yalnız `error.name` loglanır; sonuç kodu (`blocked` / `wait` / `smtp-refused` + `code`) korunur. İki birim testi eklendi (`src/lib/email/__tests__/first-message-send.test.ts`).
- `first-contact-store.ts` DEĞİŞMEDİ (NG-508 kapsamı).

## Kanıt
### Ö3 — eski kod (düzeltmeden önce), birim
```
 × refusal audit failing still returns the refusal, not a thrown error (NG-97 Ö3, claim-red)
   Error: db down  (first-message-send.ts:97 — sendFirstMessage reddediyor)
 × refusal audit failing after an SMTP refusal still returns smtp-refused with its code (NG-97 Ö3)
   Error: db down  (first-message-send.ts:110)
 Tests  2 failed | 9 passed (11)
```
### Ö3 — düzeltme sonrası
```
 ✓ src/lib/email/__tests__/first-message-send.test.ts (11 tests) 11ms
 Tests  11 passed (11)
```

### Mutasyon (Ö1/Ö2) — `tests/first-contact.live.test.ts`, gerçek DB
```
=== M1: kilit first-contact-store.ts'den kaldırıldı (Ö1 beklenen KIRMIZI) ===
 × NG-97 Ö1: a second tenant claiming while the first holds the lock queues, then is refused 5027ms
 FAIL > NG-97 Ö1 ...
 Error: no session queued on the first-contact advisory lock within 5000 ms
 Tests  1 failed | 11 passed (12)

=== M2: recordOptOut kilitsiz (Ö2 beklenen KIRMIZI) ===
 × NG-97 Ö2: an unsubscribe queues behind an in-flight claim for the same person, and then holds 5006ms
 Error: no session queued on the first-contact advisory lock within 5000 ms
 Tests  1 failed | 11 passed (12)

=== GERİ AL: kilitler yerinde (beklenen YEŞİL) ===
 ✓ tests/first-contact.live.test.ts (12 tests) 369ms
 Tests  12 passed (12)
```
`git diff -- src/lib/email/first-contact-store.ts` boş: mutasyon dosyaları geri alındı.

### Lint / typecheck / hedefli testler
```
=== LINT ===                      (pnpm exec eslint src/lib/email tests/first-contact.live.test.ts) → LINT_EXIT=0
=== TYPECHECK ===  $ tsc --noEmit  → TYPECHECK_EXIT=0
=== VITEST unit (email + route) ===
 Test Files  8 passed (8)
 Tests  134 passed (134)           → UNIT_EXIT=0
=== REGRESYON (canlı DB) ===
 ✓ src/lib/email/__tests__/first-message-send.test.ts (11 tests)
 ✓ tests/email-opt-out.live.test.ts (9 tests)
 ✓ tests/first-contact.live.test.ts (12 tests)
 Tests  32 passed (32)              → REG_EXIT=0 (atlanan test yok)
```

## Değişen dosyalar
- `src/lib/email/first-message-send.ts` (Ö3)
- `src/lib/email/opt-out-store.ts` (Ö2)
- `src/lib/email/__tests__/first-message-send.test.ts` (Ö3 testleri)
- `tests/first-contact.live.test.ts` (Ö1 yeniden yazıldı, Ö2 testi, kilit yardımcıları)
- `docs/agent-results/NG-513-qa-gnd.md` (bu rapor)

## Riskler
- **Decline kilitsiz kalıyor.** Decline bağlantısı `subject` (HMAC) taşımaz (`OptOutPayload.subject` yalnız unsubscribe'da). Bu yüzden tenant-kapsamlı decline `recordOptOut`'ta kilit almaz; claim ile opt-out arasındaki yarış decline için kapanmadı. Ö2 kapsamı yalnız unsubscribe'dır.
- Eski (NG-54 öncesi) unsubscribe bağlantıları `subject` taşımaz; onlar da serileşmez. Bu, CONTACT_SUBJECT_HASH_KEY kapsamı dışındaki bilinen bir boşluk.
- Ö1 testi `pg_locks` sorgusunda bigint advisory anahtarının `classid`/`objid` ayrışımına dayanır (PostgreSQL 16, pgvector imajı ile doğrulandı). Başka bir PG sürümünde bu kodlama değişirse test yanlış kırmızı verebilir.
- Yerel koşu: `.env` worktree'de oluşturuldu (git'e girmez); `DATABASE_URL_RLS_TEST` `db:setup` ile eklendi.

## Açık sorular
- Decline için de kilit gerekiyor mu? Gerekiyorsa decline bağlantısına HMAC (`subject`) eklemek bir token formatı değişikliği (NG-42); karar sahibinde.

## Sonraki adım
- `E2E_PORT=<boş port> git push -u origin task/ng-513` — pre-push gate kuyrukta (şu an 4 iş bekliyor, kilit `task/ng-520` gate'inde). Gate sonucu bu rapora eklenmeli.
- PR açılmadı; #575 birleşince lider ayrıca verecek.
- Gate sonucu yazılınca: "gate: GEÇTİ/KALDI" satırı bu dosyaya ayrı commit ile eklenecek.
