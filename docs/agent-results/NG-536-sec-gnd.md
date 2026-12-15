# NG-536 — Davet-yalnız kayıt kapısı: F2 + F3 + Ö-1/Ö-2 test boşlukları

**Hüküm:** Kısmen bitti. Kod ve yerel tam gate yeşil (11/11), taslak PR #600 `dev`'e açık. CI run'ları henüz koşuyor (`i18n Check`, `CI`, `Accessibility Check`); sonuç yeşil olana kadar kart "tamam" sayılmaz.

**Tip:** feature-hardening (güvenlik sertleştirme + test boşluğu kapatma)
**Ajan:** SEC-NG (sec-gnd) · **Kart:** TASK-MXI7SYFEG6YWK · **Sprint:** NG-S1-FAZ3-ORTAK · **Proje:** nexagrant
**Platform beyanı:** Sunucu tarafı, platformdan bağımsız (Auth.js adaptörü + ortak yardımcı). Testler Windows ana makinede değil, WSL Ubuntu 24.04 worktree'sinde koştu; ortam: Docker pgvector/pg16 izole DB.
**Test edilen commit:** `ee2b1451` (`task/ng-536`, `origin/dev` = `6140d5be` üzerine)
**Push / PR:** `origin/task/ng-536` oluştu; taslak PR #600 → `dev`
**CI run id:** henüz yok (kuyrukta: `48847055242` i18n Check, `48847055150` CI, `48847055324` Accessibility Check). Yeşil olunca bu satır güncellenecek.

## Ne yapıldı

1. **F2 — adaptör ikinci kontrol** (`src/lib/auth.ts`, `safeAdapter.createUser`, düz kayıt dalı): `signupInviteOnly()` açıkken `registration refused: sign-up is invite-only (SIGNUP_INVITE_ONLY)` fırlatılır. Kontrol, `try` bloğunun **dışında**; böylece dış `catch` sahte kullanıcı döndüremez. Bayrak kapalıyken davranış değişmez.
2. **F3 — tek e-posta normalizasyonu** (`src/lib/oauth-registration.ts`): `normalizeSignupEmail(email) = email.trim().toLowerCase()`. Sağlayıcı e-postası, oturum e-postası, davet eşleşmesi ve adaptör `user.create` aynı fonksiyonu kullanır.
3. **Ö-1 — canlı test** (`tests/oauth-registration.live.test.ts`): bayrak açıkken, davet `Davetli@Example.COM` (karışık büyük/küçük) ve Google'dan `davetli@example.com` ile gerçek `readInvitationForSignIn` yolundan geçen kullanıcı kiracıya girer (`sessionSet === true`, üyelik = davet edilen kiracı).
4. **Ö-2 — render testi** (`tests/ng536-signup-closed-notice.test.tsx`, yeni): `signupClosed` false/undefined iken `data-testid="signup-closed-notice"` yok; true iken görünür.

Ek: adaptör canlı testleri — bayrak açıkken boş davetle `createUser` reddedilir ve satır oluşmaz; bayrak kapalıyken `"  UPPER "` → `upper` olarak saklanır.

## Kanıt (ham çıktı özetleri)

**Fail → pass** (`ng536-mut.sh`, çalıştırma çıktıları `~/ng536-keep/before.txt`, `after.txt`):
- origin/dev kodu (düzeltme yok): `Tests 3 failed | 40 passed (43)`, `Test Files 2 failed | 1 passed (3)` — başarısız olanlar:
  - `normalizeSignupEmail: trims and lowercases, nothing else` (import yok)
  - `adapter createUser with the flag on and nothing parked: refused, no user row`
  - `adapter createUser, flag off: the address is stored trimmed and lowercased`
- Düzeltme yerinde: `Test Files 3 passed (3)`, `Tests 43 passed (43)`.

**Dürüst not:** Ö-1 canlı testi ve render testi ile `an invitation matches the address whatever its case or spacing` testi origin/dev'de de geçiyordu. Bunlar mevcut davranışı korur (regresyon koruması); fail→pass kanıtı değil, mutant kanıtıdır.

**Mutantlar** (her biri tek değişiklik; her biri beklenen testte kırıldı; `RESTORED_OK` ile orijinal dosyalar geri yüklendi):

| Mutant | Değişiklik | Kırılan testler | Çıktı |
|---|---|---|---|
| F2 | `if (false && signupInviteOnly())` | adaptör refusal canlı testi | `1 failed | 42 passed` (`m-f2.txt`) |
| F3a | adaptörde `email: user.email` (normalize yok) | adaptör normalizasyon canlı testi | `1 failed | 42 passed` (`m-f3a.txt`) |
| F3b | `normalizeSignupEmail` küçük harf yapmıyor | 2 birim + Ö-1 canlı + adaptör normalizasyon | 4 FAIL (`m-f3b.txt`) |
| Ö-2 | `(signupClosed \|\| true)` | render testleri (3) | `3 failed | 40 passed` (`m-render.txt`) |

**Tam gate** (`git push` → `pre-push` kancası, `ee2b1451`, `~/ng536-keep/push2.log`):
```
✔ [1/11] pnpm db:generate ✔ [2/11] pnpm lint ✔ [3/11] pnpm typecheck
✔ [4/11] pnpm test ✔ [5/11] pnpm i18n:check ✔ [6/11] pnpm rls:check
✔ [7/11] pnpm rls:bypass-check ✔ [8/11] pnpm rls:verify --require-db ✔ [9/11] pnpm db:rls-role
✔ [10/11] pnpm test:e2e ✔ [11/11] pnpm alerts:check
PUSH_EXIT=0   [new branch] task/ng-536 -> task/ng-536
```

**İlk gate denemesi (düzeltildi):** `pnpm test` iki alakasız canlı dosyada (`admin-cordis-k2-replace-failed`, `jobs-enqueue-force`) düştü: DB adı `ng536`, `isThrowawayDbName` yazmayı reddetti. İzole DB adı `fabrika_test_ng536` yapıldı, `pnpm db:setup` yeniden koştu (exit 0), ikinci gate `pnpm test` dahil 11/11 yeşil. Kod değişikliği yok; yalnızca DB adı.

## Değişen dosyalar
- `src/lib/auth.ts` — F2 kontrolü, `normalizeSignupEmail` içe aktarımı, adaptör `user.create` normalizasyonu
- `src/lib/oauth-registration.ts` — `normalizeSignupEmail` (yeni, dışa açık), eşleşme ve sağlayıcı e-postası normalizasyonu
- `tests/ng531-signup-invite-only.test.ts` — büyük/küçük harf ve normalizasyon birim testleri
- `tests/oauth-registration.live.test.ts` — Ö-1 + adaptör refusal + adaptör normalizasyon (3 yeni canlı test)
- `tests/ng536-signup-closed-notice.test.tsx` — yeni render testi (Ö-2)
- `docs/agent-results/NG-536-sec-gnd.md` — bu rapor

## Riskler
- **R1 (açık, bu kartta düzeltilmedi): eski karışık büyük/küçük harfli e-posta satırları.** `userExistsByEmail` tam eşleşme yapıyor; normalizasyon yalnızca yeni yazımları düzeltir. Mevcut `User.email` satırlarında büyük harf varsa aynı kişi ikinci kez kaydolabilir (varsayım; üretim verisi doğrulanmadı). Öneri: salt-okunur sayım sorgusu + gerekirse veri göçü (ayrı kart).
- **R2 (kart dışı, NG-531 F1): üretim ortam değişkeni.** `deploy/vps/.env.prod.example` içinde `SIGNUP_INVITE_ONLY` varsayılanı boş; prod'da bayrak `true` yapılmadıkça kapı kapalı kalır. Canary olarak `SIGNUP_INVITE_ONLY=true` ayarlanmalı; bu değişiklik bu kartta yapılmadı.
- **R3 (kart dışı, F5):** davet üretim yetkisi bu kartın kapsamında değil.

## Açık sorular
- R1 için üretim verisinde mevcut büyük harfli e-posta sayısı nedir? (salt-okunur sayım gerekir; onay ve DB erişimi sahibinde.)

## Sonraki adım
1. CI run'larının (`i18n Check`, `CI`, `Accessibility Check`) yeşil olmasını bekle; run id'yi bu rapora ekle.
2. Taslak PR #600'ü onaya hazır duruma getir (taslaktan çıkarma kararı sende).
3. R1 için ayrı kart aç (veri sayımı + göç kararı).
