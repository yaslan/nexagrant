hüküm: TAMAM — kod değişikliği ve tüm kapılar geçti; branch push'landı (task/ng-521 @ 8a17a525). PR açılmadı (NG-518 dev'e girince dev tabanına açılacak).
tip: fix (güvenlik sertleştirme: env tek kaynağı + davet çerezi rotasyonu)
platform: Linux/WSL (Ubuntu 24.04) doğrulandı. mac/Windows: koşulamadı (bu ortamda yok); kod platforma bağlı yol/shell içermez, gerekçe: yalnız TS modülleri ve vitest; gate'i Windows'ta koşmadım.

# NG-521 — AUTH_SECRET okumaları env üzerinden + davet çerezi rotasyonu + IP salt etkisi

## Ne yapıldı

1. `registration-invite-cookie.ts`: `AUTH_SECRET` yerine `authSecret()`; doğrulama `authSessionSecret()` (`[AUTH_SECRET, AUTH_SECRET_PREVIOUS]`) ile yapılır; imzalama yalnız güncel anahtarla. Rotasyon penceresinde önceki anahtarla imzalı çerez okunur, yeni çerez yalnız güncel anahtarla yazılır.
2. `expert-prereg/server/register.ts`: IP salt fallback'i `authSecret()` ile (`process.env` yok).
3. `leads/public-lead.ts:236` (kapsam dışı ama aynı desen): yerel `process.env` okuyan `authSecret()` silindi, `src/lib/env.ts` kullanılıyor. Davranış değişmedi; yalnız okuma kaynağı değişti.
4. Testler: `register.test.ts` eski `process.env.AUTH_SECRET` testini `vi.stubEnv` + `vi.resetModules()` ile yeniden yazdı; `tests/ng521-secret-rotation.test.ts` (10 test) rotasyon ve IP salt etkisini kapsıyor.

## Kanıt (ham çıktı, özet)

- Mutasyon kanıtı: doğrulamayı yalnız güncel anahtarla yapan geçici değişiklikte rotasyon testi KIRMIZI; orijinal kod geri yüklendi.
- Hedef testler: `register.test.ts` 33/33, `ng521-secret-rotation.test.ts` 10/10.
- Hook/git testleri (worktree'nin `.git` yolu WSL'ye çevrildikten sonra): `core-bare-guard` + `pre-push-hook` 23/23. Kök neden: `githooks/*` worktree'de 644 idi, `chmod +x` ile düzeldi.
- Tam vitest: `Test Files 744 passed | 4 skipped (748)`, `Tests 10546 passed | 76 skipped (10622)`, 0 başarısız.
- `pnpm gate` (pre-push, `E2E_PORT=3521`): 11/11 adım çıkış 0 — db:generate, lint, typecheck, test, i18n:check, rls:check, rls:bypass-check, rls:verify --require-db, db:rls-role, test:e2e (816 passed, 25 skipped), alerts:check (öksüz alarm yok).
- `git push -u origin task/ng-521` → `[new branch] task/ng-521`, exit 0; `git ls-remote origin task/ng-521` = `8a17a5254235ed134bbb733bc8de365229eec2aa` = yerel HEAD.

## IP salt etkisi (ölçüm)

- `EXPERT_PREREG_IP_SALT` tanımlıysa AUTH_SECRET rotasyonu IP hash'lerini DEĞİŞTİRMEZ (test: "with EXPERT_PREREG_IP_SALT set, rotating AUTH_SECRET leaves the IP hash unchanged").
- Tanımlı değilse salt AUTH_SECRET'tan türetilir; rotasyon tüm IP hash'lerini değiştirir → mevcut denemeler per-IP sayımdan düşer → IP limiti en fazla bir `IP_WINDOW_MS` penceresi kadar sıfırlanabilir (test: salt yok → hash değişir).
- Kod değiştirilmedi (yeni env anahtarı ops kararı). Öneri: üretimde `EXPERT_PREREG_IP_SALT` ayrı bir anahtar olarak set edilsin.

## Değişen dosyalar

- `src/lib/agency/registration-invite-cookie.ts`
- `src/lib/expert-prereg/server/register.ts`
- `src/lib/expert-prereg/server/register.test.ts`
- `src/lib/leads/public-lead.ts`
- `tests/ng521-secret-rotation.test.ts` (yeni)
- `docs/agent-results/NG-521-sec-gnd.md` (bu rapor)

Canlı AUTH_SECRET'a dokunulmadı.

## Riskler

- Worktree `.git` dosyası WSL yoluna çevrildi (yerel değişiklik, commit'e girmez). Git'i Windows'tan kullanan başka ortamlar etkilenebilir.
- `githooks/*` ve `scripts/*.sh` dosyalarının worktree mod bitleri (644) git index'iyle (100755) uyuşmuyor; `core.fileMode=false` ile gizli. Yeni worktree'lerde hook'lar sessizce atlanabilir.
- Ev dizininde (`/home/aslan`, ayrı bir git deposu) yanlışlıkla `core.bare=true` yazıldı; geri alındı (`false`). Aynı depoda 4 staged dosya var, kaynağı doğrulanmadı — dokunulmadı.

## Açık sorular

- Sonuç dosyası yolu: kartta iki farklı yol verilmiş (`docs/agent-results/...` ve `D:\agentdesk/docs/agent-results/...`). Bu rapor repo-göreli yolda; farklı bekleniyorsa söylenmesi gerekir.
- `EXPERT_PREREG_IP_SALT` üretimde ayrı set edilecek mi?

## Sonraki adım

- NG-518 dev'e girince `task/ng-521` dev tabanına PR olarak açılacak (şimdi açılmadı).
- `EXPERT_PREREG_IP_SALT` ops kararı.
