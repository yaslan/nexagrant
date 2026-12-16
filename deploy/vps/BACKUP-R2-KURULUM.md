# DB-2 günlük yedek → R2 (AB kovası) — patron adımları ve canlı kurulum planı (NG-579)

**Durum (2026-12-16, 2. tur düzeltmesinden sonra):** Bu belge plandır. Canlıda hiçbir adım koşulmadı; R2'de işlem
yapılmadı; sır üretilmedi. İzole provada (§7) yalnız P8 gerçek şemayla koştu (yedek → age → yerel S3 → geri yükleme →
döküm envanteriyle karşılaştırma). P3, P3c ve P6 izole ortamda koşulmadı. Sonuçlar NG-579 raporunda.
Adım 1–5 (kova, kilit, yaşam döngüsü, token, age anahtar çifti) için tamamlandığı **henüz bildirilmedi**; bunları
patron yapacak ve sonucu beyan edecek. Beyan edilen her değer **ölçülmemiş** sayılır; ilk kurulumda §1.1 ile doğrulanır.
Her ✋ adım patron onayı ister.
Dayanak: `deploy/vps/RUNBOOK.md` §8, `docs/RELEASE_CHECKLIST.md` §4, `docs/DR-DB2-ROLLBACK-PLAN.md` §3–4 (D2, D6, D7).

**Karar (patron, 16.12.2026):** Yedek kovası Cloudflare **AB yargı bölgesinde**. Avukatın KVKK m.9 sorusu açık
(`docs/legal/processing-register.md` §15); bu soru kurulumu **bekletmez**, ama hukuki görüş gelene kadar
yedek verisi için bu açık risk olarak kayıtlıdır.

**Kural:** Sır değeri (anahtar, token, bağlantı dizesi, özel anahtar, dış kalp atışı adresi) sohbete, rapora,
ekran görüntüsüne ya da bu belgeye yazılmaz. Değerleri yalnız patron, kendi SSH oturumunda
`deploy/vps/backup-env-setup.sh` ile sunucuya girer.

---

## 1. Patron adım listesi (yalnız patronun yapacakları)

Cloudflare menü adları değişebilir; bulamazsanız Cloudflare R2 belgesinde aynı konuyu arayın.

**Adım 1 — Yedek kovası.** R2 → *Create bucket*, ad `fonbridge-db-yedek`, **bölge: AB yargı bölgesi
(European Union)**. Bu kovaya yalnız `https://<hesap>.eu.r2.cloudflarestorage.com` adresiyle ulaşılır
(Cloudflare: https://developers.cloudflare.com/r2/reference/data-location/).

**Adım 2 — Silme kilidi, 30 gün.** Kova → *Settings* → *Bucket Lock* → süre **30 gün**, önek **boş**
(kovanın tamamı). Kural "sonsuza kadar" yapılmaz.

**Adım 3 — 30 gün sonra sil.** Kova → *Settings* → *Object lifecycle rules* → önek **`db/`**, **30 gün**
sonra sil. Kilit ve yaşam döngüsü ikisi de 30 gün: çakışma yok (§4).

**Adım 4 — Yazma anahtarı.** R2 → *Manage API tokens* → *Create API token*. İzin: **Object Read & Write**
(Admin değil). Kapsam: yalnız `fonbridge-db-yedek`. Üç değer: *Account ID*, *Access Key ID*, *Secret Access Key*.
Parola yöneticisinde tutulur; sohbete ve ekran görüntüsüne girmez.

**Adım 5 — age anahtar çifti (sizin makinenizde).** `age-keygen -o fonbridge-yedek-ozel.txt`.
Açık anahtar (`age1...`) sunucuya girilecek olandır. Özel anahtar (`AGE-SECRET-KEY-...`) sunucuya **hiç konmaz**; iki
ayrı yerde (parola yöneticisi + şifreli USB) tutulur; masaüstündeki dosya silinir.

**Adım 6 — Kalp atışı servisi: ertelendi** (patron ek kararı, 16.12.2026). Bir şey yapmayın; P3'te kalp atışı adresini
boş bırakın. Ayrıntı ve risk: §3.

**Adım 7 — Değerleri sunucuya girmek (P3, §2.1).** Sunucuya kendi SSH oturumunuzla bağlanın ve
`sudo bash /opt/fonbridge-backup/deploy/vps/backup-env-setup.sh` çalıştırın. Sonra yalnız "değerler girildi" yazın.

**Adım 8 — Geri yükleme provası (P8, §5).** P6'dan sonra (R2'de en az bir yedek olmalı), WSL Ubuntu ve Docker olan makinenizde tek komut:
`bash <depo>/deploy/vps/restore-drill-local.sh` — betik sırları sorar, yedeği indirir, doğrular, izole konteynere
geri yükler, sayıları basar ve her çıkışta geçici her şeyi siler.

**Onaylar:** Ajan, canlı sunucuda her ✋ adımı yalnız sizin onayınızla koşar (§2 tablosundaki "kim koşar" sütunu).

---

### 1.1 Beyan edilen ama henüz ölçülmeyen değerler — ilk canlı adımda nasıl doğrulanır

Silme kilidi 30 gün olduğu için **test nesnesi yüklenmez**: yüklenen her nesne 30 gün silinemez. Doğrulama bu yüzden
yalnız salt-okur kontrollerle ve gerçek ilk yedekle (P6) yapılır:

| Beyan | Nasıl doğrulanır | Yanlışsa |
|---|---|---|
| Kova AB'de | P3c (`backup-to-r2.sh --check`): `head-bucket` AB uç noktasına (`eu.r2`) yapılır; yalnız okuma, hiçbir şey yüklenmez | Dur; kova yanlış bölgede |
| Kilit 30 gün, önek boş | Cloudflare paneli: patron okur, değeri yazar. API ile okuma token yetkisine bağlı ve bu yüzden **ölçülmedi** | Dur; kilit düzeltilmeden P6 yok |
| Yaşam döngüsü `db/` 30 gün | Cloudflare paneli: patron okur | Dur |
| Token yalnız bu kovaya, okuma+yazma | P3c'de `head-bucket`; P6'da `head-object` (betik içinde) okuma iznini ölçer | Token'ı yeniden oluştur |
| age açık anahtarı geçerli | P3c: `age -r` ile yalnız şifreleme denemesi; özel anahtar gerekmez | Dur |

Bu doğrulamalar dolmadan P6'ya geçilmez.

---

## 2. Tek sıralı kurulum planı

Sıra: **hazırlık → sunucu dizinleri → değerler → kuru kontrol → ilk yedek → cron → geri yükleme provası**.
**Cron (P4) ilk elle yedekten (P6) SONRA kurulur:** cron önce kurulursa 01:30 UTC'de onaysız, denetimsiz bir ilk
yedek gider ve 30 gün silinemez. Canlı checkout `/opt/fonbridge` ile kalır; plan ona dokunmaz.

"Kim koşar": **ajan** = bu depoyu yürüten ajan, yalnız patron onayından sonra; **patron** = sizin kendi oturumunuz.

| # | Adım | Komut (özet) | Beklenen çıktı / kanıt | Durma koşulu | Geri alma | Kim koşar |
|---|---|---|---|---|---|---|
| P0 | Araçlar ✋ | §2.2 (age, AWS CLI v2; pg_dump ≥16 zaten var) | `pg_dump --version` ≥16; `age --version`; `aws --version` (v2) | Biri yok ya da imza doğrulanamadı | §2.2 | ajan (onayla) |
| P1 | Betik kopyası ✋ | `git archive <sha> deploy/vps scripts/backup \| ssh … 'sudo tar -x -C /opt/fonbridge-backup'`; `<sha>` = NG-579'un birleşik `dev` commit'i | `sha256sum` değeri kayda geçer; `/opt/fonbridge-backup/deploy/vps/backup-env-setup.sh` var | Commit NG-579 öncesiyse dur | `sudo rm -rf /opt/fonbridge-backup` | ajan (onayla) |
| P2 | Dizin ve izinler ✋ | `sudo install -d -m 700 /etc/fonbridge /var/backups/fonbridge`; `sudo touch /var/log/fonbridge-backup.log && sudo chmod 640 /var/log/fonbridge-backup.log`; `sudo chown -R root:root /opt/fonbridge-backup` | `ls -ld /etc/fonbridge` → 700 root | İzin farklıysa dur | `sudo rm` ile geri alınır | ajan (onayla) |
| P3 | Değerler ✋ | §2.1: `sudo bash /opt/fonbridge-backup/deploy/vps/backup-env-setup.sh` | Zorunlu 7 satır `dolu`; `BACKUP_HEARTBEAT_URL: boş (dış kalp atışı kapalı ...)` | Herhangi `BOS`, `DUR:` | `sudo shred -u /etc/fonbridge/backup.env` | **patron** |
| P3b | Salt-okur rol kontrolü ✋ | Canlı DB'de: `select rolsuper, rolbypassrls from pg_roles where rolname='fabrika'` (yalnız okuma) | `true` / `true` (yedek rolü RLS'i atlar) | İkisi de `false` → dur; yedek boş çıkar | — | ajan (onayla) |
| P3c | Kuru kontrol ✋ | `sudo /opt/fonbridge-backup/deploy/vps/backup-to-r2.sh --check` | Her satır `KONTROL ok`; son satır `KONTROL sonucu: HAZIR`; çıkış 0. Yükleme, yerel döküm, kalp atışı yok | Herhangi `KONTROL FAIL` → dur, düzelt, yeniden koş | — (yalnız okur) | ajan (onayla) |
| P5 | Disk payı | `df -h /var/backups`; `select pg_size_pretty(pg_database_size(current_database()))` (salt-okur) | Boş alan ≥ 3 × DB boyutu (P3c bunu zaten ölçer) | P3c "boş alan yetersiz" | — | ajan (onayla) |
| P6 | İlk elle yedek ✋ | §1.1 doğrulamaları tamam → `sudo /opt/fonbridge-backup/deploy/vps/backup-to-r2.sh` | `ok: fonbridge-<damga>.dump.age <n> bayt R2'de doğrulandı`; `kalp atışı gönderildi` ya da açık `UYARI` | `FAIL:` satırı; `head-object` hatası; boyut uyuşmazlığı → **kör yeniden deneme yok** | R2 nesnesi silinemez (kilit 30 gün); token'ı iptal et, P4 yok | ajan (onayla) |
| P4 | Cron ✋ | `sudo install -m 644 /opt/fonbridge-backup/deploy/vps/fonbridge-backup.cron /etc/cron.d/fonbridge-backup` (yol `/opt/fonbridge-backup`; sed yok) | `grep -c '/opt/fonbridge-backup/' /etc/cron.d/fonbridge-backup` → 1 | P6 başarılı değilse **kurulmaz**; yol `/opt/fonbridge/` içeriyorsa dur | `sudo rm /etc/cron.d/fonbridge-backup` | ajan (onayla) |
| P7 | Zamanlı çalışma | Cron 01:30 UTC; ertesi gün `sudo tail -n 20 /var/log/fonbridge-backup.log` | Yeni `ok:` satırı | Satır yok ya da `FAIL` | P4 geri alma | ajan (izler) |
| P8 | Geri yükleme provası ✋ (canlı DEĞİL) | §5: `bash <depo>/deploy/vps/restore-drill-local.sh` (patronun WSL makinesi) | `PROVA: ok`; `temizlik: konteyner kalan=0, geçici dizin kalan=no` | Herhangi `FAIL` → dur | — (izole; canlıya dokunmaz) | **patron** |
| P9 | Ayda bir prova | P8 aynı betik, ayda bir; ek olarak RUNBOOK §8.2 | Log satırı | `FAIL` | — | patron |

**Not (P6):** P6 canlı veritabanını okur ve R2'ye yazar. İlk yedek gerçek dökümdür; test nesnesi yüklenmez (kilit).

### 2.1 Adım P3 — değerleri sunucuya girmek (patron, kendi SSH oturumunda; ajan görmez)

1. Sunucuya kendi terminalinizden bağlanın (P2 tamamlanmış olmalı).
2. Çalıştırın: `sudo bash /opt/fonbridge-backup/deploy/vps/backup-env-setup.sh`
3. Betik sırayla sorar: R2 Account ID, kova adı, age açık anahtarı, Access Key ID (gizli), Secret Access Key (gizli),
   kalp atışı adresi (gizli; **ertelendi: boş bırakın**). Gizli değerler ekranda görünmez.
4. Veritabanı bağlantısı, canlı `deploy/vps/.env.db` içindeki `POSTGRES_PASSWORD` değerinden **ekrana basılmadan**
   kurulur: kullanıcı `fabrika` (compose'daki süper kullanıcı), adres `127.0.0.1:<PG_HOST_PORT veya 5432>`.
   Kaynak dosya yoksa betik durur. Parola yüzde-kodlanır.
5. Betik `/etc/fonbridge/backup.env` dosyasını 600 izinle yazar ve yalnız `dolu` / `BOS` satırlarını gösterir.
6. Sonra sadece "değerler girildi" yazın. Ajan P3c ile kontrol eder; değerleri istemez.

### 2.2 Adım P0 — eksik araçlar (ajan, onayla; sürümler ve imza doğrulamalı)

`pg_dump` zaten PGDG 16 ile gelir (P0'da yalnız sürüm). Eksikse:

```bash
# age (Ubuntu 24.04 deposu; değişiklik: /usr/bin/age)
sudo apt-get install -y age
age --version                       # beklenen: 1.x
# AWS CLI v2 (resmî paket; imza doğrulamalı). Anahtar: AWS belgesindeki resmî yayımcı anahtarı; parmak izi belgeden kontrol edilir.
cd "$(mktemp -d)"
curl -fsSLo awscliv2.zip     https://awscli.amazonaws.com/awscli-exe-linux-x86_64.zip
curl -fsSLo awscliv2.zip.sig https://awscli.amazonaws.com/awscli-exe-linux-x86_64.zip.sig
gpg --import aws-cli-publickey        # AWS belgesindeki dosya; parmak izi kontrol edilmeden import edilmez
gpg --verify awscliv2.zip.sig awscliv2.zip   # beklenen: "Good signature"
unzip -q awscliv2.zip && sudo ./aws/install
aws --version                          # beklenen: aws-cli/2.x
```

**Geri alma:** `sudo apt-get remove -y age`; AWS CLI için `sudo rm -rf /usr/local/aws-cli /usr/local/bin/aws /usr/local/bin/aws_completer`.
Bu adımlar yalnız araç ekler; canlı uygulamanın paketlerine dokunmaz.

### 2.3 Sonraki patron adımları (kopyalanabilir)

```text
Adım 1: Cloudflare'de kova, kilit ve yaşam döngüsü, token, age anahtar çifti (§1, Adım 1–5).
Paket A  (ajan, tek onay): P0 + P1 + P2
Adım P3  (patron, kendi SSH oturumu): sudo bash /opt/fonbridge-backup/deploy/vps/backup-env-setup.sh
         kalp atışı adresi BOŞ; "değerler girildi" yazın.
Paket B  (ajan, tek onay): P3b + P3c + P5   (salt-okur kontroller; hiçbir şey yüklenmez)
Paket C  (ajan, tek onay): P6              (ilk gerçek yedek; kilit nedeniyle geri alınamaz)
Paket D  (ajan, tek onay): P4              (yalnız P6 başarılıysa; 01:30 UTC cron)
Adım P8  (patron, kendi WSL makinesi): bash <depo>/deploy/vps/restore-drill-local.sh
         P6'dan sonra çalıştırın: R2'de yedek olmalı.
```

Kural: Paketler sırayla; bir paketteki herhangi bir satır `FAIL`/`DUR` ise sonraki paket koşulmaz.

---

## 3. Başarısızlıkta haber verme (D7)

**Durum: ertelendi** (patron ek kararı, 16.12.2026). Dış servis şimdilik kurulmaz; `BACKUP_HEARTBEAT_URL` boş kalır.
Kod ve testi yerinde durur; servis eklenirse yalnız `backup.env`'e adres girilir. **Açık risk:** yedek durursa dışarıya
haber gitmez; yalnız sunucu logunda (`FAIL:` ya da eksik `ok:` satırı) görünür. Bu risk `docs/DR-DB2-ROLLBACK-PLAN.md` D7'de kayıtlı.

Betik başarısızlığı çıkış koduyla ve `FAIL:` satırıyla yazar. Sunucu tamamen çökerse yerel log da kaybolur; bu yüzden
**başarıda** dış bir "ölü adam anahtarı" isteği gider. Betik bu isteği yalnız başarıda, tek bir GET ile yapar:
- içinde dosya adı, boyut, veritabanı bilgisi ya da hata metni **yoktur**;
- adres `backup.env`'de tutulur, log'a ve çıktıya **yazılmaz**;
- servis yanıt vermezse yedek başarısız sayılmaz; log'a `UYARI: kalp atışı gönderilemedi` düşer.

Dış servis seçenekleri (karar patronun; hesap açma ajanın işi değil; fiyat ve özellikler servisin güncel
belgesinden doğrulanmalı):

| Seçenek | Ne yapar | Artısı | Eksisi |
|---|---|---|---|
| A. Healthchecks.io (öneri) | Ping URL'si; periyot + tolerans; süre dolunca e-posta/bildirim | Ping URL modeli betikle birebir; kurulum tek URL | Ücretsiz katmanın limitleri belgeden kontrol edilmeli |
| B. Better Stack Heartbeats | Heartbeat URL'si; süre dolunca uyarı | Aynı şirketin izleme ürünleriyle entegre | Hesap ve ek ürün bağımlılığı |
| C. Cronitor | Cron izleme; ping URL | Cron'a özel arayüz | Ücretli planlar ve ayrıntılar belgeden kontrol edilmeli |

**Öneri: A.** Gerekçe: betiğin istediği tam model (tek ping URL) ve bildirim kanalı; küçük bağımlılık.
Seçilen servisin verdiği adres yalnız `backup.env`'e girilir (§2.1 adım 3).

Ayrıca: dış izleme eksik ping'i yakalar (sunucu çökmüş olsa bile). Bu yüzden servis tarafında **periyot 24 saat +
tolerans** ayarlanır (cron 01:30 UTC).

---

## 4. Silme kilidi ile 30 gün silme kuralı çakışıyor mu?

Cloudflare belgesine göre (**bu oturumda doğrulanmadı; ilk kurulumdan önce resmî R2 belgesinden teyit edilmeli**):
kilit kuralları yaşam döngüsü kurallarına öncelikli olmalı; kilitli nesne yaşam döngüsüyle silinmez. Kilit ve yaşam döngüsü süresi ikisi de 30 gün ve önek `db/`: nesne yüklendikten
30 gün sonra iki koşul da dolar; silme bu andan sonra yapılır. **Çakışma yok.**

- Kilit > yaşam döngüsü: silme gecikir; 30 gün hedefi tutmaz.
- Kilit < yaşam döngüsü: yaşam döngüsü belirleyicidir. Çakışma değildir.
- Kilit "sonsuza kadar": **yasak** (30 gün hiç uygulanmaz).

**Token ile ilişki:** Kilit kurallarını değiştirmek "bucket configuration" izni ister; "Object Read & Write" bunu
yapamaz. Anahtar çalınsa bile kilitli yedekler 30 gün silinemez ve üzerine yazılamaz; anahtar yeni nesne yazabilir.
Bu kabul edilmiş risktir.

**Token izni:** Cloudflare R2 token izin adları (bu oturumda panelden doğrulanmadı; patron Create API token ekranında
teyit eder): *Object Read & Write* ve benzeri. "Yalnız yazma" seçeneği **olmayabilir**; olmadığında en dar okuma+yazma
seçilir. En dar seçenek *Object Read & Write* + kovaya sınırlama. Nedeni: betik
`head-object` ile boyutu doğrular; AWS'de bu için `s3:GetObject` gerekir. R2'nin S3 uyumluluğu bu noktada ayrıca
doğrulanmadı; P6'da ölçülecek.

---

## 5. Geri yükleme provası (P8; patron; izole ortam; canlı DEĞİL)

**Yer:** patronun WSL Ubuntu makinesi ve Docker. **Canlı sunucuda yapılmaz**; özel anahtar canlıda bulunmaz. Ajan
anahtarı görmez, istemez.

**Tek komut:**

```bash
bash <depo>/deploy/vps/restore-drill-local.sh
```

Betik sırayla sorar: R2 Account ID, kova adı (Enter = `fonbridge-db-yedek`), R2 Access Key ID ve Secret (gizli),
age özel anahtar dosyasının tam yolu. Sonra:

1. En yeni `db/*.dump.age` nesnesini seçer ve indirir (yalnız okuma).
2. **sha256'yı çözmeden önce** doğrular; uyuşmazsa durur.
3. `age -d` ile geçici dizinde çözer (özel anahtar kopyalanmaz).
4. İzole konteyner (`pgvector/pgvector:pg16`, rastgele parola, ağa yayımlanmaz) canlıdaki süper kullanıcı adıyla
   (`fabrika`) kurulur; canlı rol adlarını (`fabrika_owner`, `fabrika_jobs`, `fabrika_app`, `fabrika_system`,
   `fabrika_migrate`; login ve parolasız) oluşturur; `pg_restore --exit-on-error` çalıştırır. Dökümdeki bir rol bu listede
   yoksa geri yükleme durur.
5. Döküm envanteriyle (`pg_restore --list`) geri yüklenen tablo, RLS ve politika sayılarını karşılaştırır; uyuşmazsa `FAIL`.
   Tablo başına satır sayısı, RLS durumu ve süreyi basar. Satır içeriği ve sır basılmaz.
6. **Her çıkışta** (başarı ya da hata) konteyneri ve geçici dizini siler; `temizlik: konteyner kalan=…, geçici dizin
   kalan=…` satırı silindiğini kanıtlar.

**Başarıda beklenen son satırlar:** `PROVA: ok …` ve `temizlik: konteyner kalan=0, geçici dizin kalan=no`.

Provanın canlı veritabanına ve R2'ye yazma yetkisi yoktur: betik yalnız okur ve yerel konteynere geri yükler.

---

## 6. Ön koşul ve geri alma özeti

- `fabrika_system` (ve `DATABASE_URL_SYSTEM`) yedek kurulumu için **gerekmez**. Geri yükleme provası bu rolü kendi
  izole konteynerinde oluşturur; canlıda bu rolü oluşturmak ADR-0013 uygulamasıdır; ayrı patron onayı gerekir.
- Geri alma: P4 cron dosyasını kaldır → yeni yedek üretilmez. R2 nesneleri kilit süresince silinemez (beklenen).
  Token'ı Cloudflare'de iptal et → yazma biter. Canlı uygulama etkilenmez.
- Açık kalanlar: (1) kalp atışı servisi ertelendi (§3; risk kayıtlı); (2) yedek rolü `fabrika` süper kullanıcıdır; RLS'i
  atlar ama süper kullanıcı yetkisi taşır. Ayrı salt-okur yedek rolü önerilir, **ölçülmedi**; (3) KVKK m.9 hukuk
  görüşü (bölge kararı verildi, görüş bekleniyor); (4) ADR-0013 `fabrika_system` (ayrı onay).

---

## 7. İzole prova (NG-579, 2026-12-16)

Kaynak: Postgres 16 + pgvector konteyneri (`ng579docs`), şema 127 public tablo, 96 RLS açık, 220 politika,
`graphile_worker` 5 tablo. Canlı rol modeli: süper kullanıcı `fabrika`; `fabrika_owner` sahip (süper kullanıcı değil,
BYPASSRLS, login yok); ACL `fabrika_app`'e. Yedek: `pg_dump --format=custom --no-owner` → age → yerel S3 uyumlu depo
(`cgr.dev/chainguard/minio`, test; gerçek R2 değil) → **gerçek `restore-drill-local.sh`** indirir, doğrular, geri yükler.
Test anahtarı yalnız prova içindir; patron anahtarı değildir. Ölçümler ve ham çıktılar NG-579 raporunda.
Betikte düzeltme öncesi (eski `restore-drill-local.sh`): `role "fabrika" does not exist` ile `pg_restore` düşüyor.
