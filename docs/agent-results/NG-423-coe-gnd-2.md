# NG-423 — PR #507 inceleme bulgularının kapatılması (ikinci tur)

Bitti: K1 (bloke), K2-1 ve K2-2 kapatıldı; canlı gerçek-rol testi ve mutant kanıtı alındı; tam `pnpm gate` 2e727948 üzerinde yeşil. Push ve PR #507 gövdesi bu raporla birlikte yapılır (aşağıdaki "Sonraki adım").

Kart: TASK-MX76PDY8JTYPZ (NG-423) · Dal: `task/ng-423` · Önceki inceleme: `docs/agent-results/NG-423-coe-gnd.md` (crw-gnd, CHANGES) · Kod commit'i: `2e727948` · Platform: Linux (WSL Ubuntu-24.04) + Docker Desktop (Windows); macOS'ta koşulamadı (bu makinede macOS yok).

## Ne yapıldı

**K1 (bloke) — okuma yolu worker bağlantısına taşındı, yetki genişletmesi YOK.**
- Kök neden (ham kanıt, aşağıda): `known_since` Prisma'dan (`fabrika_app`) okunuyordu; `graphile_worker` şeması `fabrika_jobs` sahibinde, `fabrika_app`'in erişimi yok → `permission denied for schema graphile_worker`, hata yutuluyor, never-ok alarmı hiç açılmıyordu.
- Yeni `src/lib/jobs/known-since.ts`: `knownSinceOf(helpers, jobId)` okumayı `helpers.withPgClient` (worker'ın kendi bağlantısı, `JOBS_DATABASE_URL` → `fabrika_jobs`) üzerinden yapar. `scheduledSinceFrom(helpers)` bunu `alertIfFanoutStale`'e bağlar.
- `k1-daily-calls.ts` ve `alerts-sweep.ts` (`alertsSweepTask`) okuyucuyu `helpers`'tan enjekte eder. `call-changes.ts` artık Prisma okuyucusu içermez (`scheduledSinceFromWorker` kaldırıldı).
- Okuma hatası görünür: `<kaynak>:call-change-fanout-scheduled-since-read-failed` dedupeKey'li `error` SystemAlert (hata metni saklanmaz); bir sonraki başarılı okumada kapanır.

**K2-1 — sync yolunda alarm yazma hatası iş kırmıyor.** `alertIfFanoutStale` gövdesi try/catch içinde; asla throw etmez, hata yalnız loglanır. Sweep'in `finally`'si de aynı kontrolü çağırır (NG-423 önceki tur).

**K2-2 — testler gerçek okuyucuyu veya açık stub'ı enjekte eder.** Varsayılan (Prisma) okuyucu kaldırıldı; `db.$queryRaw is not a function` gürültüsü yok. `alerts-sweep-fanout.test.ts` worker `withPgClient`'ini mock'lar.

**Dokümantasyon:** `docs/DATA_MODEL.md` kayıp alarmı paragrafı yeni okuma yolu ve read-failed alarmıyla güncellendi.

## Kanıt (ham çıktı)

### K1 kök neden — gerçek roller, Prisma yolu (mutant A) kırmızı

Mutant: `knownSinceOf` worker bağlantısını yok sayıp `prisma.$queryRaw` ile okuyor (`fabrika_app`). Komut: `npx vitest run tests/call-changes-known-since.live.test.ts`:

```
× … the worker connection (fabrika_jobs) reads the job's known_since 50ms
Raw query failed. Code: `42501`. Message: `permission denied for schema graphile_worker`
× … the scheduled-since reader bound to the worker connection returns the same instant 8ms
Raw query failed. Code: `42501`. Message: `permission denied for schema graphile_worker`
✓ … the app role (fabrika_app, Prisma's role) is refused the same SELECT 2ms
× … a reader wired to the app role fails, so the stale check cannot work on it 7ms
Tests  3 failed | 1 passed (4)
```

Mutant geri alındı (`cp` yedekten, `cmp` özdeş), aynı dosya yeşil:

```
RESTORED: identical
 Test Files  1 passed (1)
      Tests  4 passed (4)
```

Üretimdeki belirtiyle birebir aynı hata (`permission denied for schema graphile_worker`); düzeltme olmadan never-ok alarmı hiç açılmazdı.

### Canlı testler — izole DB (`fabrika_test_ng423`, `pgvector/pgvector:pg16`, konteyner `ng423-pg`, port 55423)

`pnpm db:setup` → `exit=0`, `db-setup: done (127.0.0.1:55423/fabrika_test_ng423)`.

```
npx vitest run tests/call-changes-known-since.live.test.ts tests/call-changes-stale.live.test.ts
 Test Files  2 passed (2)
      Tests  15 passed (15)
```

Canlı `known-since` testi kendi geçici DB'sinde (`fabrika_known_since_<rastgele>`) koşar ve sonunda düşürür; kalıntı yok (`select datname … like 'fabrika_known_since%'` → boş).

### Birim testleri (WSL)

```
tests/call-changes-never-ok.test.ts  ✓ 9 tests
tests/call-changes.test.ts           ✓ 45 tests
tests/call-changes-alerts.test.ts    ✓ 14 tests
src/lib/jobs/tasks/alerts-sweep-fanout.test.ts ✓ 6 tests
tests/k1-sync-topics.test.ts         ✓ 9 tests
 Test Files 5 passed (5) · Tests 83 passed (83)
```

### Tam paket, lint, typecheck

```
pnpm lint       → exit 0
pnpm typecheck  → exit 0
pnpm test       → exit 0 · Test Files 692 passed | 4 skipped (696) · Tests 9827 passed | 76 skipped (9903)
```

### Tam kapı (`E2E_PORT=3107 pnpm gate`, commit 2e727948)

```
GATE_EXIT=0
771 passed (30.2m) · 24 skipped · 0 failed        (Playwright e2e)
✅ i18n check passed
✅ 72 kiracıya özel tabloda politika yerinde ve izolasyon fabrika_app rolüyle GERÇEKTEN ölçüldü
✅ Öksüz alarm yok (scripts/check-orphan-alerts.ts; açık SystemAlert 40, tenant'ı silinmiş 0)
```

`Invalid environment variables` satırları env doğrulama testlerinin kendi beklenen çıktısıdır (kırmızı adım değil).

### Ara hata ve düzeltmesi (dürüst kayıt)

Canlı testin ilk sürümü paylaşılan test DB'sinde `graphile_worker` şemasını `fabrika_jobs` sahipliğinde oluşturuyordu. Bu şema sonraki tam `pnpm test` koşusunda 8 kuyruk testini kırdı (`evidence-scan.live`, `g0-rescore-queue`: `expected [] to deeply equal [ Array(1) ]`). Şemayı düşürüp iki dosyayı yeniden koşunca 21 geçti. Düzeltme: canlı test artık her koşuda kendi geçici DB'sinde çalışıp sonunda düşürüyor. Düzeltmeden sonra tam paket yeşil (yukarıda).

## Değişen dosyalar

- `src/lib/jobs/known-since.ts` (yeni) — worker bağlantısından okuyucu
- `tests/call-changes-known-since.live.test.ts` (yeni) — gerçek roller, geçici DB
- `src/lib/calls/call-changes.ts` — `alertIfFanoutStale` asla throw etmez; read-failed alarmı; Prisma okuyucusu yok
- `src/lib/jobs/tasks/k1-daily-calls.ts` — okuyucu `helpers`'tan
- `src/lib/jobs/tasks/alerts-sweep.ts` — `runAlertsSweep` finally; okuyucu `helpers`'tan
- `src/lib/jobs/tasks/alerts-sweep-fanout.test.ts` — worker `withPgClient` mock'u; `FANOUT_SCHEDULED_JOB_ID` export'u
- `tests/call-changes-never-ok.test.ts` — read-failed, başarılı okuma kapatır, yazma hatası loglanır
- `docs/DATA_MODEL.md` — kayıp alarmı paragrafı
- `docs/agent-results/NG-423-coe-gnd-2.md` — bu rapor

Dokunulmadı: `vitest.config.mts`, migration, GRANT/SECURITY DEFINER (yetki genişletmesi yok).

## Riskler

- **Canlıda `fabrika_app`'in `graphile_worker` erişimi ölçülmedi.** Repoda grant yok; canlı kanıt yalnız yerel izole DB'de (`fabrika_app` → 42501). Canlı doğrulama için `JOBS_DATABASE_URL`'in `fabrika_jobs` olduğu (`deploy/vps/RUNBOOK.md:138`) ve okuma hatası alarmının çıkmadığı kontrol edilmeli.
- **`JOBS_DATABASE_URL` tanımsızsa** worker `DATABASE_URL` (`fabrika_app`) ile bağlanır; okuma düzgün biçimde `read-failed` alarmı üretir (beklenen davranış, sessiz kalmaz).
- Live test, paylaşılan kümede `fabrika_jobs` rolünü `NOLOGIN` olarak oluşturur (global nesne; idempotent).
- `tr-agency-calls` `persistAgencyRun` üretimde çağrılmıyor (önceki turda belirtildi); sweep kontrolü bunu kapsıyor.

## Açık sorular

- Yok (K1 için yetki kararı gerekmedi; kullanılan rol modeli mevcut `fabrika_jobs` sahipliği).

## Sonraki adım

1. Bu rapor commit'lenir, `task/ng-423` push edilir; pre-push kancası tam `pnpm gate`'i HEAD üzerinde yeniden koşar (kapı yukarıda `2e727948` için yeşil).
2. PR #507 taslak kalır; gövde bu sonuçla güncellenir (kabul kriterleri işaretli).
3. Kart TASK-MX76PDY8JTYPZ review'a alınır.
