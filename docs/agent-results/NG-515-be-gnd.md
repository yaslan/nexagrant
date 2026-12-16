# NG-515 — Oturum açıkken başka Google hesabıyla girişte hesaplar sessizce birleşiyor (be-gnd)

**Hüküm:** DÜZELTİLDİ — oturum açıkken farklı e-postalı bir Google hesabı artık oturumdaki kullanıcıya bağlanmıyor; `/tr|en/giris?error=signed_in_as_other` ile reddediliyor ve hiçbir `Account` satırı yazılmıyor. Fail→pass kanıtı gerçek Auth.js callback'i + izole DB üzerinde alındı. lint, typecheck, i18n:check ve tam vitest yeşil. Commit atıldı, **push edilmedi** (lider talimatı); pre-push gate bu yüzden koşulmadı.

- Kart: TASK-MXEVBEQ0LM0P5 · Dal: `task/ng-515` (origin/dev `43aaf26eb` üstünde) · Worktree: `~/alan/FONBRIDGE-ng515`
- İzole DB: `pgvector/pgvector:pg16` konteyneri `ng515-pg`, `127.0.0.1:5515/fabrika_test_ng515` (`pnpm db:setup` ile kuruldu). Canlı DB'ye dokunulmadı.
- **Platform:** Linux'ta doğrulandı (Windows 11 üstünde WSL2 Ubuntu 24.04, Node + Postgres 16). Değişiklik sunucu tarafında, web, tarayıcıdan bağımsız: platforma bağlı kod yolu yok (süreç, dosya yolu, kabuk yok). Yalnız çerez adı ve JWT çözme var; ikisi de Auth.js'in kendi sabitleri. mac ve Windows'ta ayrıca koşulmadı; gerek yok, aynı Node kodu.

## Kök neden (keşif)
`@auth/core@0.41.3` `lib/actions/callback/handle-login.js` → `handleLoginOrRegister`:
1. İstekte oturum çerezi varsa JWT'yi `jwt.decode({ salt: cookieName })` ile çözüyor, sonra `user = getUser(session.sub)`.
2. OAuth hesabı (`provider + providerAccountId`) hiç bağlanmamışsa ve `user` doluysa **e-posta karşılaştırması yapmadan** `linkAccount({ ...account, userId: user.id })` çağırıyor.
3. `signIn` callback'i oturumu hiç almıyor (yalnız `user`/`account`/`profile`). Bu yüzden `decideOAuthSignIn` B'yi "yeni kayıt" sanıp geçiriyordu; ardından Auth.js B'yi A'ya bağlıyordu.

08.12'deki canlı durum bununla birebir aynı: A ("Yasin Aslan") oturumu açıkken `fonbridge.com@gmail.com` ile Google girişi yapıldı. A'ya ikinci bir `google` Account satırı eklendi, B için kullanıcı hiç oluşmadı.

## Düzeltme (seçilen yol: reddet + "önce çıkış yapın")
- `src/lib/oauth-registration.ts`
  - Yeni hata kodu `OAUTH_SIGNIN_ERROR.signedInAsOther = 'signed_in_as_other'`.
  - Yeni isteğe bağlı bağımlılık `readSignedInUser()`.
  - `decideOAuthSignIn` içinde, "hesap zaten bağlı mı" kontrolünden sonra şu kural çalışıyor: tarayıcıda oturum varsa ve sağlayıcı e-postası oturumdaki kullanıcının e-postasıyla eşleşmiyorsa (küçük/büyük harf ve baştaki/sondaki boşluk dışında) giriş reddedilir. İki taraftan birinde adres yoksa da reddedilir (fail-closed). Davet çerezi harcanır, istek `/<locale>/giris?error=signed_in_as_other` adresine yönlenir.
  - Aynı e-posta: aşağıdaki mevcut ADR-0006 yoluna düşüyor. Google `email_verified` vermezse `email_unverified` ile reddediliyor, verirse bağlanıyor. **ADR-0006 kuralı korundu.**
- `src/lib/auth.ts`: `readSignedInUser` eklendi. Auth.js'in okuduğu çerezi aynı yoldan okuyor: `__Secure-authjs.session-token` / `authjs.session-token`, parçalı `.0/.1…` hâli dahil. Aynı secret (`authSecret()`, `src/lib/env.ts`) ve aynı salt ile çözüyor, sonra `sub` üzerinden `User` satırını okuyor. Çözülemeyen çerez ya da bulunmayan kullanıcı → `null`; bu durumda Auth.js de bir şey bağlamıyor. DB hatası → `{ email: null }` → reddediliyor (fail-closed). `signIn` callback'inde deps'e bağlandı. **Google sağlayıcı parametrelerine dokunulmadı** (NG-514'ün alanı).
- i18n: `Auth.signInError.signed_in_as_other` iki dilde eklendi.
  - TR: "Bu tarayıcıda başka bir hesapla oturum açık. Önce çıkış yapın, sonra diğer hesapla giriş yapın."
  - EN: "Another account is signed in on this browser. Sign out first, then sign in with the other account."
- `src/app/[locale]/(public)/login/AuthCard.tsx`: bilinen kodlar listesine `signed_in_as_other` eklendi (tek satır). Bu olmadan mesaj genel hata metnine düşüyordu. Giriş sayfası oturum açık kullanıcıyı yönlendirmiyor, dolayısıyla mesaj görünüyor.

**Neden "eski oturumu kapatıp yeni hesapla ayrı giriş" değil:** Auth.js oturum çerezini `signIn` callback'inden önce, isteğin kendisinden okuyor. Callback içinden çerezi silmek o isteğin bağlamasını durdurmuyor. Durdurmak için adapter'ın `getUser`/`linkAccount` davranışını değiştirmek gerekirdi; bu, ADR-0006'nın doğrulanmış e-postayla bağlama yolunu da etkiliyor ve daha riskli. Ayrıca ortak bilgisayarda A'nın oturumunu habersiz kapatıp B'yle açmak da sürpriz bir davranış olurdu. Açık bir ret ve "önce çıkış yapın" mesajı en dar ve en öngörülebilir değişiklik.

**Kapsam dışı bırakılan:** B'nin Google hesabı zaten başka bir kullanıcıya bağlıysa (canlıdaki bozuk satır gibi), oturum açıkken yapılan girişi Auth.js'in kendisi `OAuthAccountNotLinked` ile reddediyor; burada bir şey değiştirilmedi. Oturum yokken B ile giriş, canlıdaki yanlış satır yüzünden hâlâ A'yı açar. Canlı veri düzeltmesi (o satırın silinmesi) kart gereği **yapılmadı**; patron onayıyla lider ya da devops yapacak.

## Testler (fail → pass, ham çıktı)
Eklenenler:
- `tests/oauth-registration.test.ts`: 8 birim testi (`decideOAuthSignIn with someone already signed in (NG-515)`).
- `tests/oauth-registration.live.test.ts`: gerçek Auth.js callback rotası + uygulamanın `authConfig`'i + sahte Google + `fabrika_app` (RLS) ile 2 senaryo. Oturum çerezi Auth.js'in kendi `encode`'u ile üretiliyor.
- `tests/auth-card-signin-errors.test.tsx`: mesaj TR/EN gösteriliyor.

RED (düzeltmeden önce, aynı testler):
```
NG-515 signed-in other account: 302 http://localhost:3000; Account rows on A: 1
 × NG-515: signed in as A, Google account B with another address is refused and no Account row is written
 ✓ NG-515: signed in as A, a Google account with A's own verified address still links to A
 × a Google account with another address is refused: sign out first
 × refused even when B would be a fresh registration with a parked acknowledgement
 × the refusal lands on the invite locale when one is parked
 Tests  4 failed | 6 passed
```
`Account rows on A: 1`: B'nin Google hesabı A'ya bağlandı, canlıdaki olayın yeniden üretimi.

GREEN (düzeltmeden sonra; oauth-registration birim + canlı, kart, invitation-accept canlı + birim):
```
NG-515 signed-in other account: 302 http://localhost:3000/tr/giris?error=signed_in_as_other; Account rows on A: 0
 Test Files  5 passed (5)
      Tests  97 passed (97)
exit=0
```
Canlı testte ayrıca B için `User` yok, B'nin `providerAccountId`'si için `Account` yok ve oturum çerezi set edilmedi. Aynı e-postayla bağlama ile normal kayıt ve giriş testleri (mevcut 20+ canlı test) yeşil.

## Kapı kontrolleri (izole DB'de)
```
pnpm lint        exit=0
pnpm typecheck   exit=0
pnpm i18n:check  exit=0  (✅ both catalogs agree …)
pnpm test        exit=0  Test Files 742 passed | 4 skipped (746) · Tests 10524 passed | 76 skipped
```
Tam `pnpm gate` (e2e dahil) ve pre-push koşulmadı: lider "commit at, push etme" dedi. Kartın DoD'undaki "dal push'lu" maddesi PR'ı açacak lidere kaldı.

## NG-514 ile çakışma
NG-514 (`a8d3f8b0d`) yalnız Google sağlayıcısına `authorization: { params: { prompt: "select_account" } }` ekliyor. Benim hunk'larım import'lar, `readSignedInUser` ve `signIn` deps; birbirinden ayrı. Metin çakışması beklemiyorum, rebase lidere kaldı.

## Kapanış
- `docker rm -f ng515-pg` iş bitince (lider dalı aldıktan sonra) çalıştırılabilir; şimdilik doğrulama tekrarı için ayakta bırakıldı.
