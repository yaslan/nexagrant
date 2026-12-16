# Runbook (İÇ BELGE) — K2 CORDIS içe aktarımı

> Sürüm 1.0 · 06.12.2026 · Hazırlayan: DE-NG (de-gnd) · Kart: TASK-MXC1TZVGEJBN (NG-457)
>
> **Üretim veritabanında içe aktarımı yalnız patron onayıyla başlat.** Bu belge nasıl yapılacağını anlatır, izin vermez.

## 1. Ne işe yarar

M8 Konsorsiyum ekranındaki "Aday Bul" ve M1 "Ortak Arama", CORDIS ortak grafiğinden beslenir
(`CordisProject`, `CordisOrganization`, `CordisParticipation`, `CordisPartnerProfile`). Bu tablolar
boşken (yeni kurulumda öyledir) "Aday Bul" aday üretemez. Koltukta şu mesaj görünür: "Ortak veritabanı
(CORDIS) henüz içe aktarılmadı". Platform yöneticisi bu mesajda `/admin/cordis` bağlantısını görür.

İçe aktarma işi `k2-monthly-cordis`. Kodda `runK2MonthlyCordisImport` (`src/lib/jobs/tasks/k2-monthly-cordis.ts`). Sırası:
1. Horizon Europe tam CORDIS dökümünü indirir: `https://cordis.europa.eu/data/cordis-HORIZONprojects-csv.zip`.
2. Dökümü `tmp_cordis/` altına yazar, normalize eder ve `CordisImportRun` satırı tutar.
3. `generatePartnerProfiles` ile M1 ortak profillerini üretir.

İş idempotent, yani iki kez koşmak güvenlidir: aynı ay yeniden koşunca satırlar upsert edilir.

## 2. Ön koşullar

- `DATABASE_URL` hedef DB'yi gösterir. Kuyruk `JOBS_DATABASE_URL` kullanır, o yoksa `DATABASE_URL`.
- Sunucudan `cordis.europa.eu` adresine giden HTTPS açık olmalı. Döküm birkaç yüz MB'tır, `tmp_cordis/` için disk payı bırak.
- **Kuyruk yolu için** bir iş işleyicisi (worker) çalışıyor olmalı: `pnpm jobs:worker` (`scripts/jobs-worker.ts`).
  Canlıda bu iş `deploy/cpanel/worker.sh` ile cron + `flock` üzerinden yürür (`docs/DEPLOY-NEXAGRANT-HOSTINGER.md` §3).
  Worker yoksa iş kuyrukta bekler ve hiçbir şey olmaz.
- `JOBS_CRON_ENABLED=false` ise aylık cron koşmaz. Elle kuyruğa alınan iş yine de koşar.

## 3. Üç yol

### 3.1 Zamanlanmış (varsayılan)
Cron `0 4 1 * *`, UTC: her ayın 1'i saat 04:00'te koşar (`src/lib/jobs/schedule.ts`). En fazla 5 deneme
yapılır. Kaçırılan tik 1 gün içinde telafi edilir. Worker çalışıyorsa elle bir şey yapmak gerekmez.

### 3.2 Yönetim Konsolu düğmesi (önerilen elle yol)
1. Sol menüde **Yönetim Konsolu → CORDIS Ortak Verisi** sayfasına gir (`/tr/admin/cordis`).
2. **"İçe aktarımı kuyruğa al"** düğmesine bas. Bu, içinde bulunulan ay için `k2-monthly-cordis` işini
   kuyruğa ekler (`handleQueueK2Import`). İçe aktarımı istek içinde **çalıştırmaz**. Her basış
   `cordis.k2_import.queued` audit kaydı yazar.
3. Ekranda üç olası sonuç vardır:
   - "İş kuyruğa alındı (AAAA-AA)": iş eklendi.
   - "Bekleyen ya da çalışan bir K2 içe aktarımı zaten var": iş anahtarı `k2-monthly-cordis:manual`
     olduğu için ikinci kopya eklenmedi.
   - "İş kuyruğa eklenemedi": kuyruk DB'sine ulaşılamadı. Ayrıntı sunucu günlüğünde `[admin/cordis] k2 enqueue failed` satırındadır.
4. Worker işi bitirince sayfayı yenile. Durum kartı son `CordisImportRun` kaydını ve dört tablonun sayısını gösterir.

Aynı sayfadaki **"Sınırlı deneme içe aktarımı"** bloğu eski, istek içinde çalışan yoldur. Satır sınırı
vardır. Yalnız küçük deneme için kullan, tam içe aktarma için kullanma.

### 3.3 Komut satırı
```bash
pnpm jobs:k2                     # içinde bulunulan ay, aynı süreçte koşar (worker gerekmez)
pnpm jobs:k2 -- --month 2026-12  # belirli bir ay (YYYY-MM; geçersiz ay reddedilir)
pnpm jobs:enqueue -- k2-monthly-cordis --month 2026-12   # yalnız kuyruğa al (worker koşturur)
```
`pnpm jobs:k2` çıkış kodları: `0` başarılı, `1` iş hata verdi, `2` kullanım hatası (ör. bozuk `--month`).

## 4. Doğrulama sorgusu

```sql
-- Son içe aktarım
select "runId", dataset, status, "startedAt", "finishedAt", "rowCounts", error
from "CordisImportRun" order by "startedAt" desc limit 3;

-- Grafik dolu mu
select
  (select count(*) from "CordisProject")        as projects,
  (select count(*) from "CordisOrganization")   as organizations,
  (select count(*) from "CordisParticipation")  as participations,
  (select count(*) from "CordisPartnerProfile") as partner_profiles;

-- Kuyrukta bekleyen / kilitli elle iş
select id, key, attempts, max_attempts, run_at, locked_at, last_error
from graphile_worker.jobs where task_identifier = 'k2-monthly-cordis';
```
Başarılı koşudan sonra son `CordisImportRun` satırının `status` değeri `SUCCESS` olur, `participations > 0`
ve `partner_profiles > 0` olur. Bu durumda "Aday Bul" artık "veri yok" demez. Eşleşen ortak yoksa
"CORDIS verisinde bu koltuğa uyan aday bulunamadı" der; bu farklı bir durumdur ve veri sorunu değildir.

## 5. Sorun çıkarsa

- İş başarısız olursa `SystemAlert` satırı açılır (`/admin/alerts`). Kaynak `k2_cordis_import` içe aktarıcı hatalarını, `k2_monthly_cordis` iş düzeyindeki hataları (ör. geçersiz ay) gösterir. CORDIS
  şeması değiştiyse iş kırılmaz, yalnız alarm üretir (CLAUDE.md kural 6).
- Elle eklenen iş kalıcı olarak düştüyse yeniden kuyruğa al: `pnpm jobs:enqueue -- k2-monthly-cordis --force`.
- Kuyrukta takılı ve kilitli bir iş varsa worker'ı `worker.sh stop` ile durdur. `graphile_worker` tablolarını elle silme.
- `partner_search_ingestion_enabled` bayrağı bu işle ilgisizdir (Partner Search alımı). Bu runbook kapsamında ona dokunma.
