# NG-518 — Oturum JWT secret'ı tek kaynaktan (qa-gnd)

**Hüküm:** GEÇTİ (yerel commit `66d225ef`, dal `task/ng-518`). **Push YAPILMADI** — lider talimatı gereği; kart DoD'undaki "dal push'lu" maddesi bu nedenle işaretlenmedi.
**Tip:** güvenlik sertleştirme (rotasyonda NG-515 kontrolünün sessizce fail-open olmasının önlenmesi).
**Platform:** Windows 11 Pro 10.0.26300 + WSL Ubuntu-24.04 (testler WSL içinde koştu). Dokunulan kod (`src/lib/auth.ts`, `src/lib/env.ts`) sunucu tarafı; tarayıcıdan ve işletim sisteminden bağımsız.

## Ne yapıldı

- `src/lib/env.ts`: `authSessionSecret()` eklendi. Döndürdüğü tek değer: `AUTH_SECRET` (ya da `NEXTAUTH_SECRET`) + isteğe bağlı `AUTH_SECRET_PREVIOUS`. Liste `[current, previous]` biçimindedir; ilk anahtar imzalar, ikisi de çözer. Anahtar yoksa `null`.
- `AUTH_SECRET_PREVIOUS` env değişkeni eklendi (min 32 karakter, boşsa yok sayılır). Yalnız çözme (decode) için; imzalama için kullanılmaz.
- `src/lib/auth.ts`:
  - `authConfig.secret` artık `authSessionSecret() ?? undefined` (eskiden `process.env.AUTH_SECRET || process.env.NEXTAUTH_SECRET`, doğrudan `process.env` okuması kaldırıldı).
  - `readSignedInUser` (NG-515 "başka hesabı bağlama" kontrolü) aynı `authSessionSecret()` değerini kullanır. `readSignedInUser` test için `export` edildi.
- `tests/ng518-session-secret.test.ts` (yeni, 7 test): rotasyon (önceki anahtarla imzalı çerez kabul, yalnız-yeni anahtar modunda reddedilir), eşitlik regresyonu (`authConfig.secret` ile `authSessionSecret()` aynı), tek anahtar, boş `AUTH_SECRET` + `NEXTAUTH_SECRET` yedeği, hiç anahtar yokken `null`/boş.

**Kırmızı → yeşil:** rotasyon testi düzeltme öncesi `expected null to deeply equal { id: 'user-ng518-1', … }` ile düştü; `authSessionSecret()` bağlandıktan sonra 7/7 geçti.

## Kanıt (ham çıktı)

Tam vitest koşusu (düzeltilmiş worktree, log `/home/aslan/ng518-fulltest.log`):
```
✓ tests/oauth-registration.live.test.ts (24 tests) 2001ms
✓ src/modules/m8/server/schema-contract.test.ts (16 tests) 1744ms
✓ tests/auth-card-signin-errors.test.tsx (12 tests) 251ms
✓ tests/ng518-session-secret.test.ts (7 tests) 308ms
✓ tests/core-bare-guard.test.ts (4 tests) 337ms
✓ src/lib/invitations/accept.test.ts (18 tests) 12ms
 Test Files  743 passed | 4 skipped (747)
      Tests  10536 passed | 76 skipped (10612)
FULLTEST exit=0
```

Commit öncesi kanca (pre-commit: eslint staged + tsc proje geneli): `✓ Kapı temiz (staged kapsamı).`

Diğer kapılar (önceki koşular, log dosyaları `/home/aslan/ng518-*.log`): `lint` exit 0, `typecheck` exit 0, `rls:check` SUCCESS, `rls:bypass-check` exit 0, `i18n:check` exit 0.

**Tam `pnpm gate` (pre-push) KOŞULMADI.** E2E ve mailpit gerektirdiği için yalnız ucuz kapılar koştu. Pre-push kancası push sırasında tam gate'i çalıştıracaktır; push yapılmadığı için henüz doğrulanmadı.

DB adımları (izole `fabrika_test_ng518`, Docker `ng518-pg`, port 5518):
- `pnpm db:setup`: adım 5'te `scripts/apply-migrations.sh: Permission denied` ile exit 126. Dosya Windows checkout'ta çalıştırılabilir değil. Adımlar elle tamamlandı: `apply-migrations: 103 files applied`, `prisma/rls.sql applied. Policies in public: 212 → 212`, `Seeding completed with E10 data.`
- Dosya modu commit'e alınmadı; yalnız yerel worktree'de düzeltildi.

Ortam sorunları (kod hatası değil, raporda bilinsin):
- İlk tam koşuda 2 test düştü: `schema-contract` ("git ls-files answered nothing") ve `core-bare-guard` (linked-worktree commit). Kök neden: worktree `.git` dosyasının UNC `gitdir` yolu ve Windows checkout'un çalıştırma bitlerini (100755→100644) düşürmesi. Düzeltme: `.git` yolu WSL formatına çevrildi; çalıştırma bitleri repo değerlerine geri alındı (içerik değişmedi). Düzeltme sonrası iki dosya ve tam koşu geçti.

## Değişen dosyalar

- `src/lib/auth.ts` (commit `66d225ef`)
- `src/lib/env.ts` (commit `66d225ef`)
- `tests/ng518-session-secret.test.ts` (yeni, commit `66d225ef`)
- `docs/agent-results/NG-518-qa-gnd.md` (bu dosya)

`.env` (worktree, gitignore `.env*`) commit'e girmedi. Commit yalnız üç dosyayı yolla belirterek yapıldı (`git add -A` yok).

## Riskler

- **Push bekliyor.** Kod yalnız yerelde. Push olmadan NG-515/517 dalına ya da canlıya etkisi yok; push'tan önce tam `pnpm gate` (e2e + mailpit) koşulmalı.
- **Rotasyon penceresi açık kalırsa** eski anahtarla imzalı oturumlar kabul edilmeye devam eder. `AUTH_SECRET_PREVIOUS` pencere kapanınca kaldırılmalı (`env.ts`'te belgelendi).
- `AUTH_SECRET_PREVIOUS` `.env.example`'a eklenmedi (kapsam dışı; isteğe bağlı).

## Açık sorular

- Kart DoD "dal push'lu" maddesi ile lider "push etme" talimatı çelişiyor. Lider talimatı uygulandı. Push'u kim/ne zaman vereceği lider tarafından belirlenmeli.

## Sonraki adım

1. Lider onayıyla `task/ng-518` push edilir; pre-push tam gate (`pnpm gate`, mailpit ayakta) koşar.
2. Gate yeşilse kart `review`'a alınır.
3. Docker konteyneri `ng518-pg` kaldırıldı (`docker rm -f ng518-pg`; çıktı: konteyner adı, sonrasında listede yok).
