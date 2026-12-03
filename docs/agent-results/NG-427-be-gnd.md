# NG-427 — Yerel ortama duyarlı iki canlı test (be-gnd)

**Hüküm: KISMEN TAMAM.** İki kök neden kanıtla giderildi ve düzeltmeler gerçek Postgres'te doğrulandı. Lint ve testler temiz. Ancak `pnpm gate`, CI ve taslak PR bu oturumda çalıştırılmadı (aşağıda "Açık" bölümü).

**Platform beyanı:** Doğrulama **Linux (Ubuntu 24.04 / WSL2)** üzerinde yapıldı. Postgres, `pgvector/pgvector:pg16` Docker konteynerinde (Docker Desktop, 127.0.0.1). mac ve Windows yerel koşumu yapılmadı: koşulamadı. Değişiklik platforma bağlı kod yolu içermez (yalnız test fikstürü, SQL DDL değil, dosya yolu değil); mac'te `now()` ile ilgili tek fark DB `timezone` ayarının Homebrew'de farklı olabilmesidir ve düzeltme bunu zaten bağımsız kılar.

## Ne yapıldı

1. **m17 B4 fikstürü saatten bağımsız** (`tests/m17-interreg-fo191.live.test.ts`): ham `UPDATE ... now() - interval '1 second'` yerine `admin!.interregAnalysis.update({ data: { projectTextExpiresAt: new Date(Date.now() - 1000) } })`.
2. **setup-rls-role "mismatching password" ön koşulu** (`tests/setup-rls-role.live.test.ts`): test, `acceptsLogin(wrongUrl)` ile yanlış şifrenin reddedildiğini ilk olarak kontrol eder. Kabul edilirse açık mesajla **FAIL** eder (skip değil). Mesaj: `the server ACCEPTED a wrong password for fabrika_app. The auth method is trust ... set the host lines of pg_hba.conf to scram-sha-256`.
3. **Yerel kurulum notu** (`docs/RELEASE_CHECKLIST.md` §9.2): scram gerekliliği ve DB `timezone = UTC` beklentisi.

## Kanıt (ham çıktı, özet)

### (a) m17 B4 — DB timezone = Europe/Istanbul

`SHOW timezone` → `Europe/Istanbul` (ALTER DATABASE ile ayarlandı).

Düzeltme öncesi (HEAD dosyası, geçici `tests/zz-orig-m17.live.test.ts`, silindi):
```
✓ B4: a document past its 30 days is never sent to the model, purge or no purge
× B4: a purge that empties a slot while the model is thinking FAILS the run: no result, no mark, no charge
 Tests  1 failed | 4 passed (5)
```

Düzeltme sonrası (`tests/m17-interreg-fo191.live.test.ts`):
```
✓ tests/m17-interreg-fo191.live.test.ts (5 tests)
```
(Aynı çalıştırmada worktree'deki eski kopyalar — `ab9a2765/`, `origin/task/...` — hâlâ ham `now()` kullandığı için kırmızı; bkz. Riskler.)

### (a) UTC

`SHOW timezone` → `UTC` (ALTER DATABASE ile). Düzeltilmiş dosya:
```
✓ tests/m17-interreg-fo191.live.test.ts (5 tests)
```
Tüm koşum: `Test Files 4 passed (4)` / `Tests 20 passed (20)` (dört kopya dahil; kök dosya 5/5).

### (b) setup-rls-role — trust (`POSTGRES_HOST_AUTH_METHOD=trust`, port 55427)

Düzeltme öncesi (HEAD dosyası, `tests/zz-orig-rls.live.test.ts`, silindi):
```
× a mismatching password fails and leaves the role password alone
AssertionError: expected +0 not to be +0 // Object.is equality
Tests  1 failed | 5 passed (6)
```

Düzeltme sonrası:
```
× a mismatching password fails and leaves the role password alone
Error: setup-rls-role live test: the server ACCEPTED a wrong password for fabrika_app. The auth method is trust (loopback default) ...
(diğer 5 test geçti)
```

### (b) setup-rls-role — scram-sha-256 (`POSTGRES_HOST_AUTH_METHOD=scram-sha-256`, port 55428)

`pg_hba.conf`: `host all all all scram-sha-256`. Rol kurulumu: `✅ fabrika_app connects as fabrika_app ...`.
```
✓ tests/setup-rls-role.live.test.ts (6 tests)
```
→ **6/6 yeşil** (kök dosya).

### Lint / typecheck

- `eslint tests/m17-interreg-fo191.live.test.ts tests/setup-rls-role.live.test.ts` → exit 0.
- `pnpm typecheck` → 741 hata; **hepsi** `origin/...` ve `ab9a2765/...` altındaki kopya dosyalarında (`TenantTx` tip uyuşmazlığı). `src/` ve değişen iki test dosyasında hata yok.

## Değişen dosyalar

- `tests/m17-interreg-fo191.live.test.ts` (+2/−1)
- `tests/setup-rls-role.live.test.ts` (+25)
- `docs/RELEASE_CHECKLIST.md` (+5; §9.2)
- `docs/agent-results/NG-427-be-gnd.md` (bu rapor)

`scripts/`, `src/`, `vitest.config.mts`, `tests/gdpr-data-subject.live.test.ts` değişmedi.

## Kurulum notları (test ortamı)

- Yerel DB: `pgvector/pgvector:pg16`, DB adı `fabrika_test_ng427` (`fabrika` değil). Port 55427/55428/55429, yalnız 127.0.0.1. Testler sonunda konteynerler kaldırılır.
- `pnpm db:setup` (env ile `DATABASE_URL`, `DATABASE_URL_RLS_TEST`) temiz koştu, `db-setup: done`.
- `.env` okunmadı, yazılmadı (ortam kuralı gereği).
- Setup testi için `Tenant` tablosu, testin kendi `beforeAll`'ı değil, role script'inin `proveLogin` adımı için gerekiyor. Yerelde elle oluşturuldu (ayrıntı için not: CI'da `db:setup` bunu zaten sağlar).

## Riskler

1. **Stray kopyalar:** Worktree kökünde izlenmeyen `ab9a2765/` ve `origin/` dizinleri var (eski test kopyaları içerir). Vitest dosya filtresi alt dize eşleştirmesi yaptığı için bu kopyalar da koşuyor ve `pnpm typecheck`'i 741 hatayla kırıyor. Dizinlere dokunmadım (başka bir sahibin olabilir). Temizlik için kullanıcı/lider onayı gerekir.
2. **Diğer ham `now()` fikstürleri:** `grep` ile `tests/*.live.test.ts` içinde ~34 dosyada `now()` geçiyor. Yalnız `now() ± interval` örnekleri: `tests/migration-owner-chain.live.test.ts:101-102` ve `:477`. Saat dilimine duyarlılıkları bu oturumda doğrulanmadı; kart kapsamı dışı (4. madde isteğe bağlı, ayrı iş önerilir).
3. Yerel `pnpm gate`, CI ve `pre-push` (tam gate) bu oturumda koşmadı.

## Açık

- **Tam `pnpm gate`** ve **CI 10/10** koşulmadı; taslak PR açılmadı. Push ve PR, kullanıcı onayı beklenir (kart: taslak PR, base `dev`).
- **crw-gnd ONAY** henüz yok.
- **Git:** değişiklik `task/ng-427` dalında, `dev` tabanlı ayrı worktree'de (`/home/aslan/alan/.agentspace/worktrees/nexagrant/be-gnd-ng427`) commit edildi. Ana `dev-wsl` çalışma ağacındaki (önceden değişmiş) diğer dosyalara dokunulmadı.

## Sonraki adım

1. Tam `pnpm gate` (izole DB, boş port) + taslak PR → crw-gnd incelemesi.
2. Stray `ab9a2765/` ve `origin/` dizinlerinin sahibinin karar vermesi (silme/ taşıma onayı).
3. (İsteğe bağlı) Saat dilimine duyarlı diğer ham `now()` fikstürlerinin ayrı kartta taranması.

## Hafıza

Yeni kalıcı bilgi: "Vitest dosya argümanı alt dize eşleştirir; worktree içindeki kopyalar da koşar" ve "trust container'da setup-rls-role ön koşulu" — yerel hafızaya yazılması lidere bırakıldı (bu oturum yalnız raporu yazdı).
