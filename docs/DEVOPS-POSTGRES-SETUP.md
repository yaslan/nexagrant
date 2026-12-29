# DevOps — Postgres Setup (Defne)

**Task ID:** TASK-MTQ32X4CFRMR5  
**Sprint:** S8  
**Owner:** Defne (DevOps)  
**Date:** 2026-09-06

---

## Yapılacaklar

### 1. Docker Installation
```bash
# macOS
brew install docker
# or Docker Desktop: https://www.docker.com/products/docker-desktop

# Verify
docker --version
docker ps
```

### 2. Start Postgres + pgvector
```bash
cd <repo-kökü>
docker-compose up postgres-vector
# Runs: pgvector/pgvector:pg16 on port 5432
# User: fabrika | Pass: fabrika_pass | DB: fabrika_db
```

### 3. Database Setup
```bash
pnpm db:migrate
pnpm db:seed
```

`pnpm db:seed` always writes the reference data (plans, module catalogue,
add-ons, programmes, concept templates, Interreg rubrics, blog launch posts).
The demo tenant and its users, calls and opportunities are written only when
`SEED_DEMO` is on. Unset fails closed: on only when `NODE_ENV` is explicitly
`development` or `test`, off with `NODE_ENV=production` and off when `NODE_ENV`
is not set at all — a `pnpm db:seed` from a server shell writes no demo tenant
(FO-296). `SEED_DEMO=true` is always obeyed and in production prints a warning
(FO-251). Local development: `.env.example` has `NODE_ENV=development`, so a
copied `.env` keeps the demo on. A production seed therefore prints
`Skipping demo data (SEED_DEMO is off) — reference data only.`

Expected seed output (development, demo on):
```
Seeding Database...
Tenant and users seeded (Fabrika Beta with alice, bob, charlie).
Calls and topics seeded (20 calls).
Opportunity seeded: ...
Opportunities seeded (5 opportunities).
Gate decisions seeded (15 decisions).
Proposals seeded (3 proposals).
Efforts seeded (10 efforts).
Seeding completed with E10 data.
```

### 4. Verify Seed
```bash
psql -h localhost -U fabrika -d fabrika_db -c "SELECT COUNT(*) as calls FROM public.Call;"
# Expected: 20+
```

`DB_CONNECT_TIMEOUT_MS` (`.env`, optional) sets how long the pool waits for a connection; blank = 1000 ms. Raise it only on a loaded test machine; the gate sets 10000 by itself.

`DB_TX_MAX_WAIT_MS` (`.env`, optional) sets how long a tenant transaction (`withTenant`) or a system-scope transaction (`withSystemScope`, e.g. the login membership lookup) may wait for a free connection before Prisma gives up with P2028; blank = 2000 ms, the Prisma default. Raise it only on a loaded test machine (CI and the gate set 10000); a caller's explicit `maxWait` is never overridden.

### Süreç başına bağlantı bütçesi (NG-670)

Bu tablo bir Next.js sunucu sürecinin (Node) veritabanı havuzlarını listeler. Her havuz kendi `max` sınırıyla çalışır. `systemDbClient()`, `cookieConsentClient()`, lock-pool ve `picBudgetClient()` her ortamda süreç başına tek kopyadır. Ana `prisma` de her ortamda süreç başına tek kopyadır (`src/lib/db.ts:241`, NG-670: önceden yalnız production dışında `globalThis`'e yazılıyordu). `DATABASE_URL` yokken dönen `missingUrlClient` hiçbir zaman saklanmaz. Düzeltmesiz derlemede her çağrı yeni bir sistem havuzu açıyordu; NG-667 ölçümünde 300 eşzamanlı istekte `fabrika-system` 93–95 backend ve `too many clients` hataları görüldü.

| Havuz (application_name) | max | Kaynak |
|---|---|---|
| ana `prisma` (boş) | 10 (pg varsayılanı) | `src/lib/db.ts` |
| `fabrika-system` | 10 (pg varsayılanı) | `systemDbClient()`, süreç başına tek |
| `fabrika-cookie-consent` | 3 | `cookieConsentClient()` |
| `fonbridge-lock-pool` | 3 | `withTenantLockPool` |
| `fonbridge-pic-budget` | 2 | `picBudgetClient()` |

Bir Next.js sunucu süreci için üst sınır: **10 + 10 + 3 + 3 + 2 = 28** bağlantı. Bu sayı yalnızca Node sunucu süreçlerini kapsar; aşağıdakiler bu bütçede **yoktur** ve ölçülmedi:
- Python worker (`workers/cordis/main.py:408`, `:511`): her iş için ayrı `psycopg2.connect` açar, havuzu yoktur; bağlantı sayısı iş sayısına bağlıdır ve bu projede üst sınırı yoktur.
- `scripts/` ve elle tetiklenen işler (`pnpm jobs:k1`, `pnpm jobs:k2`).
- PostgreSQL `superuser_reserved_connections` (PG varsayılanı 3): bu slotlar superuser içindir; uygulama rolü superuser değilse kullanılabilir üst sınır `max_connections − 3` olur. Bu projedeki değer ölçülmedi.

Bu yüzden "3 süreç için yeterlidir" cümlesi geçersizdir. İki sunucu için yalnız havuz tarafı 2 × 28 = 56 bağlantıdır; worker ve scripts bunun üstüne eklenir ve `max_connections` (varsayılan 100) aşılabilir. Yeni süreç sayısı eklemeden önce bu tabloyu yeniden hesaplayın ve worker'ın canlı bağlantı sayısını ölçün.

Ölçüm (NG-670, `NODE_ENV=production` derlenmiş sunucu, karışık yük: M0 `open-calls` + CSV dışa aktarma + 5 sayfa, 300 oturum, `max_connections=100`):
- İki birim ayrıdır. **Backend** = `pg_stat_activity` satırı (`max_connections` bunu sayar). **Soket** = `ss -tnp` ile sunucu pid'ine ait TCP soketi; soket backend ile birebir eşleşmez.
- Düzeltmesiz derleme (c257796b, `crw3/results/before-c50*.json`): backend `fabrika-system` en çok **10**, ana havuz (boş ad) en çok **10**; soket en çok **20**; RSS en çok 781 MB; 50 istek ×3 ve 300 istek ×3 tur: tümü `200`.
- Düzeltmeli derleme (`crw3/results/after-c50*.json`): backend `fabrika-system` en çok **10**, ana havuz **10**; soket **20**; RSS en çok 750 MB; 50 istek ×3 ve 300 istek ×3 tur: tümü `200`.
- Yorum: bu karışık yükte düzeltmesiz derleme de bütçenin içinde kaldı; ana havuzun kopya sayısını bu yük gösteremedi. Ana havuz düzeltmesinin gerekçesi birim testidir (`tests/system-db-client-pool.test.ts`, iki modül kopyası, düzeltmesiz kodda kırmızı). NG-667/crw2 ölçümündeki 16 ana-havuz bağlantısı (iki `db.ts` chunk'ı) bu karışımda yeniden üretilmedi; o yük için ayrı bir ölçüm gerekir.
- Ölçüm yalnız yerel derlemede yapıldı: M0 manifestinde `statusBadge` geçici olarak `'soon'`'dan `'beta'`'ya çevrildi, build sonrası geri alındı (`git status` temiz), repoda kalmadı. Neden: `soon` modüllerde erişim DB'ye gitmeden döner (`decideModuleAccess`), yani ölçülmek istenen yol çalışmaz. Bu değişiklikle yapılmamış ilk "after" koşusu (403 COMING_SOON) geçersiz sayılıp ayrıldı (`crw3/results-invalid-manifest-soon/`).
- Ham veri: `~/ng670-measure/crw3/results/` (WSL, repo dışında).

### DB yeniden başlatma davranışı (NG-670)

DB yeniden başlatılırsa yaklaşık 0,2 sn'lik bir pencerede istekler 401 ya da 500 alabilir; oturum kiracısız kalır (fail-closed: yanlış kiracının verisi dönmez) ve havuz kendiliğinden toparlanır. CRW2 ölçümünde (`~/ng670-measure/crw2/results/restart-http.tsv`) 376 istekte 348 `200`, 25 `401`, 1 `500` ve 2 `429` (test trafiği) görüldü.

### 5. Start Dev Server
```bash
pnpm dev
# Open http://localhost:3000
# Login: alice@fabrika.local / password
# Dashboard: E10.1 KPI should show real data (6 KPI + seed counts)
```

---

## Doğrulama

- [x] Docker running (docker ps)
- [x] Postgres healthy (pg_isready)
- [x] Migrations applied (pnpm db:migrate)
- [x] Seed counts OK (20 calls, 5 opp, 15 decisions, 10 efforts)
- [x] Dev server runs (pnpm dev)
- [x] Dashboard real data (not in-memory fallback)

---

## Kanıt Dosyası

`docs/agent-results/TASK-MTQ32X4CFRMR5-devops-defne.md`
