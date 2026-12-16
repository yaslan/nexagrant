---
sözleşme: 3
görev: TASK-MW2STA9K7N5C2
kod: NG-45
ajan: de-gnd
motor: claude
tip: runtime/veri
okur: ekip
hüküm: Kısmen bitti. CORDIS HORIZON tam yükleme bellek sınırında (1,37 GiB, 4 GB heap altında) tamamlandı, ikinci koşu idempotent kaldı, bayat RUNNING koşusu FAILED'a çevrildi ve SystemAlert üretildi, K1 (SEDIA) Call'ı 22'den 386'ya çıkardı. Canlı Hostinger veritabanına yükleme YAPILMADI (kartta "canlı veritabanı yok, NG-87 bloke" yazıyor). Push ve gate henüz koşmadı (aşağıda ara durum).
platform: Linux (WSL2 Ubuntu 24.04, Docker pgvector pg16 konteyneri `ng45-pg` 127.0.0.1:5640, Node v26.5.0, pnpm 11.25.0). mac ve Windows'ta koşulmadı: dokunulan kod (CORDIS CSV okuma, Prisma batch yazımı, cron/job tanımı) platforma bağlı değil. Hostinger canlıda koşulmadı: canlı veritabanı erişimi yok.
sürüm: 3
tarih: 2026-11-29T18:10:00Z

# NG-45 (TASK-MW2STA9K7N5C2) DV-06 SEDIA + CORDIS senkronu, de-gnd ara rapor

**Hüküm:** Kısmen bitti. Yerel izole DB'de üç kanıt (bellek sınırı, bayat koşu, gerçek kaynak) alındı. Canlı yükleme yapılmadı; DoD'nin "Call ve CordisProject > 0 (canlı)" maddesi açık.

## Durum özeti
| DoD maddesi (kart) | Durum | Kanıt |
|---|---|---|
| Call ve CordisProject satır sayısı > 0 | Yerel izole DB'de evet (Call 386, CordisProject 24419). Canlı Hostinger'da hayır: erişim yok | aşağıda |
| İdempotent yükleme | Kanıtlandı: ikinci koşu hash ile atlandı, sayılar değişmedi | Koşu 2 |
| Bayat koşu kapanışı (yeni) | Kanıtlandı: RUNNING → FAILED + SystemAlert | Kanıt C |
| Kaynak ve lisans notu | Kaynak: HORIZON `cordis.europa.eu/data/cordis-HORIZONprojects-csv.zip`, H2020 ve SEDIA/TÜBİTAK kaynakları kodda. Lisans metni bu raporda yok | importer.ts:94-95 |
| Platform beyanı | Linux (WSL2). mac ve Windows koşulmadı | üstte |

## Kanıt A: tam HORIZON yükleme, bellek sınırı (Koşu 1)
Komut: `npx tsx scripts/cordis-import.ts --dataset=HORIZON` (`/usr/bin/time -v`, varsayılan Node heap, DB `fabrika_test_ng45`).
```
✅ [CORDIS Import] Completed successfully in 41712ms
   Projects: 24419
   Organizations: 36164
   Participations: 151382
   Topics: 24419
   SciVocs: 53445
✅ [M1 Partner Profile Job] Generated 36164 org profiles and 1103989 co-participations in 19877ms.
Elapsed (wall clock) time: 1:02.12
Maximum resident set size: 1434916 kB
```
DB sonrası: `CordisProject=24419`, `CordisOrganization=36164`, `CordisImportRun`: `HORIZON|SUCCESS|{"projects":24419,"organizations":36164,"participations":151382,"topics":24419,"scivocs":53445,"skipped":{... 0}}`.
Not: Koşu 1'in RC değeri sarmalayıcıdan yakalanamadı (süreç sonunda `RC=` satırı yazılmadı). Başarı, log'daki "Completed successfully" satırı ve `SUCCESS` run satırıyla kanıtlı. Eski 4 GB OOM, bu koşuda oluşmadı. Önceki koşu (NG-45-de-gnd.md, v2) OOM vermişti; fark commit `64ee0391`'deki batch yazımı.

## Kanıt B: idempotentlik (Koşu 2)
Komut: aynı komut ikinci kez. Sonuç:
```
RC=0
ℹ️ [CORDIS Import] Zaten güncel (File hash unchanged for HORIZON). Skipped.
Elapsed (wall clock) time: 0:24.77   Maximum resident set size: 325436 kB
```
Sayılar: `CordisProject` koşu 1 sonrası 24419, koşu 2 sonrası 24419. Değişmedi.

Ayrıca K1 (SEDIA + TÜBİTAK + Eurostars), `npx tsx scripts/run-k1-daily.ts`, RC=0:
- sedia ok, tubitak ok (topicsProcessed 54), eurostars `HTTP 403` (kaynak düştü, iş kırılmadı, SystemAlert üretildi).
- Sayım: `Call` 22 → 386, `Topic` 1112, `CordisProject` 24419.
- Önceki K1 koşusunda aynı kaynak sayıları (1039 sedia, 54 tubitak) görüldü; bu koşuda sayılar yalnız final haliyle raporlandı.

## Kanıt C: bayat RUNNING koşusunun FAILED'a çevrilmesi
Yöntem: izole DB'ye `CordisImportRun` satırı eklendi (`runId=ng45-stale-proof`, `dataset=HORIZON`, `startedAt = now() - 3 hours`, `status=RUNNING`). Sonra importer koşuldu. Sweep, hash kontrolünden önce çalıştığı için yeni koşu atlansa bile çalışır.
```
== before sweep
ng45-stale-proof|RUNNING|NULL
RC=0   (importer: "Zaten güncel ... Skipped")
== after sweep
ng45-stale-proof|FAILED|2026-11-29 18:06:03.74|Stale RUNNING: no finish was recorded (process killed before it could write FAILED).
== SystemAlert (source=k2_cordis_import)
k2_cordis_import|error|CORDIS HORIZON import run stayed RUNNING since 2026-11-29T15:06:03.290Z and was marked FAILED.
```
Sınır: sweep eşiği 2 saat (`sweepStaleCordisRuns`, importer.ts:463). Eşik altındaki gerçek bir koşu FAILED olmaz.

## Kanıt D: K2 zamanlanmış iş gerçek kaynağa bağlı mı
- `src/lib/jobs/tasks/k2-monthly-cordis.ts`: `k2MonthlyCordisTask`, `runK2MonthlyCordisImport` çağırıyor; bu fonksiyon `runCordisImport({dataset:'HORIZON'})` ve ardından `generatePartnerProfiles()` çalıştırıyor. Python worker'a istek atmıyor (eski yol MOCK veri yazıyordu).
- Birim testi: `src/lib/jobs/__tests__/k2-monthly-cordis-import.test.ts` (5 test) geçti. Aşağıdaki vitest koşusunda.
- **Açık risk (Kanıt dışı, kod okuması):** `scripts/run-k2-monthly.ts` (`pnpm jobs:k2`) hâlâ `runK2MonthlyCordis` çağırıyor, yani Python worker yoluna gidiyor, gerçek kaynağa değil. Zamanlanmış iş ile manuel komut farklı yollar izliyor. Bu commit'te düzeltilmedi. Karar: manuel komutun da `runK2MonthlyCordisImport`'a yönlenmesi mi, yoksa worker yolunun kaldırılması mı; lider kararı gerekiyor.
- Zamanlanmış iş tanımı canlıda henüz deploy edilmedi; bu bir canlı çalıştırma kanıtı değil.

## Testler
`npx vitest run tests/cordis-stale-run.test.ts tests/cordis-import.test.ts tests/cordis-csv.test.ts src/lib/jobs/__tests__/k2-monthly-cordis-import.test.ts`
```
Test Files 4 passed (4)
Tests 29 passed (29)
RC=0
```
Log: `docs/artifacts/NG-45/vitest-cordis-tests.log`. `cordis-csv` içindeki `[ERROR]` satırları, testin kasıtlı olarak tetiklediği SKIP_LIMIT_EXCEEDED hatalarıdır; başarısızlık değildir.

## Ekran görüntüsü
`docs/artifacts/NG-45/calls-list-sedia.png` (önceki koşudan, `/tr/calls`, izole DB). Bu ekran görüntüsü K1 sonrası Call=386 ile çekilmemiştir; yenilenmesi gerekiyor.

## Artifact dosyaları (docs/artifacts/NG-45/)
- `cordis-horizon-run1.log` / `.time`: tam yükleme ve bellek ölçümü
- `cordis-horizon-run2-skip.log` / `.time`: idempotentlik
- `cordis-stale-sweep-run.log`: sweep koşusu
- `k1-daily-run.log`: K1 koşusu
- `vitest-cordis-tests.log`: birim testler
- Toplam ~180 KB, `.gitignore` gerekmiyor.

## Riskler
1. Canlı Hostinger yükleme yapılmadı. DoD'nin canlı kısmı açık.
2. `pnpm jobs:k2` ile zamanlanmış iş farklı yollar izliyor (yukarıda).
3. K1 Eurostars kaynağı 403 veriyor; Eurostars verisi yüklenmiyor.
4. RUN 1'in RC'si yakalanmadı (log ve SUCCESS satırı kanıt).

## Açık sorular
1. `pnpm jobs:k2` yolu: gerçek kaynağa mı, worker'a mı yönlenmeli?
2. Canlı yükleme (K-587819 ve NG-87): kart "canlı veritabanı yok" diyor. Erişim sağlanınca canlıda aynı üç komut mı koşulmalı?

## Sonraki adım
1. `docs/artifacts/NG-45/` commit edilip `task/ng-45` dalına push edilecek; gate sırası bekleniyor (gate kilidi şu an ng-398 gate'inde).
2. Ekran görüntüsü yenilenip push sonrası raporun son sürümü (hüküm final) yazılacak.
3. PR #479 (task/ng-45) açıklaması güncellenecek.
