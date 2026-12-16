# DB-2 günlük yedek → R2 (AB kovası) — patron adımları ve canlı kurulum planı (NG-579)

**Durum (2026-12-16):** Bu belge plandır, canlıda hiçbir adım koşulmadı; R2'de işlem yapılmadı; sır üretilmedi.
Patron 16.12.2026'da Adım 1–5'i (kova, kilit, yaşam döngüsü, token, age anahtar çifti) tamamladığını bildirdi.
Bunlar **patronun beyanıdır, ölçülmedi**; ilk canlı adımda doğrulanacakları §1'de yazılı. Her ✋ adım patron onayı ister.
Dayanak: `deploy/vps/RUNBOOK.md` §8, `docs/RELEASE_CHECKLIST.md` §4, `docs/DR-DB2-ROLLBACK-PLAN.md` §3–4 (D2, D6, D7).

**Karar (patron, 16.12.2026):** Yedek kovası Cloudflare **AB yargı bölgesinde**. Avukatın KVKK m.9 sorusu açık
(`docs/legal/processing-register.md` §15); bu soru kurulumu **bekletmez**, ama hukuki görüş gelene kadar
yedek verisi için bu açık risk olarak kayıtlıdır.

**Kural:** Sır değeri (anahtar, token, bağlantı dizesi, özel anahtar, dış kalp atışı adresi) sohbete, rapora,
ekran görüntüsüne ya da bu belgeye yazılmaz. Değerleri yalnız patron, kendi SSH oturumunda
`deploy/vps/backup-env-setup.sh` ile sunucuya girer.

---

## 1. Patron adım listesi

Cloudflare menü adları değişebilir; bulamazsanız Cloudflare R2 belgesinde aynı konuyu arayın.

**Adım 1 — Yedek kovası (tamam, beyan).** R2 → *Create bucket*, ad `fonbridge-db-yedek`, **bölge: AB yargı bölgesi
(European Union)**. Bu kovaya yalnız `https://<hesap>.eu.r2.cloudflarestorage.com` adresiyle ulaşılır
(Cloudflare: https://developers.cloudflare.com/r2/reference/data-location/).

**Adım 2 — Silme kilidi, 30 gün (tamam, beyan).** Kova → *Settings* → *Bucket Lock* → süre **30 gün**, önek **boş**
(kovanın tamamı). Kural "sonsuza kadar" yapılmaz.

**Adım 3 — 30 gün sonra sil (tamam, beyan).** Kova → *Settings* → *Object lifecycle rules* → önek **`db/`**, **30 gün**
sonra sil. Kilit ve yaşam döngüsü ikisi de 30 gün: çakışma yok (§4).

**Adım 4 — Yazma anahtarı (tamam, beyan).** R2 → *Manage API tokens* → *Create API token*. İzin: **Object Read & Write**
(Admin değil). Kapsam: yalnız `fonbridge-db-yedek`. Üç değer: *Account ID*, *Access Key ID*, *Secret Access Key*.
Parola yöneticisinde tutulur; sohbete ve ekran görüntüsüne girmez.

**Adım 5 — age anahtar çifti (tamam, beyan; sizin makinenizde).** `age-keygen -o fonbridge-yedek-ozel.txt`.
Açık anahtar (`age1...`) sunucuya girilecek olandır. Özel anahtar (`AGE-SECRET-KEY-...`) sunucuya **hiç konmaz**; iki
ayrı yerde (parola yöneticisi + şifreli USB) tutulur; masaüstündeki dosya silinir.

### 1.1 Beyan edilen ama henüz ölçülmeyen değerler — ilk canlı adımda nasıl doğrulanır

Silme kilidi 30 gün olduğu için **test nesnesi yüklenmez**: yüklenen her nesne 30 gün silinemez. Doğrulama bu yüzden
yalnız gerçek ilk yedekle (P6) ve salt-okur kontrollerle yapılır:

| Beyan | Nasıl doğrulanır | Yanlışsa |
|---|---|---|
| Kova AB'de | P6'dan önce: `aws s3api head-bucket --bucket fonbridge-db-yedek --endpoint-url https://<hesap>.eu.r2.cloudflarestorage.com` (token'la). Hata yoksa kova bu uç noktada var. | Dur; kova yanlış bölgede |
| Kilit 30 gün, önek boş | Panel değeri patron tarafından okunup yazılır (API, token yetkisiyle okunamayabilir: ölçülmedi). `get-bucket-lock-configuration` denenir; desteklenmezse yalnız panel beyanı geçerli. | Dur; kilit düzeltilmeden P6 yok |
| Yaşam döngüsü `db/` 30 gün | Panel değeri; API doğrulaması token yetkisine bağlı | Dur |
| Token yalnız bu kovaya, okuma+yazma | P6'da `head-object` (betik içinde) okuma iznini ölçer; yetki yoksa P6 `FAIL` verir | Token'ı yeniden oluştur |
| age açık anahtarı geçerli | Sunucuda yalnız şifreleme (P6 öncesi): betik `age -r` ile şifreler; özel anahtar gerekmez | Dur |

Bu doğrulamalar dolmadan P6'ya geçilmez.

---

## 2. Tek sıralı kurulum planı

Sıra: **hazırlık (tamam) → sunucu dizinleri → değerler → cron → ilk yedek → geri yükleme provası**. Canlı adımların
her biri ayrı ✋ onayla ilerler. Canlı checkout `/opt/fonbridge` **370afb8a** ile kalır; plan ona dokunmaz.

| # | Adım | Komut (özet) | Beklenen çıktı / kanıt | Durma koşulu | Geri alma |
|---|---|---|---|---|---|
| P0 | Araçlar | `pg_dump --version` (≥16), `age --version`, `aws --version` (v2), `shasum -v` | Her biri sürüm satırı | Biri yoksa dur | — (yalnız eklenir) |
| P1 | Betik kopyası ✋ | `git archive <sha> deploy/vps scripts/backup \| ssh … 'sudo tar -x -C /opt/fonbridge-backup'`; `<sha>` = NG-579 birleşik `dev` commit'i (bu belgenin PR'ı) | `sha256sum` değeri kayda geçer; `/opt/fonbridge-backup/deploy/vps/backup-env-setup.sh` var | Commit NG-579 öncesiyse dur | `sudo rm -rf /opt/fonbridge-backup` |
| P2 | Dizin ve izinler ✋ | `sudo install -d -m 700 /etc/fonbridge /var/backups/fonbridge`; `sudo touch /var/log/fonbridge-backup.log && sudo chmod 640 /var/log/fonbridge-backup.log`; `sudo chown -R root:root /opt/fonbridge-backup` | `ls -ld /etc/fonbridge` → 700 root | İzin farklıysa dur | `sudo rm` ile geri alınır |
| P3 | Değerler — patron girer ✋ | §2.1: `sudo bash /opt/fonbridge-backup/deploy/vps/backup-env-setup.sh` → kontrol satırları | 7 satır `dolu`; `R2_ENDPOINT_URL` uyarısı yok | Herhangi `BOS` ya da `DUR:` | `sudo shred -u /etc/fonbridge/backup.env` |
| P3b | Salt-okur rol kontrolü ✋ | Canlı DB'de `select rolbypassrls from pg_roles where rolname = current_user` (yalnız okuma; `backup.env`'deki rol) | `t` (yedek rolü RLS'i atlar) | `f` → dur; yedek boş çıkar | — |
| P4 | Cron ✋ | `sudo install -m 644 /opt/fonbridge-backup/deploy/vps/fonbridge-backup.cron /etc/cron.d/fonbridge-backup` (yol artık `/opt/fonbridge-backup`; sed yok) | `grep -c '/opt/fonbridge-backup/' /etc/cron.d/fonbridge-backup` → 1 | Yol `/opt/fonbridge/` içeriyorsa dur | `sudo rm /etc/cron.d/fonbridge-backup` |
| P5 | Disk payı | `df -h /var/backups`; DB boyutu salt-okur: `select pg_size_pretty(pg_database_size(current_database()))` | Boş alan ≥ 3 × DB boyutu | Yetersizse dur | — |
| P6 | İlk elle yedek ✋ | §1.1 doğrulamaları → `sudo /opt/fonbridge-backup/deploy/vps/backup-to-r2.sh` | `ok: fonbridge-<damga>.dump.age <n> bayt R2'de doğrulandı`; `kalp atışı gönderildi` ya da açık `UYARI` | `FAIL:` satırı; `head-object` hatası; boyut uyuşmazlığı → **kör yeniden deneme yok** | R2 nesnesi silinemez (kilit 30 gün); token'ı iptal et, P4 geri al |
| P7 | Zamanlı çalışma | Cron 01:30 UTC; ertesi gün `sudo tail -n 20 /var/log/fonbridge-backup.log` | Yeni `ok:` satırı | Satır yok ya da `FAIL` | P4 geri alma |
| P8 | Geri yükleme provası ✋ (canlı DEĞİL) | §5 | §5 sırası ve sonuçlar | Herhangi adım başarısız | — (izole ortam) |
| P9 | Ayda bir prova | RUNBOOK §8.2 (ayda bir, elle) | `restore-drill.log` satırı | `fail` | — |

**Not (P6):** P6 canlı veritabanını okur ve R2'ye yazar. İlk yedek gerçek dökümdür; ayrıca test nesnesi yüklenmez (kilit).

### 2.1 Adım 6 — değerleri sunucuya girmek (patron, kendi SSH oturumunda; ajan görmez)

1. Sunucuya kendi terminalinizden bağlanın (P2 tamamlanmış olmalı).
2. Çalıştırın: `sudo bash /opt/fonbridge-backup/deploy/vps/backup-env-setup.sh`
3. Betik sırayla sorar: R2 Account ID, kova adı, age açık anahtarı, Access Key ID (gizli), Secret Access Key (gizli),
   isteğe bağlı kalp atışı adresi (§3). Gizli değerler ekranda görünmez; yazılan değer gösterilmez.
4. Veritabanı bağlantısı, sunucudaki `/opt/fonbridge/.env` içindeki `DATABASE_URL_MIGRATE` satırından **ekrana basılmadan**
   kopyalanır. Kullanıcı `fabrika_app` ise betik reddeder (bu rol yedekte boş döküm verir).
5. Betik `/etc/fonbridge/backup.env` dosyasını 600 izinle yazar ve yalnız `dolu` / `BOS` satırlarını gösterir.
6. Sonra sadece "değerler girildi" yazın. Ajan bu adımı kontrol eder; değerleri istemez.

### 2.2 Kalan patron adımları (sırayla, kopyalanabilir)

```text
1) Kalp atışı servisini seçin (§3). Adresi parola yöneticisine koyun.
2) Sunucuda: sudo bash /opt/fonbridge-backup/deploy/vps/backup-env-setup.sh   (P3, 2.1)
3) "değerler girildi" yazın.
4) P3b, P4, P5 ve P6 için onayınızı verin (her biri ayrı).
```

---

## 3. Başarısızlıkta haber verme (D7)

Betik başarısızlığı çıkış koduyla ve `FAIL:` satırıyla yazar. Sunucu tamamen çökerse yerel log da kaybolur; bu yüzden
**başarıda** dış bir "ölü adam anahtarı" isteği gider. Betik bu isteği yalnız başarıda, tek bir GET ile yapar:
- içinde dosya adı, boyut, veritabanı bilgisi ya da hata metni **yoktur**;
- adres `backup.env`'de tutulur, log'a ve çıktıya **yazılmaz**;
- servis yanıt vermezse yedek başarısız sayılmaz; log'a `UYARI: kalp atışı gönderilemedi` düşer.

Dış servis seçenekleri (karar patronun; hesap açma ajanın işi değil; fiyat ve özellikler servisin güncel
belgesinden doğrulanmalı):

| Seçenek | Ne yapar | Artısı | Eksisi |
|---|---|---|---|
| A. Healthchecks.io (öneri) | Ping URL'si; periyot + tolerans; süre dolunca e-posta/bildirim | Açık kaynak, ping URL modeli betikle birebir; kurulum tek URL | Ücretsiz katmanın limitleri belgeden kontrol edilmeli |
| B. Better Stack Heartbeats | Heartbeat URL'si; süre dolunca uyarı | Aynı şirketin izleme ürünleriyle entegre | Hesap ve ek ürün bağımlılığı |
| C. Cronitor | Cron izleme; ping URL | Cron'a özel arayüz | Ücretli planlar ve ayrıntılar belgeden kontrol edilmeli |

**Öneri: A.** Gerekçe: betiğin istediği tam model (tek ping URL) ve bildirim kanalı; küçük bağımlılık.
Seçilen servisin verdiği adres yalnız `backup.env`'e girilir (§2.1 adım 3).

Ayrıca: dış izleme eksik ping'i yakalar (sunucu çökmüş olsa bile). Bu yüzden servis tarafında **periyot 24 saat +
tolerans** ayarlanır (cron 01:30 UTC).

---

## 4. Silme kilidi ile 30 gün silme kuralı çakışıyor mu?

Cloudflare belgesi (Bucket Lock, 2026-12-16 kontrol): kilit kuralları yaşam döngüsü kurallarına **öncelikli**; kilitli
nesne yaşam döngüsüyle silinmez. Kilit ve yaşam döngüsü süresi ikisi de 30 gün ve önek `db/`: nesne yüklendikten
30 gün sonra iki koşul da dolar; silme bu andan sonra yapılır. **Çakışma yok.**

- Kilit > yaşam döngüsü: silme gecikir; 30 gün hedefi tutmaz.
- Kilit < yaşam döngüsü: yaşam döngüsü belirleyicidir. Çakışma değildir.
- Kilit "sonsuza kadar": **yasak** (30 gün hiç uygulanmaz).

**Token ile ilişki:** Kilit kurallarını değiştirmek "bucket configuration" izni ister; "Object Read & Write" bunu
yapamaz. Anahtar çalınsa bile kilitli yedekler 30 gün silinemez ve üzerine yazılamaz; anahtar yeni nesne yazabilir.
Bu kabul edilmiş risktir.

**Token izni:** R2'de yalnız dört ad var: *Admin Read & Write*, *Admin Read only*, *Object Read & Write*,
*Object Read only*. "Yalnız yazma" **yok**. En dar seçenek *Object Read & Write* + kovaya sınırlama. Nedeni: betik
`head-object` ile boyutu doğrular; AWS'de bu için `s3:GetObject` gerekir. R2'nin S3 uyumluluğu bu noktada ayrıca
doğrulanmadı; P6'da ölçülecek.

---

## 5. Geri yükleme provası (patron; izole ortam; canlı DEĞİL) — P8

**Yer:** patronun makinesi ya da yalnız bu iş için açılmış izole bir VM. **Canlı sunucuda yapılmaz**; özel anahtar
canlıda bulunmaz. Özel anahtar yalnız bu oturumda, patronun kontrolünde, geçici olarak kullanılır. Ajan anahtarı görmez,
istemez; adımlar yalnız komut ve beklenen sonucu verir.

Önce, R2 erişimini ayarlayın (değerler patronun parola yöneticisinde; komutlara yazmayın, ortam değişkeni olarak
kendi oturumunuzda verin):

```bash
export AWS_ACCESS_KEY_ID='<parola yöneticisinden>'        # yalnız bu oturum
export AWS_SECRET_ACCESS_KEY='<parola yöneticisinden>'    # yalnız bu oturum
export AWS_DEFAULT_REGION=auto
EP='https://<hesap-kimligi>.eu.r2.cloudflarestorage.com'  # AB uç noktası; hesap kimliği panelden
```

1. Listele ve indir (token okuma izni gerekir):
   ```bash
   aws s3 ls "s3://fonbridge-db-yedek/db/" --endpoint-url "$EP"
   aws s3 cp "s3://fonbridge-db-yedek/db/<ad>.dump.age" . --endpoint-url "$EP"
   aws s3 cp "s3://fonbridge-db-yedek/db/<ad>.dump.age.sha256" . --endpoint-url "$EP"
   ```
2. **Şifreli dosyayı age çözmeden önce doğrula** (sha256 dosyası çözüm sonrası kontrol edilmez; bu sıra şart):
   ```bash
   shasum -a 256 -c "<ad>.dump.age.sha256"     # beklenen: OK
   ```
3. Çöz (özel anahtar patronun makinesinde; dosya geçici):
   ```bash
   age -d -i fonbridge-yedek-ozel.txt -o "<ad>.dump" "<ad>.dump.age"
   ```
   Çözüm sonrası `fonbridge-yedek-ozel.txt` ve `<ad>.dump` izole ortamda kalır; provadan sonra silinir.
4. Sürücü kümesi: hedef kümede `fabrika_app` **ve** `fabrika_system` rolleri olmalı (`pg-app-role.sh`). Provada
   `CREATE ROLE fabrika_app NOLOGIN NOBYPASSRLS; CREATE ROLE fabrika_system NOLOGIN NOBYPASSRLS;`.
5. Drill (betik repodan): `RESTORE_ADMIN_URL=… BACKUP_DATABASE_URL=… bash scripts/backup/pg-restore-drill.sh <ad>.dump` → `ok`.
6. Gerçek geri yükleme provası: boş DB'ye `pg-restore.sh`; sonra `db:rls` ve `rls:verify --require-db`, üç URL birlikte
   hedefe çevrilerek (RUNBOOK §8.2 adım 3).
7. Süreyi ölçün (RTO; D3 ≤4 sa). Sonuç satırını (sayılar ve süre) yazın; hiçbir URL ya da anahtar yazılmaz.
8. Provadan sonra: `unset AWS_ACCESS_KEY_ID AWS_SECRET_ACCESS_KEY`; çözülmüş dosyaları silin.

---

## 6. Ön koşul ve geri alma özeti

- `fabrika_system` (ve `DATABASE_URL_SYSTEM`) yedek kurulumu için **gerekmez**. Geri yükleme ve drill için **gerekir**
  (hedef kümede yoksa betik reddeder). Canlıda bu rolü oluşturmak ADR-0013 uygulamasıdır; ayrı patron onayı gerekir.
- Geri alma: P4 cron dosyasını kaldır → yeni yedek üretilmez. R2 nesneleri kilit süresince silinemez (beklenen).
  Token'ı Cloudflare'de iptal et → yazma biter. Canlı uygulama etkilenmez.
- Açık kalanlar: (1) kalp atışı servisi seçimi (patron, §3); (2) yedek rolü `DATABASE_URL_MIGRATE`'in BYPASSRLS
  olduğu P3b'de ölçülecek; ayrı salt-okur yedek rolü önerilir ama **ölçülmedi**; (3) KVKK m.9 hukuk görüşü (bölge
  kararı verildi, görüş bekleniyor); (4) ADR-0013 `fabrika_system` (ayrı onay).
