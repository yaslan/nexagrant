# NG-514 — Google ile girişte her seferinde hesap seçtir (prompt=select_account)

Kart: TASK-MXEUPVUYJTJVK · Sprint: NG-S1-FAZ3-ORTAK · Ajan: fe-gnd · Dal: `task/ng-514` · Commit: `a8d3f8b0`

## Ne yapıldı

- `src/lib/auth.ts` içindeki Google sağlayıcısına `authorization: { params: { prompt: "select_account" } }` eklendi. Mevcut seçenekler (`clientId`, `clientSecret`, `allowDangerousEmailAccountLinking: true`) aynen kaldı.
- Yeni birim testi `src/lib/auth-google-prompt.test.ts`: Google sağlayıcısına geçen seçeneklerde `prompt === 'select_account'` olduğunu ve mevcut seçeneklerin korunduğunu doğrular.
- `signIn` callback'ine, ADR-0006 e-posta bağlama kuralına ve çıkış akışına dokunulmadı.

## Kanıt (ham çıktı)

### 1. Fail → pass (birim testi)

Düzeltme öncesi (`prompt` yok), `vitest run src/lib/auth-google-prompt.test.ts`:

```
 ❯ src/lib/auth-google-prompt.test.ts (2 tests | 1 failed)
   × passes prompt=select_account in the Google authorization params
   ✓ keeps the existing Google provider options next to the prompt
 AssertionError: expected undefined to be 'select_account' // Object.is equality
 Tests  1 failed | 1 passed (2)
```

Düzeltme sonrası, aynı test + mevcut auth testleri (`auth-callbacks`, `auth-secret`):

```
 ✓ src/lib/auth-secret.test.ts (7 tests)
 ✓ src/lib/auth-google-prompt.test.ts (2 tests)
 ✓ src/lib/auth-callbacks.test.ts (32 tests)
 Test Files  3 passed (3)
      Tests  41 passed (41)
```

### 2. Yerel yönlendirme URL'sinde `prompt=select_account`

İzole worktree (`FONBRIDGE-ng514`), izole DB (`ng514-pg`, `127.0.0.1:5520`, DB `ng514`), yerel sunucu `127.0.0.1:3101`. `POST /api/auth/signin/google` (Google girişinin tetiklediği istek):

```
HTTP/1.1 302 Found
location: https://accounts.google.com/o/oauth2/v2/auth?response_type=code&client_id=local-verify-client-id.apps.googleusercontent.com&redirect_uri=http%3A%2F%2Flocalhost%3A3101%2Fapi%2Fauth%2Fcallback%2Fgoogle&prompt=select_account&scope=openid+profile+email&code_challenge=...&code_challenge_method=S256
```

Not: `client_id` yerel doğrulama için sahte bir değerdir (`.env` yalnız bu worktree'de); gerçek Google hesabıyla giriş yapılmadı, card bunu zorunlu tutmuyor.

### 3. Lint, typecheck, gate

- `pnpm lint` → rc=0
- `pnpm typecheck` → rc=0 (önce `pnpm db:generate` çalıştırıldı; Prisma client üretilmeden tip hataları çıkıyordu, kodla ilgisiz)
- `pnpm db:setup` → 7/7 adım tamamlandı
- Pre-push gate (`git push -u origin task/ng-514`, `--no-verify` yok): birim testleri `601 passed | 4 skipped (605)` dosya, `8371 passed | 62 skipped (8433)` test; i18n denetimi "passed"; push `PUSH_RC=0`.
- Uzak dal doğrulandı: `git ls-remote` → `a8d3f8b0d38bc0a66573041b71334f63e307b1fa refs/heads/task/ng-514`.

## Değişen dosyalar

- `src/lib/auth.ts` (+4 satır: Google `authorization.params.prompt`)
- `src/lib/auth-google-prompt.test.ts` (yeni)
- `docs/agent-results/NG-514-fe-gnd.md` (bu rapor)

## Platform beyanı

- Doğrulama: **Windows ana makinede WSL2 Ubuntu 24.04 (Linux)** içinde koşuldu.
- Windows yerel pnpm, `pnpm install` sırasında `copy_on_write` kütüphanesinde panic verdi (ortam sorunu; kodla ilgisiz). Bağımlılıklar bu yüzden WSL içinde kuruldu.
- macOS: koşulamadı (bu makinede macOS yok). Değişiklik yalnız NextAuth Google sağlayıcısının yapılandırma nesnesi; platforma bağlı kod yolu yok, Google OAuth URL'si tüm platformlarda aynı biçimde üretilir.

## Riskler

- Gate sırasında iki ortam sorunu yaşandı, ikisi de kodla ilgisiz:
  1. Önceki koşuda push, paylaşımlı gate kilidinde başka bir worktree'nin (`task/ng-496`) gate'ini bekledi ve oturum yeniden başlatılınca yarıda kaldı.
  2. Worktree'nin git admin dizini (`.git/worktrees/FONBRIDGE-ng514`) kayboldu; `m8/schema-contract` testi `git ls-files` boş dönünce düştü. Admin dizini elle yeniden oluşturuldu, indeks `git reset` (mixed) ile HEAD'den yenilendi; çalışma ağacına dokunulmadı. Olası neden: başka bir oturumun `git worktree prune` çalıştırması (doğrulanmadı).
- Worktree'de `core.fileMode` ayarına bağlı çalıştırma-biti (mode) farkları görünüyor (`deploy/*.sh` vb.); bunlar içerik değişikliği değil, commit'e dahil edilmedi.
- Yerel `.env` (`AUTH_GOOGLE_ID` sahte değer) yalnız bu worktree'de; commit'e girmedi (`.gitignore`).

## Açık sorular

- Yok. Karar gerektiren bir nokta görülmedi; `prompt=select_account` seçimi kartta açıkça istenen değer.

## Sonraki adım

- Lider PR'ı açar: `https://github.com/yaslan/nexagrant/pull/new/task/ng-514`.
- İsteğe bağlı: gerçek bir Google hesabıyla tarayıcıdan çıkış → giriş akışında hesap seçicinin açıldığını gözle doğrulamak (kartta zorunlu değil).
