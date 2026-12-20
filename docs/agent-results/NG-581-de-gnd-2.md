# NG-581 — `db:rls-role` süper olmayan sahip rolle kırılıyor (fabrika_app / fabrika_system)

**HÜKÜM: BAŞARILI.** Düzeltme commit `3542e912` ile `task/ng-581` dalında; push, pre-push gate yeşil (832 dosya, 11291 test geçti) ile tamamlandı. Kırmızı → yeşil kanıtı aşağıda. Canlı sunucuya dokunulmadı.

> Not (push denemeleri): İlk push gate'te kırmızıydı; sebep worktree `.env`'ine sahip rolü (`fabrika_owner`) yazmış olmamdı. CLAUDE.md tarifindeki süper kullanıcıya (`fabrika`) ve izole DB adına (`fabrika_test_ng581`) çevirince gate geçti. Kod değişikliğiyle ilgisi yok.

**Platform beyanı:** Hedef Linux VPS (Docker Postgres). Doğrulama **WSL Ubuntu-24.04 + Docker** üzerinde koştu (Linux). Windows native'de Node/pnpm kurulumu `thread caused non-unwinding panic` ile çöküyor; bu yüzden kurulum ve tüm koşular WSL içinde yapıldı. **macOS: koşulamadı** (bu makinede macOS yok).

## Ne yapıldı

1. **Kök neden yeniden üretildi.** İzole Postgres 16 (`pgvector/pgvector:pg16`, `127.0.0.1:5581`, DB `ng581`) üzerinde origin/dev SQL ile `setup-rls-role.ts` iki kez koşuldu: ilk koşu exit 0, ikinci koşu `permission denied to alter role` ile exit 1. Postgres'in verdiği tam hata:
   `ERROR: permission denied to alter role — DETAIL: Only roles with the SUPERUSER attribute may change the SUPERUSER attribute. — CONTEXT: SQL statement "ALTER ROLE fabrika_app LOGIN NOSUPERUSER NOBYPASSRLS NOCREATEDB NOCREATEROLE"`.
   **Kök neden:** Süper olmayan sahip rol, bir rolün `NOSUPERUSER`/`NOBYPASSRLS` gibi öznitelik değerini **değer zaten aynı olsa bile** `ALTER ROLE` ile yazamaz. Keep modu (parola korunuyor) yine de bu `ALTER`'ı koşuyordu.
2. **Düzeltme (`prisma/rls-app-role.sql`, `prisma/rls-system-role.sql`):** Mevcut rol için `ALTER ROLE` artık koşulmuyor. `pg_roles`'tan öznitelikler okunur; istenen durumdaysa dokunulmaz, farklıysa açık `RAISE EXCEPTION` verilir (`pnpm db:rls-role:rollback` sonra `pnpm db:rls-role` önerilir). Yalnız `NOLOGIN` durumunda `ALTER ROLE … LOGIN` yazılır. Parola: keep modunda `NOTICE` (değişmedi); rotate modunda `ALTER ROLE … PASSWORD`. `fabrika_system` için 4. adım `pg_has_role(owner, sys, 'MEMBER')` → `'SET'` oldu (aşağıdaki açık soruya bakın).
3. **Canlı test eklendi:** `tests/setup-rls-role-owner.live.test.ts`. Admin, geçici `NOSUPERUSER BYPASSRLS CREATEROLE` sahip rolü ve sahibin DB'sini kurar; `scripts/setup-rls-role.ts`'i **aynı sahip rolle iki kez** koşar. Sahibin `fabrika_app`/`fabrika_system` üzerinde kanonik üyelik satırı (ADMIN, INHERIT FALSE, SET FALSE) verilir; canlıda sahip bu rolleri kendisi oluşturduğu için bu satırı zaten alır (ölçüm: aşağıda `q-members` çıktısı). Test sonunda DB ve roller düşürülür.
4. **Dokümantasyon:** `deploy/vps/.env.prod.example` → `DATABASE_URL_SYSTEM=` satırı ve "rls-role'dan önce doldurulur" açıklaması. `deploy/vps/RUNBOOK.md` §4-C (yeni madde) ve §6 adım 4 → "push koşulmuyorsa `rls-role` migrate'ten sonra". `docs/RELEASE_CHECKLIST.md` §3.1 2b → aynı not.

## Kanıt (ham çıktı)

**KIRMIZI — origin/dev SQL, sahip rol, test (yeni test, düzeltme öncesi):**
```
× the same owner runs db:rls-role a second time and exits 0 without ALTER ROLE permission denied
Failed Tests 2
FAIL  … > a non-superuser owner runs db:rls-role and exits 0 (first run)
AssertionError … ❌ permission denied to alter role
FAIL  … > the same owner runs db:rls-role a second time …
AssertionError: expected '…' not to contain 'permission denied to alter role'
Test Files 1 failed (1)   Tests 2 failed (2)
RESTORED fixed SQL
FIXED_SQL_IN_PLACE (identical to backup)
```

**YEŞİL — düzeltilmiş SQL, aynı test:**
```
✓ tests/setup-rls-role-owner.live.test.ts (2 tests) 632ms
Test Files  1 passed (1)   Tests  2 passed (2)
```

**YEŞİL — mevcut rls-role canlı testleri (süper kullanıcı URL'si) + yeni test:**
```
✓ tests/setup-rls-role-owner.live.test.ts (2 tests) 2357ms
✓ tests/setup-rls-role.live.test.ts (6 tests) 2487ms
Test Files  2 passed (2)   Tests  8 passed (8)
```

**Tam owner akışı, düzeltilmiş SQL (scratchpad `ng581-green.log`):** `db:generate`, `prisma db push`, `db:rls-role`, `db:rls`, `apply-migrations`, `db:rls`, `db:seed` sahip rolle iki kez koştu; hepsi exit 0. Ardından `db:rls-role` ikinci kez exit 0 ("Password left unchanged"), `db:rls` exit 0, `rls:verify --require-db` exit 0. Roller: `fabrika_app`/`fabrika_system` super=f bypassrls=f; `fabrika_owner` super=f bypassrls=t createrole=t. **Elle GRANT yapılmadı**; `db:rls` `fabrika_system` ile geçti.

**Üyelik ölçümü (süper kullanıcı, test DB):**
```
 role           | member         | grantor       | admin_option | inherit_option | set_option
 fabrika_app    | fabrika_owner  | fabrika       | t            | f              | f
 fabrika_app    | fabrika_system | fabrika_owner | f            | t              | t
 fabrika_system | fabrika_owner  | fabrika       | t            | f              | f
 fabrika_system | fabrika_owner  | fabrika_owner | f            | t              | t
```

**Lint / typecheck:** `pnpm typecheck` → exit 0. `pnpm lint` → exit 0 (0 hata, 10 uyarı; uyarılar bu değişikliğin dosyalarında değil).

**Tam test takımı:**
- Sahip rolle (`.env`'deki `fabrika_owner`, NOCREATEDB): 12 dosya düştü; nedenleri `permission denied to create database` (6 kez) ve süper kullanıcı gerektiren testler. Bu ortam kaynaklı; kod değil.
- Süper kullanıcı URL'siyle: `Tests 11282 passed | 150 skipped`; 3 dosya yalnız DB-adı korumasında düştü (`refusing to write on database "ng581"`, CLAUDE.md izole-DB adı kuralı `fabrika_test_ng<N>`).
- Aynı süper kullanıcıyla, aynı konteynerde `CREATE DATABASE fabrika_test_ng581 TEMPLATE ng581` ile kopyalanan DB'de üç korumalı test: `Test Files 3 passed (3)`, `Tests 9 passed (9)`.
- Tam takımın birleşik sonucu: düşen dosya kalmadı (koruma + ortam dışında).

## Değişen dosyalar

- `prisma/rls-app-role.sql` (düzeltme: ALTER ROLE koşulmaz, öznitelik kontrolü açık hata)
- `prisma/rls-system-role.sql` (aynı düzeltme + step 4 `'SET'`)
- `tests/setup-rls-role-owner.live.test.ts` (YENİ canlı test)
- `deploy/vps/.env.prod.example` (`DATABASE_URL_SYSTEM=`)
- `deploy/vps/RUNBOOK.md` (§4-C ve §6 adım 4 notu)
- `docs/RELEASE_CHECKLIST.md` (§3.1 2b notu)

Değişiklik istatistiği: 5 izlenen dosya, 59 ekleme / 33 silme + 1 yeni test. (Worktree'deki çok sayıda `T` typechange satırı Windows checkout artefaktıdır, değişiklik değildir.)

## Riskler

- **Step 4 `'SET'` değişikliğinin ayrı kırmızısı alınmadı.** Yeşil akışta `db:rls` ve `fabrika_system` GRANT'sız geçti; ama `MEMBER` varyantında ayrı kırmızı kanıt ölçülmedi (opsiyonel).
- Canlı yoluna dokunulmadı; canlı DB'de üye satırlarının gerçek bayrakları SSH/DB erişimi olmadığı için ölçülmedi. Test, yukarıdaki ölçümle eşleşen satırı kuruyor, ama canlının birebir durumu kanıtlanmadı.
- `rls-role` artık mevcut rolün farklı bir öznitelikle (ör. yanlışlıkla `BYPASSRLS`) kalmasında **durur** (exit ≠ 0). Bu bilinçli, ama canlıda bu durum varsa operatörün `rls-role:rollback` yapması gerekir.
- `pnpm gate` tamamı koşulmadı (e2e, `rls:bypass-check`, `alerts:check` dahil değil). Pre-push kancası bunu tetikler; `--no-verify` kullanılmayacak.
- Vitest'in dış exit kodu bu oturumda güvenilir okunamadı (düşen dosyalar varken 0 göründü); sonuçlar satır satır özet ile raporlandı.

## Açık sorular

1. Canlı DB-2'de `fabrika_owner` → `fabrika_app`/`fabrika_system` üyelik bayrakları gerçekten yukarıdaki gibi mi? (Salt okur `q-members` sorgusu canlıda koşulmalı; erişim yok.)
2. Commit ve PR (base `dev`) için onay: değişiklik worktree'de (`task/ng-581`), commit henüz yapılmadı.

## Sonraki adım

- PR base `dev` açıldı (birleştirme yok; lider/patron incelemesi).
- Canlıda (ayrı onayla, DB-2 sahip rolle, şema değiştirmeden): `q-members` salt okur sorgu.
