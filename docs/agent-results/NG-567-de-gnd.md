# NG-567 — RELEASE_CHECKLIST Supabase satırlarını canlı VPS gerçeğine göre güncelle

**Hüküm:** Kısmen bitti: belge canlı VPS ölçümüne göre düzeltildi; lint, typecheck, i18n:check ve `pnpm gate` yeşil (exit 0); `task/ng-567` dalı push edildi. K4 (`ensure_rls`) ve DB-2 TLS kararları patron onayında; ikisinde de önerilen varsayılan (A) uygulandı ve geri alınabilir.

**Platform beyanı:** doküman-yalnız değişiklik; kod yolu yok. Canlı ölçüm Linux (Ubuntu 24.04 VPS) üzerinde, salt okuma ile yapıldı (önceki koşu, 13.12.2026). Yerel doğrulama (lint, typecheck, i18n, gate, izole DB) Windows host + WSL Ubuntu 24.04 üzerinde koştu. Mac'te koşulamadı (bu makinede değil); doküman değişikliği platforma bağlı değildir.

## Ne yapıldı

- Canlı ölçüm (salt okuma, patron onayı: "onay veriyorum", oda turu 5C4PH). Yazma, DDL, DML, yeniden başlatma yok. Ölçüm bu koşuda yenilenmedi; ham çıktılar aşağıda, önceki koşudan.
- `docs/RELEASE_CHECKLIST.md` düzeltildi (commit `ab368bb6`): §1 (barındırma, 1.2), §2.1 (TLS), §3.1 (note, 2b, (i), (iii), 5), CI satırı.
- §3.1'deki "bu durumla güncellenmedi" cümlesi kaldırıldı (kart DoD maddesi).
- Bu koşuda yapılan ek işler: izole DB kuruldu, `pnpm install`, `pnpm db:setup`, lint/typecheck/i18n, push, `pnpm gate` (manuel, aşağıda).
- Yalnız `docs/RELEASE_CHECKLIST.md` ve bu sonuç dosyası değişti. Kod, migration, `deploy/`, `certs/` dokunulmadı.

## Kanıt (ham çıktı, parola/sır yok)

### Canlı ölçüm (önceki koşu, 13.12.2026, salt okuma)

Konteyner (`docker inspect`, alan bazlı):
```
name=/fonbridge-postgres image=pgvector/pgvector:pg16 created=2026-12-06T11:06:55.097841809Z status=running started=2026-12-06T11:06:56.055295755Z
```
Konteyner revision etiketi boş. Worker imajı:
```
2026-12-08T11:49:23.422397494+03:00 370afb8a0efb489a089cc658cdfb6e96ad883d90
```
Port yayını:
```
5432/tcp -> 127.0.0.1:5432
```

Sürüm ve roller (`psql -U fabrika -d fabrika`):
```
PostgreSQL 16.16 (Debian 16.16-1.pgdg12+1) on x86_64-pc-linux-gnu ...
fabrika|t|t|t          (rolname|rolsuper|rolbypassrls|rolcanlogin)
fabrika_app|f|f|t
fabrika_jobs|f|f|t
fabrika_owner|f|t|t
```
`anon`, `authenticated`, `supabase_admin`, `postgres` rolleri yok (sorgu sonucunda hiç satır dönmedi).

Olay tetikleyicisi:
```
ensure_rls|ddl_command_end|O
ensure_rls|rls_auto_enable()
public|rls_auto_enable|fabrika
```

TLS:
```
SHOW ssl; → off
```

RLS sayımı (`public`, tablo):
```
rls_on=93 force_on=76 total=123
```

PUBLIC EXECUTE:
```
routine_privileges (grantee=PUBLIC, routine_schema=public) → 118
```

Migration tablosu:
```
to_regclass('public._prisma_migrations') IS NOT NULL → f
```

### İzole DB ve kurulum (bu koşu)

Konteyner: `ng567-pg`, `pgvector/pgvector:pg16`, `POSTGRES_DB=fabrika_test_ng567`, `-c max_connections=300`, `127.0.0.1:55567`.
```
300
PostgreSQL 16.16 (Debian 16.16-1.pgdg12+1) on x86_64-pc-linux-gnu, compiled by gcc (Debian 12.2.0-14+deb12u1) 12.2.0, 64-bit
```
`.env` (gitignore'da, commit'e girmez): `DATABASE_URL` → `127.0.0.1:55567/fabrika_test_ng567`; `DATABASE_URL_RLS_TEST` ve `DATABASE_URL_SYSTEM` `db:setup` tarafından eklendi.

Yerel izin notu: worktree'de `scripts/apply-migrations.sh` diskte `644` idi, git kaydı `100755`. `core.fileMode=false` olduğu için Git bunu göstermiyor. İlk `pnpm db:setup` 5. adımda `Permission denied` (exit 126) verdi. Yerelde `chmod +x scripts/*.sh` ile düzeltildi; repo modu zaten doğru, commit'e girmedi.

`pnpm db:setup` (ikinci koşu) son satırları:
```
db-setup: [3/7] db:rls-role
✅ fabrika_app already exists; grants applied to this database. DATABASE_URL_RLS_TEST logs in as fabrika_app. Password left unchanged.
✅ fabrika_system already exists; grants applied to this database. DATABASE_URL_SYSTEM logs in as fabrika_system. Password left unchanged.
db-setup: [4/7] db:rls
✅ prisma/rls.sql applied. Policies in public: 220 → 220
db-setup: [5/7] apply-migrations
psql:prisma/migrations/add-m18-client-pipeline.sql:32: NOTICE:  column "complexity" of relation "Call" already exists, skipping
db-setup: [6/7] db:rls
✅ prisma/rls.sql applied. Policies in public: 220 → 220
db-setup: [7/7] db:seed
exit=0
```

### Lint, typecheck, i18n (bu koşu)
```
lint=0
typecheck=0
i18n=0
```
Lint: 0 hata, 10 uyarı (`no-unused-vars`, kod dosyalarında; doküman değişikliğiyle ilgisiz, mevcut durum).
i18n: `✅ i18n check passed: both catalogs agree, every key used in src/ resolves, and no file gained hard-coded text.`

### Push (bu koşu)
```
branch 'task/ng-567' set up to track 'origin/task/ng-567'.
 * [new branch]        task/ng-567 -> task/ng-567
```
Dikkat: push sırasında `githooks/pre-push` "not set as executable" nedeniyle yok sayıldı; gate push sırasında KOŞMADI. Bu yüzden gate ayrıca manuel koşuldu (aşağıda).

### `pnpm gate` (manuel, izole DB, `E2E_PORT=3107`, commit `ab368bb6`)
```
GATE_EXIT=0
✖ 10 problems (0 errors, 10 warnings)
✅ i18n check passed: both catalogs agree, every key used in src/ resolves, and no file gained hard-coded text.
```
Tam log: `/tmp/ng567-gate.log` (WSL). Sonucu: 0 hata; uyarılar yukarıda.

### Supabase grep (`grep -n -i supabase docs/RELEASE_CHECKLIST.md`): 9 eşleşme
| Satır | Madde | Durum | Gerekçe |
|---|---|---|---|
| 18 | §1 barındırma "DB Supabase'te" | (a) | Ölçüm + RUNBOOK §4-D |
| 32 | §1.2 "PG 17.11 / Supabase" | (a) | Ölçüm: PG 16.16; eski DB-1 kaydı olarak tutuldu |
| 64 | §2.1 DB TLS verify-full / Supabase CA | (b) | `SHOW ssl` = off; yalnız Supabase'e dönülürse geçerli; DB-2 TLS kararı açık |
| 146 | §3.1 "bugünkü durum" notu | (a) | Ölçüldü; "güncellenmedi" cümlesi kaldırıldı |
| 192 | §3.1 2b `ensure_rls` | (a) + K4 çelişkisi | Tetikleyici kurulu (ölçüm); K4 "kurulmaz" |
| 197 | §3.1 (i) `supabase_admin` | (a) | `fabrika` süper, `fabrika_app` değil (ölçüm) |
| 212 | §3.1 (iii) `ensure_rls` platform nesnesi | (a) | Elle kurulmuş (RUNBOOK §4-D), ölçüm kurulu |
| 216 | §3.1 5 `anon`/`authenticated` | (a) + açık soru | Roller yok; PUBLIC EXECUTE 118 fonksiyonda |
| 449 | CI satırı | (a) | Ölçümle uyumlu; K4 çelişkisi işaretli |

Kalanların hepsi ya (a) ile değiştirildi ya (b) "yalnız Supabase'e dönülürse" altına taşındı. (c) ile kaldırılan madde yok.

## Kararlar (patron)

Önerilen varsayılanlar uygulandı, geri alınabilir:

1. **K4 — `ensure_rls` tetikleyicisi:** Öneri A: tetikleyici kalsın, K4 metni ölçülen duruma güncellensin (kaldırma ayrı ops kararı). Uygulandı: doküman bu duruma göre yazıldı.
2. **DB-2 TLS:** Öneri A: iç ağ + `127.0.0.1` yayını yeterli; karar RUNBOOK K5'e işlenir. Uygulandı: §2.1 "DB-2'de TLS YOK (ölçüldü)" olarak yazıldı.

`karar_sor` iki kez `decisions_code_idx` (duplicate key) hatası verdi; kayıt oluşmadı. Bu yüzden kararlar bu rapordaki `kararlar` alanında tekrar sunulur.

## Açık konular

1. **PUBLIC EXECUTE:** 118 `public` fonksiyonunda `PUBLIC` EXECUTE var. Rol yokluğunda NG-154 `REVOKE` döngüsü boş çalışır. Bu bir sec-gnd incelemesi; bu kartta yapılmadı.

## Öneri listesi (diğer belgeler; bu kartta düzeltilmedi)

- `deploy/vps/RUNBOOK.md` iç çelişkisi: satır ~8 ve §0 "Veritabanı canlıda Supabase (DB-1)" ile §0 üstündeki "GÜNCEL DURUM (DB-2)" kutusu çelişiyor; `.env.db` (~104) ve URL yer tutucuları (~141-142) hâlâ DB-1'i anlatıyor.
- `deploy/vps/.env.prod.example` satır 49 ve 56: DB-1 URL biçimi (`sslmode=verify-full`, `supabase-prod-ca-2021.crt`); DB-2 için karşılığı yok.
- `deploy/vps/RUNBOOK.md` §10 K4 ve K5: ölçülen duruma göre güncellenmeli.
- `certs/README.md`: DB-2 için CA gerekmez ise "yalnız Supabase" notu.
- `docs/adr/ADR-0012-hosting-hostinger-cloud-to-vps.md`: "DB Supabase'te kalır" ifadesi.
- `githooks/pre-push` çalıştırılabilir değil (git modu/checkout); pre-push kancası sessizce atlanıyor. Düzeltme: `chmod +x githooks/pre-push` ve repo modunu doğrulamak (ayrı iş).

## Riskler

- Ölçüm tek bir andaki durumu yansıtır (13.12.2026); canlı roller ya da tetikleyici sonradan değişirse belge eskir. Bu koşuda canlıya bağlanılmadı.
- Gate push'tan bağımsız manuel koşuldu; push kancası sessizce atlandığı için gelecekteki push'lar da gate'siz gider.

## Değişen dosyalar

- `docs/RELEASE_CHECKLIST.md` (commit `ab368bb6`)
- `docs/agent-results/NG-567-de-gnd.md` (bu dosya)

## Sonraki adım

1. Taslak PR açıldı: https://github.com/yaslan/nexagrant/pull/626 (base dev).
2. Patron K4 ve DB-2 TLS kararlarını onaylar ya da değiştirir (varsayılan A uygulandı).
3. `githooks/pre-push` izin sorunu ayrıca düzeltilir.
4. Merge kararı lider ve patronda.
