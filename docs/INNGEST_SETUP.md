# Zamanlanmış işler kurulumu — graphile-worker (dosya adı eski: INNGEST_SETUP)

> **Bu dosyanın adı tarihsel.** Inngest kaldırıldı (29.09.2026, ADR-0008). Hesap, `INNGEST_*` anahtarı, `/api/inngest` ucu ve
> Inngest panosu **yoktur**. Zamanlanmış işleri `pnpm jobs:worker` süreci koşturur. Genel anlatım: [`INNGEST.md`](INNGEST.md).

## Hızlı kurulum (yerel)

1. Veritabanı hazır olsun (`pnpm db:setup`). Worker kendi `graphile_worker` şemasını ilk açılışta kendisi kurar; Prisma bu
   şemaya dokunmaz (ADR-0008 §3).
2. `.env.example` değişkenleri (`src/lib/env.ts`):
   - `JOBS_CRON_ENABLED` — boşsa üretim dışında açık sayılır; **üretimde `true` ya da `false` yazılmak zorunda**, yoksa worker başlamaz.
   - `JOBS_DATABASE_URL` — isteğe bağlı; yoksa `DATABASE_URL` kullanılır (`jobsConnectionString`).
   - `JOBS_CONCURRENCY` — bir worker'ın aynı anda koşturduğu iş sayısı; boşsa 2.
   - `WORKER_URL`, `WORKER_TOKEN` — yalnız K2 için Python worker.
3. Uygulama ile birlikte ayrı bir terminalde worker'ı başlat:
   ```bash
   pnpm dev            # Next.js :3000
   pnpm jobs:worker    # zamanlanmış işler (ayrı süreç)
   ```
   Çıktı `[jobs] worker up (pid …)` ve iş listesini yazar. `Ctrl-C` uçuştaki işler bitince durdurur.

Worker'ı Next.js ile aynı yerde çalıştırmak gerekmez; yalnız aynı veritabanını görmesi yeter. İstediğiniz kadar worker
açabilirsiniz, her cron tiki toplamda bir kez koşar (ADR-0008 §5).

## İşler

Liste ve cron'lar `src/lib/jobs/schedule.ts` içindeki `SCHEDULE` tablosundadır (UTC). İş gövdeleri
`src/lib/jobs/tasks/`. Özet tablo ve ayrıntılar: [`INNGEST.md`](INNGEST.md).

## Bir işi elle çalıştırmak

```bash
pnpm jobs:enqueue -- k1-daily-calls
pnpm jobs:enqueue -- agency-monthly-report --period 2026-10
pnpm jobs:enqueue -- <iş-adı> --force     # önceki elle eklenen iş kalıcı başarısız olduysa yeniden kuyruğa al
```
İşi çalışan bir `pnpm jobs:worker` alır; worker yoksa iş kuyrukta bekler. İş gövdesini kuyruksuz koşturan betikler:
`pnpm jobs:k1`, `pnpm jobs:k2 -- --month YYYY-MM`, `pnpm jobs:alerts-sweep`, `scripts/run-feedback-digest.ts`.

### Yetim AI kredi rezervasyonları (NG-498)

`pnpm jobs:ai-reserve-reconcile -- --since <ISO>` çöken süreçlerin bıraktığı, ne `refund:` ne `settle:` satırı olan
`usage:<modül>` borçlarını bulur ve iade eder. Varsayılan **dry-run**; yazmak için `--apply`.

- `--since` zorunlu: settle işaretinin devreye girdiği an. Bundan önceki teslim edilmiş işler işaretsizdir ve iade edilirdi.
  Her modülün tabanı `settleFloor` ile gelir (`src/lib/ai-reservation-reconcile.ts`): M17/M18 için `SETTLE_MARKER_FLOOR`,
  genel modüller (M2/M6/M7/M9/M10) için `GENERIC_SETTLE_FLOOR`; işaret aynı yayınla canlıya çıktığından ikisi de
  2026-12-16T21:15:00Z. Bu tabandan önceki `--since` reddedilir; taban `null` olsaydı genel modüller hiç taranmazdı.
  Taban, dev commit'inin ya da birleşmesinin zamanına (ör. 2026-12-08T10:07:31Z, 2026-12-09T07:44:14Z) ayarlanmamalı: dev canlı değildir ve canlı deploy'dan önce
  bir taban, canlıda teslim edilmiş işleri iade ettirebilir.
  Dayanak: işareti yazan ilk canlı sürüm `efe80899`; son süreci (worker) 2026-12-16 21:09:56.955 UTC'de başladı, taban
  bunun birkaç dakika sonrasıdır. Tabanı öne alma. Önce dry-run çıktısı incelenir; canlıda `--apply` ayrı onay ister
  (RELEASE_CHECKLIST §3.1).
- `--before-minutes` (varsayılan ve asgari `MIN_IN_FLIGHT_MINUTES` = 16 dk): daha genç borçlar uçuştaki bir koşu olabilir,
  atlanır. Değer, toplam çağrı sınırından türetilir: `LLM_CALL_TOTAL_MS` (10 dk) + yeniden deneme taşması
  `LLM_RETRY_OVERSHOOT_MS` (7 sn) + kurtarma kuyruğu `RECONCILE_TAIL_MS` (5 dk), dakikaya yukarı yuvarlanır
  (`src/lib/llm-limits.ts`, `src/lib/ai-reservation-reconcile.ts`). Önceki asgari 30 dk'ydı.
- Toplam çağrı sınırı (NG-510): `generateCompletion` içindeki her rezerveli çağrı, başlangıcından itibaren en fazla
  `LLM_CALL_TOTAL_MS` (10 dk) sürer; yeniden denemeler, geri çekilmeler ve gövde okuma dahil. M17'nin kendi `deadlineAt`'i
  daha kısaysa o geçerlidir (sınır yalnızca kısaltır). Sınırla kesilen çağrı iade edilir (`refund:`), settle yazılmaz.
- `--modules` (varsayılan `M18`): bilinmeyen modül hata verir. M17 kendi süpürücüsüyle (`m17-stale-runs`) kurtarılır.
- Çıktı JSON'dur; bir iade başarısız olursa `llm-refund` hata alarmı açılır ve çıkış kodu 1 olur.
- İade, ledger'a `refund:<modül>` satırı yazar; ikinci koşu bu satırı görüp hiçbir şey yazmaz (idempotent).

## İzleme ve uyarılar

- Worker logu (`[<iş>] START/DONE/FAIL …`).
- `SystemAlert` `source: job-queue`, kaynağa göre:
  - `missed-tick` ve `stuck`: `job-queue-health` yazar (her saat :05 UTC; `src/lib/jobs/tasks/job-queue-health.ts:50,69`).
  - `exhausted`: önce `defineJob` son denemede yazar (`src/lib/jobs/define.ts:59-68`); `job-queue-health` aynı `dedupeKey` ile yedek olarak yazar (`job-queue-health.ts:60`).
  - `cron-disabled`: `job-queue-health` DEĞİL, worker kendisi yazar; açılışta bir kez ve yalnız `NODE_ENV=production` iken (`src/lib/jobs/worker.ts:36-47`).
  - `JOBS_CRON_ENABLED=false` iken crontab boştur (`worker.ts:34`); `job-queue-health` o worker'da hiç koşmaz. Hiçbir cron'lu worker yoksa saatlik kontrol de koşmaz (ADR-0008 §9.3), `cron-disabled` alarmı saatlik beklenmemeli, açılışta yazılır.
- Dışarıdan kalp atışı kontrolü (`job-queue-health` satırının `last_execution` değeri 70 dakikadan eskiyse alarm) ADR-0008
  §9.3'te önerildi ve o yazıldığı sırada **yoktu**.

## Yeni iş eklemek

1. `src/lib/jobs/tasks/<ad>.ts` içinde `defineJob('<ad>', async ({ payload, tick }) => …)` ile görevi yaz; iş mantığını
   saf bir `runX()` fonksiyonuna ayır, böylece betik ve test aynı yolu çağırır.
2. `src/lib/jobs/schedule.ts`: `JOB_IDS`'e adı ekle; cron'lu ise `SCHEDULE`'a satır ekle (`cron`, `maxAttempts`, gerekirse
   `fill` ve `queue`). Cron'suz (yalnız elle/olay) iş `SCHEDULE`'a girmez.
3. `src/lib/jobs/tasks/index.ts`'e görevi kaydet.
4. Payload/çıktı şemaları `src/lib/jobs/events.ts`'te (Zod).
5. `src/lib/jobs/tasks/__tests__/` altına test ekle.

## Üretim kontrol listesi

- [ ] `pnpm jobs:worker` sürekli açık bir süreç olarak çalışıyor (`restart=always`); barındırma kararı ADR-0008 §4'te
      "açık" olarak işaretliydi.
- [ ] `JOBS_CRON_ENABLED` açıkça `true` (ya da bilinçli `false`).
- [ ] Dağıtım sırası ADR-0008 §9.2'ye uygun (worker, eski zamanlayıcı kapandıktan sonra `true` ile).
- [ ] K2 için `WORKER_URL` / `WORKER_TOKEN`; ve gerçek kaynak yoksa K2'nin hata vereceğinin bilinmesi (`INNGEST.md` K2 notu).
- [ ] `SMTP_*` doldurulmuş (alerts, digest e-postaları).
- [ ] İlk günlük tikten sonra `SystemAlert` `job-queue` kaynağına ve worker loguna bakıldı.

## Sorun giderme

- **Hiçbir iş koşmuyor:** worker çalışıyor mu, `JOBS_CRON_ENABLED` ne, `DATABASE_URL`/`JOBS_DATABASE_URL` doğru veritabanını
  gösteriyor mu.
- **Worker üretimde açılmıyor:** `JOBS_CRON_ENABLED` tanımsız (`JobsCronUnsetInProductionError`).
- **Kaçan tik:** `job-queue:<iş>:missed-tick` alarmı; elle telafi `pnpm jobs:enqueue -- <iş>`.

---

**Referanslar:** `docs/adr/ADR-0008-own-job-queue-graphile-worker.md` · `src/lib/jobs/schedule.ts` · `src/lib/jobs/worker.ts`
