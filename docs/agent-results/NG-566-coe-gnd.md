# NG-566 — rls:verify: fabrika_app'in RateLimitWindow üzerinde DELETE yetkisi ölçümü

**Kart:** NG-566 · TASK-MXKX0J2QHBTO0 · **Ajan:** coe-gnd · **Dal:** `task/ng-566` (origin/dev @ 7dd4f354'ten) · **Commit:** c00e0f3c

**Hüküm:** Kısmen bitti: rls:verify probe'u eklendi ve M8 mutantıyla kırmızı, geri alınınca yeşil olduğu ham çıktıyla kanıtlandı; lint ve typecheck temiz. Birim testte 3 kırmızı kalıyor (`tests/core-bare-guard.test.ts`, paylaşılan `.git/config`'teki yabancı `core.worktree`'den kaynaklanıyor), push gate'i sırada bekliyor, bu yüzden dev'e taslak PR açılmadı.

## Özet

- `scripts/check-rls-live.ts`: `probeRateLimitWindowNoDelete` eklendi. `has_table_privilege('fabrika_app', 'public."RateLimitWindow"', 'DELETE')` `false` değilse hata veriyor ve onarım yolunu (`pnpm db:rls-role`) yazıyor. `RateLimitWindow` tablosu varsa çalışır; `fabrika_app` yoksa ölçüm atlanır (diğer probe'larla aynı desen).
- M8 mutantı (`GRANT DELETE ON "RateLimitWindow" TO fabrika_app`) `rls:verify --require-db` ile kırmızı (exit 1); `REVOKE` sonrası yeşil (exit 0).
- Push gate'i (tam `pnpm gate`) `ng557` gate'inin ardından kuyrukta; sonuç ayrıca raporlanacak.

## Kanıt (ham çıktı)

Ortam: izole Postgres `ng566-pg` (127.0.0.1:5566, DB `fabrika_test_ng566`), `pnpm db:setup` tamamlandı (`db-setup: done (127.0.0.1:5566/fabrika_test_ng566)`).

Baseline (değişiklik sonrası, mutant yok):

```
   ✓ istek-penceresi-temizliği: katalog doğru (argümansız, DEFINER, search_path, PUBLIC/anon/authenticated yok, fabrika_app EXECUTE)
   ✓ RateLimitWindow DELETE: fabrika_app DELETE yetkisi yok (silme yalnız rate_limit_window_purge() üzerinden)

✅ 77 kiracıya özel tabloda politika yerinde; fabrika_app rolüyle okuma 14 dolu tabloda kiracı sınırında reddedildi, yazma AiUsageLog üzerinde kiracı sınırında reddedildi.
```

M8 mutantı:

```
== M8: GRANT DELETE
GRANT
-- has_table_privilege:
t
== rls:verify --require-db (M8 mutant)
119:❌ KİRACI İZOLASYONU UYGULANMIYOR — bu bir ortam gürültüsü değil, güvenlik durumu.
120:   • RateLimitWindow DELETE: fabrika_app DELETE yetkisi tutuyor (NG-556 Ö-1: satır yalnız rate_limit_window_purge() ile silinir; yetki bir pencereyi sıfırlayabilir). Onarım: `pnpm db:rls-role` (prisma/rls-app-role.sql DELETE, TRUNCATE yetkisini geri alır), sonra `pnpm rls:verify --require-db`
   Onarım: pnpm db:rls   (gerekirse önce pnpm db:rls-role)
[ELIFECYCLE] Command failed with exit code 1.
M8 rls:verify exit=1
```

Geri alma:

```
== REVOKE (geri alma)
REVOKE
f
== rls:verify --require-db (geri alındı)
118:   ✓ RateLimitWindow DELETE: fabrika_app DELETE yetkisi yok (silme yalnız rate_limit_window_purge() üzerinden)
   ✓ RateLimitWindow DELETE: fabrika_app DELETE yetkisi yok (silme yalnız rate_limit_window_purge() üzerinden)

✅ 77 kiracıya özel tabloda politika yerinde; fabrika_app rolüyle okuma 14 dolu tabloda kiracı sınırında reddedildi, yazma AiUsageLog üzerinde kiracı sınırında reddedildi.
RESTORED rls:verify exit=0
```

Lint / typecheck:

```
pnpm lint      → exit 0 (eslint)
pnpm typecheck → exit 0 (tsc --noEmit)
```

Birim testi (`pnpm test`, WSL, git bağlantıları düzeltildikten sonra):

```
Test Files  1 failed | 802 passed | 4 skipped (807)
      Tests  3 failed | 11086 passed | 76 skipped (11165)
 FAIL  tests/core-bare-guard.test.ts > githooks/pre-commit > a core.bare=true that arrives through an [include] of the shared config is refused (NG-546-fix1)
 FAIL  tests/core-bare-guard.test.ts > githooks/pre-commit > a linked-worktree commit is refused while core.bare=true, and passes once it is false
 FAIL  tests/core-bare-guard.test.ts > githooks/pre-commit > an injected core.bare=false (env override) does not hide core.bare=true in the shared config
```

Kök neden (ölçüldü): ana checkout'un paylaşılan config'i `/home/aslan/alan/FONBRIDGE/.git/config` içinde yabancı bir `core.worktree` var:

```
file:/home/aslan/alan/FONBRIDGE/.git/config	/home/aslan/alan/FONBRIDGE-ng511
```

Bu değişikliğin dokunduğu dosya değil; bu testler de rls ile ilgili değil. Düzeltmeyi (paylaşılan config'i değiştirmeyi) bu görevde yapmadım.

Önceki tur: worktree'nin `.git` dosyası ve metadata `gitdir` Windows UNC yolu (`//wsl.localhost/...`) ile yazılmıştı; WSL git'i bunu okuyamadığı için `git-index` ve `pre-push` testleri düşüyordu. Yerel bağlantı dosyaları WSL yollarına çevrildi (izlenen dosya değil); bunun sonrası 3 test dosyası dışında yeşil.

## Değişen dosyalar

- `scripts/check-rls-live.ts` (+32) — commit c00e0f3c, yalnız bu dosya.
- `docs/agent-results/NG-566-coe-gnd.md` — bu rapor.

Worktree'de commit'lenmemiş, yalnız yerel ortam farkları: `.env` (gitignored; izole DB), `githooks/pre-commit` ve `githooks/pre-push` çalıştırma biti (`chmod +x`, hook'un git tarafından atlanmaması için), `scripts/*.sh` çalıştırma biti, ve Windows checkout'un symlink'leri düz dosyaya çevirdiği `.claude/`, `.gemini/`, `.qwen/` skill girdileri (`T` durumu). Bunların hiçbiri commit'e girmedi.

## Riskler

- Canlı mutant testi yeni bir test dosyası olarak eklenmedi. Bunun için `tests/rate-limit-window-purge.live.test.ts` ile aynı kilidi (GRANT/REVOKE yapan testler paylaşımlı DB'de yarışır) kullanan bir kilit sabiti gerekir. Kapsam dışı bırakıldı; mutant kanıtı yukarıda.
- `tests/core-bare-guard.test.ts` 3 testi, yabancı `core.worktree` yüzünden kırmızı. Gate'in tam testi bu yüzden kırmızı dönecek; push reddedilebilir.
- `pre-commit` hook'u bu worktree'de uyarıyla atlandı (çalıştırma biti yoktu); commit'in gate'siz atıldığını not ediyorum.

## Açık sorular

- Paylaşılan ana checkout'taki `core.worktree=/home/aslan/alan/FONBRIDGE-ng511` yabancı bir yapılandırma; kaldırılması ana checkout sahibinin kararı. Kaldırılsın mı?
- Rapor yolu: kart ve görev metni `docs/agent-results/NG-566-coe-gnd.md` diyor; görev metnindeki `D:\agentdesk` yolu bu projenin (nexagrant/FONBRIDGE) reposu değil, o yüzden rapor bu worktree'ye yazıldı.

## Platform

Doğrulama: Linux (WSL2, Ubuntu-24.04) — DB, pnpm ve testler orada koştu. Windows native: `pnpm install` UNC yolunda (`\\wsl.localhost`) copy-on-write adımında panik verdi; koşulamadı. macOS: koşulamadı (bu makinede yok). Değişen kod (`scripts/check-rls-live.ts`) yol/süreç/platforma bağlı bir şey içermiyor; sadece `has_table_privilege` SQL'i ve `console` çıktısı var.

## Sonraki adım

1. Push gate'i (`ng557` sonrası) sonuçlanınca: yeşilse dev'e taslak PR; kırmızıysa `core-bare-guard` nedeninin ana checkout config'ine bağlandığını ve gate sonucunu ayrı bir ek raporla (`NG-566-coe-gnd-2.md`) yaz.
2. Ana checkout `core.worktree` kararı sahibine.
