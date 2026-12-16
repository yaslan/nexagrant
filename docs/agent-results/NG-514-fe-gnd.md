Hüküm: İNCELEMEYE HAZIR — B1 (rapor PR dalında) ve B2 (gerçek Location ile kanıt) kapatıldı; birleştirme lidere ait.

# NG-514 — Google ile girişte her seferinde hesap seçtir (prompt=select_account)

Kart: TASK-MXEUPVUYJTJVK · Sprint: NG-S1-FAZ3-ORTAK · Ajan: fe-gnd · Dal: `task/ng-514` · Kod commit'i: `a8d3f8b0` · İnceleme: `REVIEW-NG514-crw-gnd.md` (PR #571)

## Ne yapıldı

- `src/lib/auth.ts` Google sağlayıcısına `authorization: { params: { prompt: "select_account" } }` eklendi (kod commit'i `a8d3f8b0`, bu fix turunda KOD DEĞİŞMEDİ).
- Birim testi `src/lib/auth-google-prompt.test.ts`: `prompt === 'select_account'` ve mevcut seçeneklerin korunması.
- `signIn` callback'i, ADR-0006 e-posta bağlama kuralı (`allowDangerousEmailAccountLinking: true`) ve çıkış akışı değişmedi.

## İnceleme bulgularına karşılık

| Bulgu | Durum | Kanıt |
|---|---|---|
| B1 — rapor PR dalında yok | Kapatıldı: bu rapor dal üzerine commit'lendi, hüküm satırı en üstte | Bu dosya; commit bilgisi aşağıda |
| B2 — `prompt` eklenince varsayılan Google parametreleri düşüyor mu? | Kapatıldı: gerçek yerel 302 `Location` başlığında `response_type=code`, `scope=openid+profile+email`, `code_challenge` + `code_challenge_method=S256` birlikte görünüyor. `access_type` yok; Auth.js Google için varsayılan göndermiyor, eklenmedi. | Aşağıda "2. Location" |
| O1 — test 2 koruma testi | Not alındı: test 2 eski kodda da geçer; fail→pass kanıtı olarak test 1 kullanıldı. | "1. Fail → pass" |

## Kanıt (ham çıktı)

### 1. Fail → pass (birim testi, vitest v4.1.11, WSL Ubuntu 24.04)

Fail tarafı: `src/lib/auth.ts` geçici olarak `a8d3f8b0~1` (prompt yok) haline getirildi, test koşuldu, sonra `git checkout -- src/lib/auth.ts` ile geri alındı (`git diff HEAD --stat -- src/lib/auth.ts` boş).

```
 ❯ src/lib/auth-google-prompt.test.ts (2 tests | 1 failed)
   × passes prompt=select_account in the Google authorization params  680ms
   ✓ keeps the existing Google provider options next to the prompt     5ms
AssertionError: expected undefined to be 'select_account' // Object.is equality
- Expected: "select_account"
+ Received: undefined
 Test Files  1 failed (1)
      Tests  1 failed | 1 passed (2)
rc=1
```

Pass tarafı: düzeltilmiş `auth.ts`, aynı test + mevcut auth testleri:

```
 ✓ src/lib/auth-secret.test.ts (7 tests)
 ✓ src/lib/auth-google-prompt.test.ts (2 tests)
     ✓ passes prompt=select_account in the Google authorization params  960ms
 ✓ src/lib/auth-callbacks.test.ts (32 tests)
 Test Files  3 passed (3)
      Tests  41 passed (41)
rc=0
```

### 2. Location (yerel gerçek sunucu, POST /api/auth/signin/google)

Sunucu: `next dev -p 3101` (izole worktree `FONBRIDGE-ng514`, izole DB `ng514-pg` 127.0.0.1:5520). CSRF token `/api/auth/csrf` üzerinden alındı, sonra Google girişi POST edildi.

Tam `Location` satırı (`client_id` yerel doğrulama için sahte değer; gerçek Google hesabıyla giriş yapılmadı, kart bunu zorunlu tutmuyor):

```
location: https://accounts.google.com/o/oauth2/v2/auth?response_type=code&client_id=<sahte>&redirect_uri=http%3A%2F%2Flocalhost%3A3101%2Fapi%2Fauth%2Fcallback%2Fgoogle&prompt=select_account&scope=openid+profile+email&code_challenge=oXcJgiY1mXDoIamQ061R-tXgNuxJcywo_Dx4HYZRgTA&code_challenge_method=S256
```

Parametre kontrolü: `response_type=code` VAR · `prompt=select_account` VAR · `scope=openid+profile+email` VAR · `code_challenge` VAR · `code_challenge_method=S256` VAR · `access_type` YOK (beklenen: Auth.js Google için varsayılan göndermez, eklenmedi).

### 3. Lint, typecheck

```
$ eslint
lint rc=0
$ tsc --noEmit
typecheck rc=0
```

### 4. Pre-push gate

Pre-push kancası (`githooks/pre-push`) belge-yalnız değişiklikte lint + i18n koşar; kod dokunulmadığı için bu commit'lerde tam gate yerine bu yol kullanıldı. Belge-yolu kapısı (bu turda, lokal):

```
✅ i18n check passed: both catalogs agree, every key used in src/ resolves, and no file gained hard-coded text.
i18n rc=0
lint rc=0
```

Push'taki pre-push çıktısı (`PUSH_RC`) push sonrasında ayrıca kaydedilir.

Önceki turda (kod commit'i `a8d3f8b0` push'u) tam gate koştu: birim testleri `601 passed | 4 skipped (605)` dosya, `8371 passed | 62 skipped (8433)` test; i18n denetimi "passed"; `PUSH_RC=0`. Uzak dal: `git ls-remote` → `a8d3f8b0…` (bu fix turu commit'leri push edildikten sonra PR #571 CI'ı yeniden koşar).

## Değişen dosyalar (bu fix turu)

- `docs/agent-results/NG-514-fe-gnd.md` (bu rapor, üzerine yazıldı)
- `docs/agent-results/NG-514-fe-gnd-fix1.md` (inceleme bulgularının sonuç dosyası)
- Kod değişikliği YOK (`src/lib/auth.ts` ve test dosyası `a8d3f8b0`'daki hâlinde).

Commit dışında bırakılanlar: worktree'deki 76 dosyanın yalnız mod (çalıştırma biti) farkı; içerik farkı yok (`0 insertions, 0 deletions`).

## Riskler

- O2 (inceleme): `prompt=consent` → `select_account` geçişinde Google refresh token'ı yalnız onay ekranında veriyor. Kod tabanında refresh token kullanımı yok (`src/actions/user/export-data.ts:102` yalnız sağlayıcı bağlantısını dışa aktarıyor); bugün etki yok. Gelecekte refresh token kullanılırsa hatırlanmalı.
- O3 (inceleme): davet kabulünde farklı Google hesabı `email_mismatch` ile reddediliyor (`src/lib/invitations/accept.ts:262`). Güvenli davranış; kullanıcıya gösterilen mesajın yönlendirme içerip içermediği ayrı UX kontrolü (bu turda kapsam dışı).
- Ortam: Windows yerel pnpm `copy_on_write` panic verdi; her şey WSL içinde koşuldu. Önceki turda worktree git admin dizini kaybolmuştu; bu turda worktree sağlam.

## Açık sorular

- Yok. `prompt=select_account` kartta açıkça istenen değer.

## Platform beyanı

- Platform: **web** (tarayıcıdan bağımsız). Doğrulama Windows ana makinede WSL2 Ubuntu 24.04 (Linux) içinde yapıldı.
- macOS: koşulamadı (bu makinede macOS yok). Değişiklik yalnız NextAuth Google sağlayıcısının yapılandırma nesnesi; platforma bağlı kod yolu yok.

## Sonraki adım

- Lider PR #571'i yeniden inceler ve CI'ı kontrol eder. Birleştirme yapılmadı.
