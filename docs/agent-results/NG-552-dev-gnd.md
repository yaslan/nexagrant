# NG-552 — abonelik yenileme isteği: zamanlama eşitliği ve eksik testler (dev-gnd)

**Hüküm:** Bitti: Ö-R1, Ö-R2 ve Ö-R3 kırmızıdan yeşile kanıtlandı; tam gate (11/11) çıkış 0; push ve taslak PR #610 (dev'e, merge edilmedi).

**Kart:** TASK-MXK5X542RC8SY · **Dal:** `task/ng-552` (base `origin/dev` 5a66d1fc) · **Commit:** `3d84d10c` (kod) · **PR:** #610 (taslak)
**Platform:** Linux (WSL Ubuntu-24.04). Değişiklik saf sunucu kodu; mac/Windows'ta platforma bağlı yol yok, orada koşulmadı.

## Ne yapıldı
- **Ö-R1:** `src/app/api/email/resubscribe-request/route.ts` — engelli/engelsiz adres aynı işi yapıyor (aynı DB okumaları, aynı imza, aynı yapılandırma kontrolü); yalnız engelli + yapılandırılmış ise posta (beklenmeden). `reportMailNotConfigured` yanıt hazırlandıktan sonra, beklenmeden çalışır.
- **Ö-R2:** `opt-out-clock-and-lift.test.ts` — uygulama saati DB saatinin gerisindeyken iat ≥ DB saati testleri.
- **Ö-R1 birim testi:** yeni `src/lib/email/__tests__/resubscribe-request-route.test.ts`.
- **Ö-R3:** mevcut canlı test kapı mutasyonunu yakalıyor (kod değişmedi, kanıt ayrı).

## Kanıt (ham çıktı)
**Ö-R1 — kırmızı (önceki kod):**
```
AssertionError: expected { resubscribeBlocked: 1, …(4) } to deeply equal { resubscribeBlocked: 1, …(4) }
- "invitationMailBaseUrl": 0,  + "invitationMailBaseUrl": 1,
- "resubscribeIssuedAt": 0,   + "resubscribeIssuedAt": 1,
- "smtpMailer": 0,            + "smtpMailer": 1,
Error: Test timed out in 30000ms.   (SMTP yok testi: rapor beklendiği için yanıt gelmedi)
```
**Ö-R1 — yeşil:** `resubscribe-request-route.test.ts (2 tests)`, `opt-out-clock-and-lift.test.ts (18)`, `resubscribe-request-mail.test.ts (3)` → **Tests 23 passed (23)**.

**Ö-R2 — kırmızı (mutasyon: `resubscribeIssuedAt` = `Date.now()`):**
```
AssertionError: expected 1796896740000 to be greater than or equal to 1796896800000
```
**Ö-R2 — yeşil (gerçek kod):** `opt-out-clock-and-lift.test.ts (18 tests) passed`.

**Ö-R3 — kapı kaldırıldı (`if (blocked && link && send)` → `blocked !== undefined`):**
```
× an unblocked address gets the same answer and no mail
AssertionError: expected "vi.fn()" to be called 1 times, but got 2 times
Tests 1 failed | 9 passed (10)
```
**Ö-R3 — kapı geri konunca:** `tests/email-resubscribe-b1.live.test.ts (10 tests) passed`.

**Lint / typecheck / unit (yerel, gerçek çıkış kodları):** `LINT_EXIT=0`, `TYPECHECK_EXIT=0`, `UNIT_EXIT=0`.

**Tam gate (pre-push, `E2E_PORT=3552`, DB `fabrika_test_ng552`):** 11/11 adım çıkış 0 — db:generate, lint, typecheck, test (795 dosya geçti, 4 atlandı), i18n:check, rls:check, rls:bypass-check, rls:verify --require-db, db:rls-role, test:e2e (848 geçti), alerts:check (açık alarm öksüz değil). `PUSH_EXIT=0`.

**Uzak doğrulama:** `git ls-remote origin refs/heads/task/ng-552` → `3d84d10c8c309847813a70d10fe52119251b1889` (= yerel HEAD).

## Değişen dosyalar
- `src/app/api/email/resubscribe-request/route.ts`
- `src/lib/email/__tests__/opt-out-clock-and-lift.test.ts`
- `src/lib/email/__tests__/resubscribe-request-route.test.ts` (yeni)
- `docs/agent-results/NG-552-dev-gnd.md` (bu rapor)

## Riskler
- `reportMailNotConfigured` artık her istekte (engelli/engelsiz) yanıttan sonra çağrılıyor; yapılandırma eksikse her istekte uyarı kaydı yazılır (dedupe var). Koşul adrese bağlı değil, bu bir sızıntı değil ama yazma sayısı arttı.
- `CONTACT_SUBJECT_HASH_KEY` yoksa yol değişmedi (yalnız log).

## Açık sorular
- Brief'te rapor yolu iki yerde geçiyor: `D:\agentdesk/docs/agent-results/...` ve repo içi `docs/agent-results/...`. Görev "yalnız FONBRIDGE-dev'e dokun" dediği için repo içi yol kullanıldı; D:\agentdesk'e dokunulmadı.

## Sonraki adım
- PR #610 gözden geçirme ve merge (merge yapılmadı; kullanıcı/onay bekleniyor).
