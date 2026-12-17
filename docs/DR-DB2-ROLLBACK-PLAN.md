# DB-2 (VPS Postgres) geri dönüş planı — NG-576

- **Kapsam:** Canlı veritabanı VPS'teki Postgres (DB-2, compose `postgres` servisi, volume `fonbridge_pgdata`, container `fonbridge-postgres`). Dayanak: ADR-0012 §5 ("14 günlük geri dönüş yalnız DNS değildir"), NG-572 (PR #631).
- **Durum etiketi:** Bu belge **plandır**. Bir senaryonun "kurulu" olduğu yalnız canlıda doğrulanmış ise söylenir. Bu belgedeki her "belgede yazıyor" ifadesi, canlıda ölçülmemiş demektir.
- **Karar sahibi:** RPO/RTO hedefleri ve yedek sıklığı **patron kararıdır** (§4). Bu belge bu değerleri karara bağlanmış gibi yazmaz; seçenek ve öneri sunar.
- **Canlıya yazma yok.** Bu belgedeki hiçbir komut canlıda çalıştırılmamıştır. Canlıda okuma dahil her ölçüm için ayrı patron onayı gerekir.

## 1. Bugünkü durum (belge ile canlının ayrımı)

| Konu | Belgede yazan | Canlıda doğrulanmış mı |
|---|---|---|
| DB-2 canlı veritabanı | `deploy/vps/RUNBOOK.md` §4-D: PG 16.16, yalnız `127.0.0.1` yayını, TLS yok (K5) | NG-567 ölçümü (2026-12-06) bildirmiş; bu planda yeniden ölçülmedi |
| Yedek betiği | `scripts/backup/pg-backup.sh` (repoda VAR) | Yerel prova dışında çalıştırılmadı |
| Yerel yedek (sunucuda, aynı disk) | RUNBOOK §4-D: elle `docker exec … pg_dump -Fc` → `/var/backups/fonbridge-db/` | **Düzenli çalıştırılıyor mu: bilinmiyor.** Bu planda ölçülmedi |
| Günlük R2 yedeği | `deploy/vps/backup-to-r2.sh` + `fonbridge-backup.cron` (repoda VAR). Belge (RUNBOOK §4-D, RELEASE_CHECKLIST §4) 16.12.2026'da "kurulu değil" diyordu | **Canlıda ÇALIŞIYOR** (lider salt-okur ölçümü, 17.12.2026): `/etc/cron.d/fonbridge-backup` her gece 01:30 sunucu saati (İstanbul; UTC karşılığı 22:30); log `/var/log/fonbridge-backup.log`; ilk kayıt 2026-12-08T17:46:55Z; son otomatik yedek 2026-12-16T22:30Z, `fonbridge-20261216T223001Z.dump.age`, 9 047 840 bayt, "R2'de doğrulandı", toc_entries=1411. **Ölçülmeyenler:** kovanın bölgesi, kovadaki saklama kuralı, bu kovadan gerçek geri yükleme. Bu belgedeki repo değişiklikleri canlıya uygulanmadı. |
| `age` şifreleme anahtarı | K8 (patron kasası) | Açık karar |
| R2 kovası ve yazma token'ı | K8 | Açık karar |
| Dış kalp atışı (yedek başarısızlık uyarısı) | K9 / RELEASE_CHECKLIST §5.3 | Açık karar |
| DB-1 (Supabase) geri dönüş hedefi | K13 (proje, bölge, host teyidi yok) | **Doğrulanamadı**: DB-1'in hâlâ erişilebilir olup olmadığı belgede yazmıyor |
| Restore provası | `pg-restore-drill.sh` (izole konteyner) | Bu planın §5'inde izole DB'de koşuldu (ham çıktı ve süre raporda) |

**Sonuç (17.12.2026 düzeltmesi):** Canlıda **günlük otomatik yedek ÇALIŞIYOR** ve R2'ye yazıyor (yukarıdaki satır; lider salt-okur ölçümü). Önceki sürüm "otomatik yedek yoktur" diyordu; bu yanlıştı ve düzeltildi. Yerel kopya (sunucu diski) hâlâ aynı disktedir; dış kopya R2'dedir. R2 kovasının bölgesi, saklama kuralı ve kovadan geri yükleme **ölçülmedi**; S3 RPO'su bu yüzden aşağıda yalnız "en fazla ~24 sa" olarak ve geri yükleme doğrulanmadan yazılır.

## 2. Senaryolar

Her senaryoda RPO = "kabul edilebilir en fazla veri kaybı" (öneri), RTO = "hizmetin geri gelme süresi" (öneri). Öneriler §4'te patron kararına bağlanır.

### S1 — Hatalı uygulama sürümü (şema değişmedi)

- **Tetikleyici:** Yeni web/worker imajı hata veriyor; veri şeması değişmedi.
- **Adımlar** (RUNBOOK §7 "Uygulama geri alma"; her adım ayrı ✋ onay):
  1. `worker` durdur (`stop -t 300`), kilitli iş sayısını 0 doğrula.
  2. `git checkout <önceki-commit>` (önceki commit'i güncellemeden önce kaydet).
  3. `fonbridge-web:prev` ve `fonbridge-worker:prev` etiketlerini `:local`'e ata.
  4. `up -d --no-build web worker`; `GET /api/health` → 200.
- **Ön koşul:** Güncelleme öncesi `:prev` etiketleri atılmış olmalı (RUNBOOK §6 adım 0b). Atılmadıysa geri alma imaj yeniden derleme gerektirir; RTO uzar.
- **RPO:** 0 (veri yazılmadı, geri alınan bir şey yok).
- **RTO (öneri):** 15–30 dk (yalnız adımların süresi; ölçülmedi).
- **Sorumlu:** Yayını yapan lider (onay) + nöbetçi geliştirici (adımlar). DB'ye dokunulmaz.
- **Kabul ölçütü:** `/api/health` 200, giriş yapılabiliyor, `SystemAlert` akışı normal.

### S2 — Hatalı migrasyon (veri şeması ya da veri değişti)

- **Tetikleyici:** Migrasyon yanlış veri yazdı ya da şemayı bozdu.
- **Adımlar:**
  1. Worker'ı durdur (migrasyon sırasında yazım yok).
  2. Şema değişikliği `.down.sql` ile geri alınabiliyorsa ters sırada uygula (RUNBOOK §7; `docs/RELEASE_CHECKLIST.md` §3.2 "geri dönüş notları", `m4-double.sql` gibi not gerektiren migrasyonlar **uygulanmadan** geri dönülmez). Her adım ✋.
  3. `.down.sql` yoksa veya veri zarar gördüyse: **S4-DB yolu**: yedekten boş bir hedef DB'ye geri yükle (`pnpm backup:restore`, RELEASE_CHECKLIST §4.4), sonra `db:rls` + `rls:verify --require-db`, sonra uygulamanın `DATABASE_URL`'ini yeni DB'ye çevir (✋). Eski DB silinmez.
- **Ön koşul (her migrasyondan önce, zorunlu):** Taze `pg_dump` (RUNBOOK §4-D yedek komutu). Bu olmadan migrasyon yapılmaz.
- **RPO:** Son taze dökümden bu yana yazılan her şey. Migrasyon öncesi döküm alınmışsa RPO = döküm anı → migrasyon anı arası kayıp.
- **RTO:** `.down.sql` ile: ~15–45 dk (tahmin; ölçülmedi). Yedekten boş DB'ye geri yükleme: **ölçüm §5'te** (izole DB, küçük veri); canlı büyüklükte tahmin yapılmaz, canlı veri boyutu bilinmiyor.
- **Sorumlu:** Veri mühendisi (de-gnd) hazırlar ve koşar; her ✋ adım patron onayıyla. `.down.sql`'in veriyi geri getirmediği her durumda patron kararı.
- **Kabul ölçütü:** `rls:verify --require-db` yeşil; satır sayıları önceki döküm ile aynı (± geri alınan pencere).

### S3 — VPS kaybı (sunucu, disk ya da container verisi yok)

- **Tetikleyici:** Hostinger KVM 4 erişilemez, disk bozuk, ya da `fonbridge_pgdata` silinir.
- **Mevcut durum (17.12.2026, lider ölçümü):** Canlıda R2'ye günlük şifreli yedek yazılıyor (§1). Yerel döküm aynı diskte; disk kaybında o gider, R2 kopyası kalır. Kovanın bölgesi ve kovadan geri yükleme **ölçülmedi**.
- **Adımlar (mevcut R2 yedeğinden geri dönüş; geri yükleme henüz canlı kovadan denenmedi):**
  1. Yeni VPS (KVM 4 ya da yedek sağlayıcı), Docker, CloudPanel/DNS (RUNBOOK §1–§3).
  2. `.env.prod` ve `.env.db` patron kasasından yeniden girilir (RELEASE_CHECKLIST §2; `AUTH_SECRET`, `CALENDAR_ENCRYPTION_KEY` kaybı geri dönülmez).
  3. R2'den en yeni `fonbridge-<damga>.dump.age` ve `.sha256` indirilir; `age -d -i <özel-anahtar>` ile çözülür (özel anahtar sunucuda **yoktur**; patron kasasından geçici alınır).
  4. `sha256sum -c`; boş DB'ye `pg-restore.sh` (§4.4 adım 3); `db:rls`, `rls:verify --require-db`.
  5. Uygulama başlatılır; DNS gerekiyorsa yeni IP'ye (TTL 300 — RUNBOOK §3).
  6. K1 (`run-k1-daily.ts`) ve sonraki işler çalışır; silinmiş kayıtların yeniden silinmesi için `users-scheduled-deletion` ve `public-lead-cleanup` elle koşulur (RELEASE_CHECKLIST §4.1).
- **RPO (günlük yedek varken):** en fazla ~24 sa (cron günlük; kayıp = son başarılı R2 yedeği ile olay anı arası). Son otomatik yedek 2026-12-16T22:30Z; bu, 17.12 ölçümündeki son kayıttır. **Doğrulanmamış:** bu RPO, R2'den gerçek bir geri yükleme ile kanıtlanmadı; yedeğin okunabilirliği (`age -d`, geri yükleme) canlı kovadan henüz denenmedi. Ayrıca yedek başarısızlığı dışarı bildirilmez (D7 ertelendi): sessiz kırılma, RPO'yu günlerce büyütebilir.
- **RTO (öneri):** 4 saat (RELEASE_CHECKLIST §4.2 önerisi). Yeni VM kurulumu dahil; ölçülmedi.
- **Sorumlu:** Patron (sunucu sağlayıcısı ve sırlar), de-gnd (geri yükleme ve doğrulama).

### S4 — Eski barındırmaya dönüş

- **Tetikleyici:** VPS'te uygulama ya da veri geri alınamaz hâle gelir ve eski barındırmaya (Hostinger Cloud, `nexagrant.com` vhost; DB-1 Supabase) dönülmek istenir.
- **Önemli:** ADR-0012 "14 gün Hostinger vhost'u dokunulmadan kalır" diyor. **Ama veritabanı artık DB-2'de.** Eski vhost'a dönüş, DB-2'de geçen yazıların DB-1'e taşınmasını gerektirir; bu DNS geri alma kadar basit değildir.
- **Seçenekler:**
  - **(a) Yalnız DNS geri al (RUNBOOK §7 "DNS geri dönüşü"):** Yalnız DB-2'de yazım yoksa uygulanabilir. Sonra DB-2'deki veri kaybolmuş sayılır. Eski barındırmanın hangi DB'yi kullandığı **belgede yazmıyor** (K13). Bu yol bugün doğrulanamaz.
  - **(b) DB-2 → DB-1 veri taşıma:** `pg_dump` (DB-2) + Supabase'e `pg_restore` veya seçici taşıma. Şema farkı ve K13 teyidi gerekir. Ayrı kart.
  - **(c) Yazımı durdur, sonra karar:** Geri dönüş sırasında uygulama bakımda tutulur (yazım yok), veri taşıma kararı verilene kadar DB-2 korunur.
- **Öneri:** (c) ile başla (kayıp sıfır), sonra (a) veya (b) seç. DB-1'in erişilebilirliği (K13) teyit edilmeden bu senaryo "uygulanabilir" sayılmaz.
- **RPO:** (a) için DB-2'de geçen süre boyunca yazılan her şey; (b) için son taşıma anı ile geri dönüş anı arası.
- **RTO:** (a) DNS TTL 300 sn + uygulama kapatma; (b) veri hacmi ve şema farkına bağlı, ölçülmedi.
- **Sorumlu:** Patron (karar; (a)/(b)/(c) seçimi) — geri alınamaz, para ve ürün yönü olduğu için **yalnız patron onayıyla**.

## 3. Yedek sıklığı ve saklama (seçenekler)

| Seçenek | RPO (tahmini) | Kurulum | Maliyet/risk | Öneri |
|---|---|---|---|---|
| A. Günlük döküm (RUNBOOK §8.1 / `backup-to-r2.sh`) | en fazla ~24 sa | **Canlıda çalışıyor** (17.12 ölçümü; kova `fonbridge-backups`). AB kovasına (`fonbridge-db-yedek`) geçiş ayrı ve sonradan onaylanacak (BACKUP-R2-KURULUM.md) | Düşük | **Başlangıç önerisi** (uygulanmakta) |
| B. Günde 4 döküm (6 saatte bir) | ~6 sa | A ile aynı; cron ve saklama artar | Orta: R2 yazma sayısı ve yerel disk | Pilot yoğunlaşınca |
| C. Sürekli arşivleme (WAL/PITR: pgBackRest ya da WAL-G) | dakikalar | Yeni araç, ayrı kart; repoda yok | Yüksek: kurulum ve işletim | Canlı yük ve kayıp toleransı netleşince |

Ek (her seçenekte): **her güncelleme ve her migrasyon öncesi elle döküm** (RUNBOOK §4-D, §6 adım 0). Bu, sıklıktan bağımsız zorunludur.

Saklama (karar 2026-12-16, patron): yerelde 7 gün (betik; AB geçişi boyunca yerel temizlik kapalıdır, yerel süre 7 günü aşar: `deploy/vps/BACKUP-R2-KURULUM.md` §2.5), R2'de **30 gün** (yaşam döngüsü kuralı + Bucket Lock 30 gün; bkz. `deploy/vps/BACKUP-R2-KURULUM.md` §4). **Bu katmanlar betikte yok**, kova panelinde tanımlanır. Saklama süresi KVKK imha takvimini etkiler (`docs/legal/processing-register.md` §15, hukuk onayı bekliyor).

## 4. Patron kararı gereken maddeler

| # | Karar | Seçenekler | Öneri | Neden |
|---|---|---|---|---|
| D1 | RPO hedefi | ≤24 sa (A) / ≤6 sa (B) / dakikalar (C) | ≤24 sa (A) | Pilot ölçeği; C'nin işletim yükü yüksek. **Karar: A (≤ 24 sa, günlük yedek), kullanıcı, 2026-12-15 23:08.** |
| D2 | Dış yedek (S3 için) | Kurulsun (A + R2) / kurulmasın | **Kurulsun.** **Karar: A (R2'ye günlük şifreli kopya), kullanıcı, 2026-12-16.** Durum (17.12): canlıda çalışıyor; AB kovası geçişi ayrı onay bekliyor (**patron kararı:** mevcut yedek sürer). | Yerel yedek aynı diskte |
| D3 | RTO hedefi | ≤4 sa / ≤1 sa (sıcak yedek VM, ek maliyet) | ≤4 sa | RELEASE_CHECKLIST §4.2 önerisi. **Karar: A (≤ 4 sa), kullanıcı, 2026-12-15 23:09.** |
| D4 | S4 geri dönüş yolu | (a) DNS / (b) veri taşıma / (c) bakım + karar | (c) ile başla | DB-1 teyidi (K13) yok. **Karar: C (bakım modu, sonra karar), kullanıcı, 2026-12-16.** |
| D5 | DB-1 (Supabase) teyidi | Proje, bölge, host, erişilebilirlik | Teyit edilsin | S4 için şart. **Karar: A (canlı erişim ve son veri durumu kontrol edilsin; her okuma için ayrı onay), kullanıcı, 2026-12-16. Henüz koşulmadı.** |
| D6 | `age` özel anahtarı ve R2 token'ı (K8) | Patron kasası / başka | Patron kasası; token `Object Read & Write`, yalnız yedek kovasına sınırlı (Cloudflare'de "yalnız yazma" izni yok; `head-object` okuma ister) | RUNBOOK §8.1, `deploy/vps/BACKUP-R2-KURULUM.md` §1. **Karar: A (patron yönetir; anahtar yalnız parola yöneticisinde, ikinci kopya ayrı yerde), kullanıcı, 2026-12-16.** |
| D7 | Dış kalp atışı (K9) | Var / yok | Var | Yedek sessiz başarısızlığı için. **Karar: ERTELENDİ (patron ek kararı, 2026-12-16): dış servis şimdilik kurulmaz; `BACKUP_HEARTBEAT_URL` boş kalır, kod ve test yerinde durur.** **Açık risk:** yedek durursa dışarıya haber gitmez; yalnız sunucu logunda (`FAIL:` veya eksik `ok:` satırı) görünür. Seçenekler ve öneri: `deploy/vps/BACKUP-R2-KURULUM.md` §3. |
| D8 | Yedekten geri yükleme provası sıklığı | Ayda bir / üç ayda bir | Ayda bir | RELEASE_CHECKLIST §4.2 önerisi. **Karar: A (ayda bir), kullanıcı, 2026-12-16.** |
| D9 | Cron yeri ve zamanı (17.12.2026) | Ayrı kopya ya da canlı checkout; sunucu saati ya da UTC | Ayrı kopya; sunucu saati | **Karar: A (patron, 2026-12-17).** Cron `/opt/fonbridge-backup` kopyasından koşar; önce mevcut ayarlar yedeklenir (G0). Cron sunucu saatinde kalır: 01:30 İstanbul = 22:30 UTC; sunucu saat dilimi değişmez. Cron satırı değişmez; yalnız yorumlar düzeltildi. Ayrıntı: `deploy/vps/BACKUP-R2-KURULUM.md` §0, §2. |
| D10 | Mevcut kova (`fonbridge-backups`) bölgesi ve saklama kuralı | Panelden oku / tahmin et | Panelden yalnız okuma ile oku | **Karar: A (patron, 2026-12-17).** Henüz okunmadı; hiçbir değer yazılmadı. Bölge okunmadan mevcut kovada geri yükleme provası koşulmaz. |
| D11 | Mevcut hat ve AB geçişi | Hemen AB'ye geç / mevcut hat sürsün, sonra geç | Mevcut hat sürsün | **Karar: A (patron, 2026-12-17).** Mevcut hat sürer. AB kovasına (`fonbridge-db-yedek`) ancak oradaki ilk yedek doğrulanınca geçilir (G5 → G6). |
| D12 | Canlı kovadan geri yükleme provası (RPO kanıtı) | Sonra / ayrı ve önce | Ayrı ve önce | **Karar: A (patron, 2026-12-17).** İndirme ve izole geri yükleme, canlı veritabanına dokunmadan. G0–G7'yi beklemez (G8). |
| D13 | Eski kovanın ve eski token'ın silinmesi | Yeni kova doğrulanmadan / doğrulanınca | Yeni kova doğrulanana kadar silme yok | **Karar: A (patron, 2026-12-17).** Yeni kova doğrulanana kadar eski yedekler ve eski token dahil hiçbir şey silinmez. Eski kovanın silinmesi ayrı patron kararıdır (G9). |

## 5. Geri yükleme provası (izole DB)

> Sonuçlar bu bölüme, PR ve rapordaki ham çıktıdan sonra eklenir. Burada yazılan hiçbir sayı kanıtsız değildir.

Prova ortamı: izole `pgvector/pgvector:pg16` konteyneri (`ng576-pg`, `127.0.0.1:5576`, DB `fabrika_test_ng576`), `pnpm db:setup` ile tohumlanmış. Canlı DB'ye dokunulmadı; canlı büyüklük bilinmiyor, bu yüzden süreler **küçük veri üzerinde** ölçülmüştür ve canlıya doğrusal ekstrapolasyon yapılmamalıdır.

Ölçüm sonuçları: §6.

## 6. Ölçüm sonuçları

Koşu: 2026-12-15T22:01 UTC (WSL Ubuntu 24.04, PostgreSQL 16.16 client, izole `pgvector/pgvector:pg16` konteyneri, `pnpm db:setup` tohumlu). Ham çıktı: `docs/agent-results/NG-576-de-gnd.md`.

| Adım | Komut | Sonuç | Süre |
|---|---|---|---|
| Yedek | `scripts/backup/pg-backup.sh` | exit 0; `fonbridge-20261215T220102Z.dump` 576 KiB (588 792 bayt), TOC 1370 girdi, `.sha256` yazıldı | 191 ms |
| Prova | `scripts/backup/pg-restore-drill.sh` | exit 0; checksum ok; **127 tablo**, satır sayıları ve örnek md5'ler iki tarafta birebir eşit | 6,6 s |
| Gerçek geri yükleme | `scripts/backup/pg-restore.sh` → boş `fabrika_restored_ng576` | exit 0; 127 tablo | 6,3 s |
| Dolu hedef reddi | aynı betik, dolu hedefe ikinci kez | **exit 1** ("not empty … refusing"); beklenen davranış | — |
| `db:rls` | `pnpm db:rls` (geri yüklenen DB) | exit 0; 220 politika | 0,4 s |
| `rls:verify --require-db` | `pnpm rls:verify --require-db` (uygulama + sistem rolü hedefe yönlendirildi) | exit 0; 77 kiracılı tablo, deny-all 0, PUBLIC EXECUTE 0 | 1,2 s |
| **Toplam kurtarma (geri yükleme + rls + verify)** | | | **≈ 8 s** (küçük veri, 576 KiB) |

Bulgu (kanıtlı): `rls:verify` sistem kapsamı bağlantısını `DATABASE_URL_SYSTEM` ortam değişkeninden, yoksa `.env` dosyasından okur (`scripts/check-rls-live.ts:270`). İlk koşuda yalnız `DATABASE_URL` ve `DATABASE_URL_RLS_TEST` hedefe yönlendirildiğinde `cannot import a snapshot from a different database` ile exit 1 verdi; `DATABASE_URL_SYSTEM` de hedefe yönlendirilince exit 0. Yani geri yükleme hedefi `.env`'den farklı bir DB ise §4.4 adım 3'teki komut tek başına yetmez. Düzeltme: `docs/RELEASE_CHECKLIST.md` §4.4 ve `deploy/vps/RUNBOOK.md` §8.2 adım 3'e, geri yüklenen DB'ye karşı `DATABASE_URL`, `DATABASE_URL_RLS_TEST` **ve** `DATABASE_URL_SYSTEM` birlikte yönlendirilmesi eklendi. Betiğin kendisi değiştirilmedi (ayrı kart önerilir).

Sınırlar (açıkça):
- Veri küçük (576 KiB, 127 tablo; en büyük tablo 26 satır, `InterregRubricCriterion`; tohum verisi). **Canlı DB boyutu bilinmiyor**; süreler canlıya doğrusal ekstrapole edilmez.
- Yedek şifreleme (`age`) ve R2 yükleme bu koşuda **denenmedi**: `age` kurulu değil, R2 kimlik bilgisi yok. `backup-to-r2.sh` yalnız belgede ve repoda; çalıştırılmadı.
- Canlı DB'ye hiçbir okuma/yazma yapılmadı; canlı yedek alınmadı.

## 6a. Açık kalan doğrulamalar

- Canlıda `pg_dump` süresi ve boyutu (ölçüm için ayrı patron onayı).
- Dış yedek (R2) uçtan uca, CANLI kovadan (karar D12: patron ayrı ve önce koşar; mevcut kovanın bölgesi D10 ile okunmadan
  koşulmaz): geri indirme, sha256 kontrolü, `age -d` ve geri yükleme. (Yükleme ve boyut eşleşmesi lider tarafından log satırıyla görüldü; geri indirme/çözme/geri yükleme görülmedi.) İzole provada (NG-579, BACKUP-R2-KURULUM.md §7) yerel S3 uyumlu depoyla denendi; gerçek R2 ile denenmedi.
- Hostinger/DNS tarafı S4 için: DB-1 erişilebilirliği (K13).

## 7. Değişiklik notları

- 2026-12-16 (NG-576): Plan eklendi. RUNBOOK §7 ve §8'e bağlantılar ve durum notları eklendi. ADR-0012 ve RELEASE_CHECKLIST §4 güncellendi.
- 2026-12-17 (NG-579 belge turu): Lider salt-okur ölçümüne göre günlük R2 yedeği canlıda çalışıyor. §1 (günlük R2 satırı, sonuç), §2 S3 (mevcut durum, RPO ~24 sa, doğrulanmamış geri yükleme), §3 A seçeneği, §4 D2 ve §6a güncellendi. "Otomatik yedek yoktur" ifadesi düzeltildi.
- 2026-12-17 (NG-579 7. tur, patron kararları): §4'e D9–D13 eklendi (cron yeri/saat, mevcut kova bölgesi, AB geçiş sırası,
  canlı kova provası, silme yasağı). §6a'da D12 notu eklendi. Canlı kova provası ve Cloudflare okuması bu turda yapılmadı.
