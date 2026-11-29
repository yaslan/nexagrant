# NG-402 — M18 yarış testi temizliği (NG-397 K3-1..3)

Kart: TASK-MX1M6J9WMCLLU · Ajan: coe-gnd · Dal: `task/ng-402` (origin/dev'den) · Commit: `70591c3a` · PR: #475 (taslak, dev'e)

## Ne yapıldı

- **K3-1 (AiUsageLog artığı):** `clearLeftovers` (her iki dosya) ve race dosyasının `afterAll`'ı kiracıyı silmeden önce `aiUsageLog.deleteMany` çalıştırır. Şemada `AiUsageLog` ile `Tenant` arasında ilişki yok; kiracı silinince satırlar kalıyordu.
- **K3-2 (yorumlar):** `clearLeftovers` yorumları düzeltildi: kiracı tümüyle silinir (ödenmiş satırlar dahil), çünkü en az bir iadesiz borcu var; ledger satırları cascade ile, AiUsageLog satırları açıkça silinerek gider; diğer kiracılar etkilenmez.
- **K3-3 (pencere):** orphans dosyasında üst sınır T0 olarak bırakıldı, gerekçesi yoruma yazıldı. Sweep kesmesi T0-60dk; T0-30dk'lık young satırı bu sınırın üstünde, sweep onu hiç iade etmez, ama T0-60dk'ya çekilse killed run'dan kalan böyle bir satır kalıcı olarak DB'de birikirdi. Sayımlara etkisi yok.
- Üretim kodu değişmedi (`src/`, `prisma/` dokunulmadı).

## Kanıt (ham çıktı özeti)

Ortam: izole DB `fabrika_test_ng402`, konteyner `ng402-pg` (pgvector:pg16), port 5602. `.env` `.env.example`'dan, DB adı izole. `pnpm db:setup` rc=0.

Üç ardışık koşu (`vitest run` iki dosya, 900 sn zaman duvarı):
```
=== RUN1 rc=0   ai-reservation-orphans-race.live: 5 tests passed on database "fabrika_test_ng402"
                ai-reservation-orphans.live: 10 tests passed on database "fabrika_test_ng402"
                Test Files  2 passed (2)   (Tests 15 passed)
=== RUN2 rc=0   (aynı: 5 + 10, 2 passed)
=== RUN3 rc=0   (aynı: 5 + 10, 2 passed)
```

Artık sayımı (koşular sonrası):
```
test_tenants_left|0
aiusagelog_dangling|0
creditledger_dangling|0
```

Öncesi/sonrası kanıtı (kalıntı enjekte edildi: `ng387-ng402-seed` kiracısında iadesiz `usage:M18` borcu + teslim edilmiş bir AiUsageLog satırı):
```
ESKİ test dosyası (origin/dev):  removed 1 leftover ... ; 10 tests passed ; after run: aiusagelog_dangling|1
YENİ test dosyası (bu PR):        removed 1 leftover ... ; 10 tests passed ; after run: aiusagelog_dangling|0
```

NG-395 mutantı (`src/lib/ai/reservation-orphans.ts`: `LIKE '%M18:%'`; kaynak sonra `git checkout` ile geri alındı):
```
MUTANT vitest rc=1
 FAIL  tests/ai-reservation-orphans-race.live.test.ts > ... > K2-3 / K3-2: a usage:M18 debit whose refId does not START with `M18:` is not refunded
AssertionError: expected 1 to be +0 // Object.is equality
 Tests  1 failed | 14 passed (15)
```

Statik kontroller:
```
LINT rc=0       (eslint)
TYPECHECK rc=0  (tsc --noEmit)
WHERE_GUARD rc=0  tests/teardown-where-guard.test.ts: Tests 6 passed (6)
```

Pre-commit (staged kapsam) temiz; pre-push gate (`pnpm gate`, izole DB, `E2E_PORT=3102`, `--no-verify` yok): `742 passed (28.0m)`, `PUSH_RC=0`.

Uzak dal doğrulaması: `git ls-remote origin refs/heads/task/ng-402` → `70591c3a…` = yerel HEAD.

PR #475 (taslak, dev'e) CI, son durum (`gh pr view 475`): `build-and-test` SUCCESS, `cordis-worker` SUCCESS, `e2e (1)`, `e2e (2)`, `e2e (3)`, `e2e (4)`, `e2e (heavy)` SUCCESS, `e2e-gate` SUCCESS.

## Değişen dosyalar

- `tests/ai-reservation-orphans-race.live.test.ts` (+ yorum, + `aiUsageLog.deleteMany` iki yerde, `presentIds(stale)`)
- `tests/ai-reservation-orphans.live.test.ts` (+ yorum, + `aiUsageLog.deleteMany`, `presentIds(stale)`, K3-3 gerekçesi)
- `docs/agent-results/NG-402-coe-gnd.md` (bu dosya)

## Platform beyanı

Platform: **Linux (WSL Ubuntu-24.04)** üzerinde doğrulandı; test Postgres live testi, platformdan bağımsız. Windows / mac'te ayrıca koşulmadı; koşulamadı değil, kapsam dışı: kod yolu OS'e bağlı değil (dosya yolu, süreç öldürme, kabuk yok).

## Riskler

- Killed run'ın kalıntı tenant'ı, yalnızca iadesiz borcu olan kiracı olarak silinir. Önceden iade edilmiş eski kiracılar (ör. `ng395-simkilled`) hâlâ silinmez; bu NG-397'de kabul edilmiş bilinen kalıntıdır ve sweep'i etkilemez.
- Önek (`ng395-`, `ng387-`) yalnız test kiracılarında; üretim verisiyle çakışma yok.

## Açık sorular

- Yok. (Merge: lider/patron onayı bekleniyor; PR birleştirilmedi.)

## Sonraki adım

- Lider/patron onayıyla PR #475 birleştirme (taslak; bu worker birleştirmedi).
