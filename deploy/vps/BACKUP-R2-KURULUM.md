# DB-2 günlük yedek → R2 — patron adımları ve canlı kurulum planı (NG-579)

**Durum (2026-12-16):** Bu belge karar değil, plandır. Canlıda hiçbir adım koşulmadı; R2 hesabında işlem
yapılmadı; sır üretilmedi. Her ✋ adım patron onayı ister. Dayanak: `deploy/vps/RUNBOOK.md` §8,
`docs/RELEASE_CHECKLIST.md` §4, `docs/DR-DB2-ROLLBACK-PLAN.md` §3–4 (D2, D6, D7).

**Kural:** Sır değeri (anahtar, token, bağlantı dizesi, özel anahtar) sohbete, rapora, ekran görüntüsüne
ya da bu belgeye yazılmaz. Değerleri yalnız patron, kendi SSH oturumunda sunucuya girer (bkz. Adım 6).

---

## 1. Patron adım listesi

Cloudflare menü adları zamanla değişebilir; bulamazsanız Cloudflare R2 belgesinde aynı konuyu arayın.

**Adım 1 — Yedek kovasını aç.** Cloudflare panelinde R2 → *Create bucket*. Ad: küçük harf ve tire,
örnek `fonbridge-db-yedek`. Bölge (konum) seçimi hukuki bir konudur: bu seçimi yapmadan önce hukuk
onayı gerekir (bkz. `docs/legal/processing-register.md` §15).

**Adım 2 — Silme kilidi (30 gün).** Kovaya gir → *Settings* → *Bucket Lock* → kural ekle: süre **30 gün**,
önek **boş** (kovanın tamamı). Bu kural, yedekleri 30 gün boyunca silinmekten ve üzerine yazılmaktan korur.
Uyarı: kural varken kova boşaltılamaz; yanlış bir şey yüklendiyse bile 30 gün silinemez. Kural
**"sonsuza kadar" yapılmaz.**

**Adım 3 — 30 gün sonra sil.** Kovada *Settings* → *Object lifecycle rules* → kural: önek **`db/`**,
**30 gün** sonra sil. (Kilit de 30 gün; bkz. §4, çakışma yok.)

**Adım 4 — Yazma anahtarı (token).** R2 → *Manage API tokens* → *Create API token*.
- İzin: **Object Read & Write** (Admin değil).
- Kapsam: **yalnız** Adım 1'deki kova (arayüzde "belirli kovalar" / "apply to specific buckets" seçeneği).
- Açılan ekranda iki değer çıkar: *Access Key ID* ve *Secret Access Key*. Hesap kimliği (*Account ID*) de
  gerekir. Üç değeri **yalnız parola yöneticisine** kaydedin. Sohbete yazmayın, ekran görüntüsü almayın.
- Token'ın süresini takvime yazın (süre koyduysanız).

**Adım 5 — age anahtar çifti (sizin bilgisayarınızda, sunucuda DEĞİL).**
1. `age` aracını resmî kaynaktan kurun (Windows için age sürümü; kurulumu sizin makinenizde yapın).
2. Terminalde: `age-keygen -o fonbridge-yedek-ozel.txt`
3. Ekrana bir satır çıkar: `Public key: age1...` — bu **açık anahtar**; sunucuya girilecek olan budur.
4. Dosyanın içinde `AGE-SECRET-KEY-` ile başlayan satır **özel anahtar**tır. Bu dosyayı parola
   yöneticisine (güvenli not) koyun. **İkinci kopya:** ayrı bir yerde tutun (ör. şifreli bir USB, kasa).
   İki kopya aynı bilgisayarda olmasın.
5. Dosyayı masaüstünden silin (`fonbridge-yedek-ozel.txt`).
Özel anahtar sunucuya **hiç konmaz**. Geri yükleme provasında da yalnız geçici olarak, sizin kontrolünüzde
kullanılır.

**Adım 6 — Değerleri sunucuya girmek (sizin SSH oturumunuzda; ajan görmez).**
1. Sunucuya kendi terminalinizden bağlanın.
2. `sudo nano /etc/fonbridge/backup.env` — her satırı `AD=değer` biçiminde kendiniz yazın:
   - `BACKUP_DATABASE_URL` — yedek rolünün bağlantı dizesi (bkz. §2, P3)
   - `BACKUP_AGE_RECIPIENT` — Adım 5'teki `age1...` açık anahtarı
   - `R2_ACCOUNT_ID`, `R2_BACKUP_BUCKET` — Adım 1 ve 4
   - `AWS_ACCESS_KEY_ID`, `AWS_SECRET_ACCESS_KEY` — Adım 4
   - `FONBRIDGE_REPO=/opt/fonbridge-backup`, `BACKUP_DIR=/var/backups/fonbridge`
3. Kontrol — yalnız *dolu / BOŞ* yazar, değer göstermez:
   ```bash
   sudo bash -c 'set -a; . /etc/fonbridge/backup.env; set +a
   for v in BACKUP_DATABASE_URL BACKUP_AGE_RECIPIENT R2_ACCOUNT_ID R2_BACKUP_BUCKET AWS_ACCESS_KEY_ID AWS_SECRET_ACCESS_KEY; do
     eval "x=\${$v:-}"; [ -n "$x" ] && echo "$v: dolu" || echo "$v: BOS"; done'
   ```
   Beklenen: altı satırın hepsi `dolu`. Herhangi biri `BOS` ise Adım 6'ya dönün.
4. Sonra sadece "değerler girildi" yazın. Ajan bu adımı kontrol eder; değerleri istemez.

**Adım 7 — Başarısızlıkta haber (karar, §3).** Hangi dış izleme servisini kullanacağınızı seçin (§3).
Seçtiğiniz servisin verdiği adresi yine yalnız `backup.env`'e girin.

**Adım 8 — Canlı kuruluma onay.** §2'deki P1–P9 adımlarının her biri ✋ onayınızı bekler. İlk elle yedek
(P6) ve geri yükleme provası (P8) ayrı onaylar.

---

## 2. Canlı kurulum planı (ops)

**Ön koşullar:** canlı uygulama checkout'u `/opt/fonbridge` **370afb8a** ile kalır ve bu plan ona dokunmaz.
Yedek betikleri ayrı bir dizinde çalışır (P1). Canlıda `fabrika_system` rolü yok (ADR-0013 henüz
uygulanmadı); bu yedek için gerekli değildir, geri yükleme tarafında gerekir (bkz. §5).

| # | Adım | Komut (özet) | Beklenen çıktı / kanıt | Durma koşulu | Geri alma |
|---|---|---|---|---|---|
| P0 | Araçlar | `pg_dump --version` (≥16), `age --version`, `aws --version` (v2), `shasum -v` | Her biri sürüm satırı | Biri yoksa dur | — (kurulum yalnız eklenir) |
| P1 | Betik kopyası (canlı checkout'a dokunmadan) | `git archive <sha> deploy/vps scripts/backup \| ssh … 'sudo tar -x -C /opt/fonbridge-backup'`; `<sha>` = NG-579 düzeltmesini içeren commit (≥ `c8a0f74f`); tarball'ın `sha256sum`'ı kayda geçer | `sha256sum` değeri; `/opt/fonbridge-backup/scripts/backup/pg-backup.sh` var | Commit `c8a0f74f` öncesiyse dur (eski betik) | `sudo rm -rf /opt/fonbridge-backup` |
| P2 | Dizin ve izinler | `sudo install -d -m 700 /etc/fonbridge /var/backups/fonbridge`; `sudo touch /var/log/fonbridge-backup.log && sudo chmod 640 /var/log/fonbridge-backup.log`; `sudo chown -R root:root /opt/fonbridge-backup` | `ls -ld` çıktısı: 700 root | İzin farklıysa dur | `sudo rm` ile geri alınır |
| P3 | Yapılandırma | §1 Adım 6 (patron girer) → kontrol komutu | 6 satır `dolu` | Herhangi `BOS` | `sudo shred -u /etc/fonbridge/backup.env` |
| P4 | Cron | `sudo install -m 644 /opt/fonbridge-backup/deploy/vps/fonbridge-backup.cron /etc/cron.d/fonbridge-backup`; kurulan kopyada betik yolu `/opt/fonbridge/…` → `/opt/fonbridge-backup/…` (`sudo sed -i` ile; **repo dosyası şimdilik değişmez**, bkz. §4) | `cat /etc/cron.d/fonbridge-backup` (yol kontrolü, değer yok) | Yol `/opt/fonbridge/` içermeye devam ederse dur | `sudo rm /etc/cron.d/fonbridge-backup` |
| P5 | Disk payı | `df -h /var/backups`; canlı DB boyutu salt-okur: `select pg_size_pretty(pg_database_size(current_database()))` | Boş alan ≥ 3 × DB boyutu | Yetersizse dur | — |
| P6 | İlk elle yedek ✋ | `sudo /opt/fonbridge-backup/deploy/vps/backup-to-r2.sh` | `ok: fonbridge-<damga>.dump.age <n> bayt R2'de doğrulandı` | Herhangi `FAIL:` satırı; `head-object` hatası (token'da okuma izni yok); boyut uyuşmazlığı → **kör yeniden deneme yok**, önce neden | R2'deki nesne silinemez (kilit 30 gün); token'ı Cloudflare'de iptal edin, cron'u kaldırın |
| P7 | Zamanlı çalışma | Cron 01:30 UTC. Ertesi gün: `sudo tail -n 20 /var/log/fonbridge-backup.log` | Gün içinde yeni `ok:` satırı | Satır yok ya da `FAIL` | P4 geri alma |
| P8 | Geri yükleme provası ✋ (canlı DEĞİL) | §5 | §5'teki sıra ve sonuçlar | Herhangi adım başarısız | — (izole ortam) |
| P9 | Ayda bir prova | RUNBOOK §8.2 (ayda bir, elle, D8) | `restore-drill.log` satırı | `fail` | — |

**Not (P6):** P6 canlı veritabanını okur ve R2'ye yazar; her ikisi de patron onayıyla. Yedek rolü süper
kullanıcı (`fabrika`) olarak tanımlı; ayrı salt-okur yedek rolü önerilir ama **ölçülmedi** (§4).

---

## 3. Başarısızlıkta haber verme (D7, patron "harici izleme" dedi)

Betik başarısızlığı çıkış koduyla ve `FAIL:` satırıyla yazılır; ama sunucu tamamen çökerse yerel log da
yok olur. Bu yüzden dış bir kalp atışı gerekir.

| Seçenek | Ne yapar | Artısı | Eksisi | Öneri |
|---|---|---|---|---|
| A. Dış "ölü adam anahtarı" (heartbeat) | Yedek başarılı olursa servise bir HTTP isteği; istek gelmezse servis uyarır | Sunucu çökse de çalışır; dışarı yalnız "geldi" sinyali gider | Yeni betik satırı gerekir (ayrı kart) | **Öneri** |
| B. E-posta (cron `MAILTO`) | Hata çıktısını posta ile gönderir | Ek araç gerektirmez | SMTP'ye bağlı; sunucu çökerse yok | Yedek olarak |
| C. `SystemAlert` | Uygulama tablosuna yazar | — | **Kodda bağlantı yok** (`source='db-backup'` hiçbir yerde yazılmıyor); DB çökerse yazılamaz | Kullanma |
| D. Sadece log | `/var/log/fonbridge-backup.log` | Sıfır maliyet | Sessiz başarısızlık; kimse bakmaz | Tek başına yetmez |

**Dışarı veri sızmaması için (A):** istek yalnız bir adres ve başarı/başarısızlık durumu taşır. Dosya adı,
boyut, veritabanı bilgisi, hata metni dışarı gönderilmez. Adres bir sırdır: `backup.env`'de tutulur, repoya
girmez. Kalp atışı betiğe eklenene kadar bu koruma yoktur; eklenmeden canlıya çıkılmaz (ayrı kart).

---

## 4. Silme kilidi ile 30 gün silme kuralı çakışıyor mu?

Cloudflare belgesi (Bucket Lock, 2026-12-16 kontrol): kilit kuralları yaşam döngüsü kurallarına **öncelikli**;
kilitli nesne yaşam döngüsü kuralıyla da silinmez. Kilidin süresi yaşam döngüsünden uzunsa, nesne yaşam
döngüsü süresi dolsa bile kilit dolana kadar kalır.

- Kilit = 30 gün, yaşam döngüsü = 30 gün: nesne yüklendiği andan 30 gün sonra iki koşul da dolar; silme
  bu andan sonra (Cloudflare genelde 24 saat içinde) yapılır. **Çakışma yok.**
- Kilit > yaşam döngüsü (ör. kilit 60): silme 60 güne kadar gecikir; depolama maliyeti artar, kural ihlali
  değildir ama 30 gün hedefi tutmaz.
- Kilit < yaşam döngüsü: yaşam döngüsü belirleyicidir; kilit yalnız ilk 30 gün korur. Bu da çakışma değildir.
- Kilit "sonsuza kadar" olursa 30 gün hiç uygulanmaz. **Yasak.**

**Sonuç:** Kilit 30, yaşam döngüsü 30 gün ve önek `db/`. Kilit kovanın tamamını kapsar (önek boş).

**Token ile ilişki:** Cloudflare'e göre kilit kurallarını değiştirmek "bucket configuration" düzenleme izni
ister; "Object Read & Write" bunu yapamaz. Yani yazma/okuma anahtarı çalınsa bile kilitli yedekler 30 gün
silinemez ve üzerine yazılamaz. Anahtar yeni nesne yazabilir (kilit bunu engellemez); bu kabul edilmiş
risktir ve belgelenmelidir.

**Token izni ve "yalnız yazma":** Cloudflare R2 token izinleri yalnız dört adla tanımlı: *Admin Read & Write*,
*Admin Read only*, *Object Read & Write*, *Object Read only*. "Yalnız yazma" izni **yok**. En dar seçenek
*Object Read & Write* + kovaya sınırlama. Nedeni: betik `head-object` ile boyutu doğrular; AWS belgesine göre
`HeadObject` için `s3:GetObject` gerekir (betikteki yorum da bunu söyler). R2'nin S3 uyumluluğunun bu konuda
aynı olduğu R2 belgesinde ayrıca doğrulanmadı; P6'da ölçülecek.

---

## 5. Geri yükleme provası (izole ortam; canlı DEĞİL) — P8

Yer: sizin makineniz ya da yalnız bu iş için açılmış izole bir VM; **canlı sunucuda değil** (özel anahtar
canlıda bulunmaz).

1. R2'den indir (aynı token, yalnız okuma gerekir): `aws s3 cp s3://<kova>/db/<ad>.dump.age .` ve
   `aws s3 cp s3://<kova>/db/<ad>.dump.age.sha256 .`
2. Şifreli dosyayı doğrula: `shasum -a 256 -c <ad>.dump.age.sha256` → `OK`.
   **Önemli:** `pg-restore.sh` ve drill, `.sha256` dosyasını yalnız döküm dosyasının yanında arar; `age -d`
   sonrası bu kontrol **atlanır** (ölçüldü, bkz. rapor). Bu yüzden 2. adım `age -d`'den önce yapılır.
3. Çöz: `age -d -i fonbridge-yedek-ozel.txt -o <ad>.dump <ad>.dump.age` (özel anahtar patronda; geçici).
4. Sürücü kümesi: hedef kümede `fabrika_app` **ve** `fabrika_system` rolleri olmalı (`pg-app-role.sh`).
   Provada `CREATE ROLE fabrika_app NOLOGIN NOBYPASSRLS; CREATE ROLE fabrika_system NOLOGIN NOBYPASSRLS;`.
5. Drill: `RESTORE_ADMIN_URL=… BACKUP_DATABASE_URL=… bash scripts/backup/pg-restore-drill.sh <ad>.dump` → `ok`.
6. Gerçek geri yükleme provası: boş DB'ye `pg-restore.sh`; ardından `db:rls` ve `rls:verify --require-db`
   üç URL birlikte hedefe çevrilerek (RUNBOOK §8.2 adım 3).
7. Süre ölç (RTO; D3 ≤4 sa).

---

## 6. Ön koşul ve geri alma özeti

- `fabrika_system` (ve `DATABASE_URL_SYSTEM`) yedek kurulumu için **gerekmez**. Geri yükleme ve drill için
  **gerekir**: hedef kümede yoksa betik başlamadan reddeder (ölçüldü, bkz. rapor). Canlıda bu rolü oluşturmak
  ADR-0013 uygulamasıdır; ayrı patron onayı gerekir.
- Geri alma: P4 cron dosyasını kaldır → yeni yedek üretilmez. R2'deki nesneler kilit süresince silinemez;
  bu beklenen davranıştır. Token'ı Cloudflare'de iptal et → yazma biter. Canlı uygulama etkilenmez.
- Açık kalanlar: heartbeat betiği (ayrı kart), cron dosyası yolunun repo'da düzeltilmesi (ayrı kart),
  ayrı yedek rolü (ölçülmedi).
