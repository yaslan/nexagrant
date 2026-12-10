# NG-510 fix1 — PR #580 inceleme bulguları (coe-gnd)

**Kart:** TASK-MXEN57KSLI6PZ (NG-510) · **Dal:** `task/ng-510` · **Kod commit:** `5fd55134` (`fix(llm): bound settle/refund lock wait; no generic settle floor (NG-510 fix1)`) · **Önceki:** `714ba5b1`
**Platform beyanı:** Linux (Ubuntu 24.04, WSL2). Testler ve gate WSL içinde koştu; Windows'ta koşmadı.
**Birleştirme:** YAPILMADI. PR #580 yalnız güncellenir.

## Hüküm

**Fix1 tamam: B-1, Ö-1, Ö-3, Ö-5 kapandı; Ö-2 ve Ö-4 kapsam dışı bırakıldı.** Lint, typecheck, tam birim paketi (10729 test) ve izole DB'li pre-push gate (11/11 adım `çıkış 0`) yeşil. Commit `5fd55134` dala pushlandı; PR #580 güncel. Birleştirme yapılmadı.

## Ne yapıldı — bulgu bazında

| Bulgu | Durum | Not |
|---|---|---|
| **B-1** GENERIC_SETTLE_FLOOR sabit dev zamanına bağlıydı | **Kapandı** | `GENERIC_SETTLE_FLOOR = null` (fail-closed). Genel modüllerde `--since` kabul edilmez, tarama başlamaz. Test iddiası ("NG-501 merge zamanı") kaldırıldı; enjekte taban testleri eklendi. `docs/RELEASE_CHECKLIST.md` §3.1 altına madde 0b eklendi (genel modüller için `--apply`, taban canlı deploy zamanına ayarlanmadan yasak). `docs/INNGEST_SETUP.md` taban metni güncellendi. |
| **Ö-1** settle/refund transaction'larında kilit beklemesi sınırsız | **Kapandı (yalnız settle/refund)** | `boundLockWait(tx)`: `set_config('lock_timeout', '240000ms', true)` (transaction-local), `SETTLE_LOCK_WAIT_MS = 4 dk` (`RECONCILE_TAIL_MS` 5 dk'nın altında). `releaseCallCredits`, settle bloğu ve `refundOrphanReservation` bunu `lockTenantCredits`'ten önce çağırır. **Açık:** `lockTenantCredits`'i başka çağıranlar (M17/M18 vb.) hâlâ sınırsız bekler. Bu fix1 kapsamı dışında bırakıldı. |
| **Ö-2** kesilen çağrıda AiUsageLog | **Kapsam dışı — dokunulmadı** | Devir: kapsam dışı. |
| **Ö-3** `assertSinceAllowed` undefined taban | **Kapandı** | `settleFloor` ve `assertSinceAllowed` varsayılan parametre almıyor; `undefined` açıkça `null`'a çevriliyor ve fail-closed. Birim testi: `undefined` → "GENERIC_SETTLE_FLOOR is unset". |
| **Ö-4** NG-507 dalı | **Kapsam dışı — dokunulmadı** | Devir: kapsam dışı. |
| **Ö-5** deadline'sız çağrı ~10 dk kesilme, backoff taşması | **Kapandı (davranış testi)** | Sahte saatle: deadline yokken gövde ~10 dk'da kesiliyor, tek refund, settle yok. Backoff: 1. deneme sınırdan 100 ms önce başarısız, sınırdan sonra uyanıyor; 2 fetch, geç kalma ≤ `LLM_RETRY_OVERSHOOT_MS` (7 sn), tek refund. Kesilme anı `Date.now()` ile reject işleyicisinde ölçülüyor (önceki hatalı ölçüm düzeltildi). |

## Kanıt (ham çıktı)

**Lint ve typecheck** (WSL, `~/alan/FONBRIDGE-ng510`):
```
lint_exit=0
typecheck_exit=0
$ tsc --noEmit
```
(İlk typecheck hatası: testlerde tek argümanlı `assertSinceAllowed(...)` çağrıları — varsayılan kaldırıldığı için 4 yer. Açık taban verilerek düzeltildi; sonra yeşil.)

**Hedef testler:**
```
 ✓ src/lib/ai-reservation-guards.test.ts (6 tests)
 ✓ src/lib/ai-reservation-reconcile.test.ts (39 tests)
 ✓ src/lib/llm.settle.test.ts (6 tests)
 ✓ src/lib/llm.total-limit.test.ts (10 tests)
 ✓ src/lib/llm.generate.test.ts (52 tests)
 ✓ src/lib/llm.refund.test.ts (6 tests)
 Test Files  6 passed (6)
      Tests  119 passed (119)
```

**Tam birim paketi** (`pnpm test`): `Test Files  761 passed | 4 skipped (765)` · `Tests  10729 passed | 76 skipped (10805)` (pnpm test çıkışı 0). stderr'deki satırlar beklenen hata-yolu testlerinin günlükleri; başarısızlık değil.

**Veritabanı kurulumu** (izole): `db-setup: done (127.0.0.1:55510/fabrika_test_ng510)`, `db_setup_exit=0`. DB adı `fabrika` değil; port 5433/3000 kullanılmadı.

**Mutasyon kanıtı** (her biri sonrası dosya yedekten geri alındı; `cmp` ile bayt-bayt aynı, `MUTATION` işareti yok):

- *O-2 guard kaldırıldı* (`settleFloor === null` kontrolü `if (false)` yapıldı):
  ```
  mut_o2_exit=1
  Test Files  1 failed (1)
       Tests  7 failed | 32 passed (39)
  ```
  Kırılan testler: "refuses M2 with since = the M17/M18 marker while the generic floor is unset", "the production generic floor is unset (NG-510 B-1)", "an undefined generic floor is fail-closed (NG-510 Ö-3)", "a mixed list is refused …", "an unknown module has no floor and is refused", ve Ö-2 reconcile seviyesindeki iki test.

- *total-limit kaldırıldı* (`deadlineAt === undefined ? limit` → `Number.MAX_SAFE_INTEGER`):
  ```
  mut_limit_exit=1
  Test Files  1 failed (1)
       Tests  6 failed | 4 passed (10)
  ```
  Kırılan testler: "with no caller deadline, the call is limited to LLM_CALL_TOTAL_MS", "builds its request signal from LLM_CALL_TOTAL_MS", "a caller that reserved already … limited the same way", "trickling answer is cut at LLM_CALL_TOTAL_MS", "a retry that wakes after the limit ends at most LLM_RETRY_OVERSHOOT_MS late", "lock_timeout is set … ahead of the advisory lock".

  Not: önceki oturumda aynı mutasyon 4 kırmızı olarak raporlanmıştı; bu koşuda sayı 6. Burada yeniden üretilen ham sayılar esas alınmıştır.

**Geri alma doğrulaması:** `RESTORED_BYTE_IDENTICAL`, `MUTATION isareti yok`, `git status --short` boş.

## Değişen dosyalar (commit `5fd55134`, 8 dosya, +228 −36)

- `src/lib/llm-limits.ts` — `SETTLE_LOCK_WAIT_MS`
- `src/lib/llm.ts` — `boundLockWait`, settle/release çağrı sırası
- `src/lib/ai-reservation-reconcile.ts` — `GENERIC_SETTLE_FLOOR = null`, `settleFloor`/`assertSinceAllowed` açık taban, `refundOrphanReservation` kilit sınırı
- `src/lib/ai-reservation-reconcile.test.ts` — B-1, Ö-3, Ö-2 ve kilit sırası testleri
- `src/lib/llm.total-limit.test.ts` — Ö-5 sahte saat testleri, Ö-1 kilit sırası testi
- `scripts/run-ai-reservation-reconcile.ts` — `GENERIC_SETTLE_FLOOR` ile `assertSinceAllowed` çağrısı
- `docs/RELEASE_CHECKLIST.md` — §3.1 madde 0b
- `docs/INNGEST_SETUP.md` — genel taban metni

## Riskler

- **Genel modüller şu an kapalı.** `GENERIC_SETTLE_FLOOR = null` olduğu sürece M2/M6/M7/M9/M10 için yetim rezervasyon taraması çalışmaz (fail-closed). Bu bilinçli; ama bu PR birleşince canlı taramanın genel modüller için devre dışı kaldığı anlaşılmalı. Taban ayrı bir PR'da, canlı deploy zamanına göre konmalı.
- **`lockTenantCredits` diğer çağıranlarda sınırsız.** Yalnız settle/refund sınırlandı.
- **Hata mesajı eski kalmış:** `src/lib/ai-reservation-reconcile.ts` (~satır 107) "the generic settle lands with the NG-501 merge, pick the floor after it" diyor. Taban artık null olduğu için ifade yanıltıcı; düzeltilmesi küçük bir metin işi, bu fix1 kapsamında değiştirilmedi.
- **Kapsam uyuşmazlığı:** Kart açıklaması (özgün NG-510 kapsamı) ile devir metni (fix1 bulguları) farklı. Bu koşuda devir metni esas alındı.

## Açık sorular

- Ö-2 (kesilen çağrıda AiUsageLog) ve Ö-4 (NG-507 dalı) ne zaman ele alınacak? Devir bunları kapsam dışı bıraktı; kart sahibinden karar bekleniyor.
- `lockTenantCredits` için diğer çağıranlarda da sınır konsun mu? Konulursa ayrı bir iş olarak mı?

## Push ve gate

- Yerel commit: `5fd55134` (`git commit -- <yollar>`, `git add -A` yok, Co-Authored-By satırı eklendi).
- Push: `E2E_PORT=55530 git push -u origin task/ng-510` — pre-push hook tam `pnpm gate` koşturur; izole DB `127.0.0.1:55510/fabrika_test_ng510`.
- Gate kuyruğu: kilidi `task/ng-521`, sonra `task/ng-512`, sonra `task/ng-502` tuttu; kuyrukta ~2 sa 14 dk bekledi. Kilit silinmedi; `FONBRIDGE_GATE_LOCK_HELD` set edilmedi.
- **Push sonucu:** `To https://github.com/yaslan/nexagrant.git` · `714ba5b1..5fd55134  task/ng-510 -> task/ng-510` · `push_exit=0`.
- **Gate (pre-push, izole DB):** 11 adımın tamamı `çıkış 0`:
  ```
  1. pnpm db:generate        1550 ms  çıkış 0
  2. pnpm lint              25227 ms  çıkış 0
  3. pnpm typecheck          4338 ms  çıkış 0
  4. pnpm test              70160 ms  çıkış 0
  5. pnpm i18n:check         1712 ms  çıkış 0
  6. pnpm rls:check           403 ms  çıkış 0
  7. pnpm rls:bypass-check    676 ms  çıkış 0
  8. pnpm rls:verify --require-db 1149 ms  çıkış 0
  9. pnpm db:rls-role         383 ms  çıkış 0
  10. pnpm test:e2e      2031293 ms  çıkış 0
  11. pnpm alerts:check      5562 ms  çıkış 0
  ```
- **`git ls-remote origin task/ng-510`:** `5fd55134969b40bc2ceaa21297c41884af6ddd8f refs/heads/task/ng-510` — yerel `HEAD` ile aynı.
- **PR #580:** aynı dal üzerinde güncellendi (yeni commit `5fd55134`). Birleştirme yapılmadı.

## Sonraki adım

1. Bu sonuç dosyası commit edilip aynı dala pushlanacak (gate yeniden koşar; kuyrukta bekleyebilir).
2. `ng510-pg` konteyneri iş bitince `docker rm -f ng510-pg`.
3. Açık maddeler (Ö-2, Ö-4, `lockTenantCredits` diğer çağıranlar, hata mesajı metni) kartta ayrı izlenmeli.
