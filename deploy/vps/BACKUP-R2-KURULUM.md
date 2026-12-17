# DB-2 günlük yedek — mevcut R2 kovasından AB kovasına geçiş planı (NG-579)

**Durum (17.12.2026, NG-579 belge turu):** Günlük şifreli yedek **canlıda zaten çalışıyor** (lider salt-okur ölçümü; §0).
Bu belge sıfırdan kurulum DEĞİL; **mevcut yedek hattını** AB yargı bölgesindeki yeni kovaya taşıma planıdır.
Bu turda canlıya bağlanılmadı, R2'de işlem yapılmadı, sır üretilmedi ve sır yazılmadı. Repoda kod değiştirilmedi.
Her ✋ adım patron onayı ister. Yeni kova için patron sırası §1'de; geçiş sırası §2'de.

Dayanak: `deploy/vps/RUNBOOK.md` §8, `docs/RELEASE_CHECKLIST.md` §4, `docs/DR-DB2-ROLLBACK-PLAN.md` §3–4 (D2, D6, D7).

**Karar (patron, 16.12.2026):** Hedef yedek kovası Cloudflare **AB yargı bölgesinde** olacak. Avukatın KVKK m.9 sorusu açık
(`docs/legal/processing-register.md` §15); hukuki görüş gelene kadar bu açık risk olarak kayıtlıdır.

**Kararlar (patron, 17.12.2026; 6. rapordaki sorulara hepsi A):**

1. Cron **ayrı kopyadan** (`/opt/fonbridge-backup`) çalışır. Önce mevcut ayarlar yedeklenir (G0). Canlı checkout `/opt/fonbridge` değiştirilmez.
2. Cron **sunucu saatinde** kalır: 01:30 İstanbul = 22:30 UTC. Sunucu saat dilimi değişmez. Cron satırı (`30 1 * * *`) değişmez.
3. Mevcut kova `fonbridge-backups`'ın **bölgesi ve saklama kuralı** yalnız okuma ile Cloudflare panelinden öğrenilir. **Henüz okunmadı**; hiçbir değer yazılmadı.
4. **Mevcut hat sürer.** AB kovasına (`fonbridge-db-yedek`) ancak oradaki ilk yedek doğrulanınca geçilir (G5 → G6).
5. **Canlı kovadan geri yükleme provası** yapılır: indirme ve izole geri yükleme; canlı veritabanına dokunulmaz. Bu prova G0–G7'yi **beklemez**; ayrı ve önce yapılabilir (G8, §2).
6. Yeni kova doğrulanana kadar **eski yedekler ve eski token dahil hiçbir şey silinmez.** Eski kovanın silinmesi ayrı patron kararıdır (G9).

Karar 4 uyarınca AB geçişi (G3–G6) hâlâ patron onayı bekler; mevcut hat G6'ya kadar değişmez.

**Kural:** Sır değeri (anahtar, token, bağlantı dizesi, özel anahtar, dış kalp atışı adresi) sohbete, rapora,
ekran görüntüsüne ya da bu belgeye yazılmaz. Değerleri yalnız patron, kendi SSH oturumunda girer.

---

## 0. Canlı mevcut durum (ölçüm ve bu belgeyle çelişkiler)

Kaynak: lider salt-okur ölçümü, 17.12.2026. Ajan canlıya bağlanmadı; bu maddeler ölçüme dayanır ve ilk canlı adımda yeniden
doğrulanmalıdır.

| Konu | Ölçülen | Bu belgede / repoda yazan | Sonuç |
|---|---|---|---|
| Cron | `/etc/cron.d/fonbridge-backup`, her gece 01:30 sunucu saatiyle | Repo yorumu (düzeltildi, 17.12) | Sunucu saatiyle 01:30; ölçümde İstanbul = 22:30 UTC | Karar 2: sunucu saatinde kalır. Cron satırı değişmez; yalnız yorumlar düzeltildi | Çözüldü (karar 2) |
| Cron yolu | `/opt/fonbridge/deploy/vps/backup-to-r2.sh` (canlı checkout) | P1/P4: ayrı kopya `/opt/fonbridge-backup`; "yol /opt/fonbridge içeriyorsa dur" | Karar 1: cron ayrı kopyaya geçer. Önce G0 yedeği; geçiş G2 (kopya) ve G6 (cron) adımlarında |
| Log | `/var/log/fonbridge-backup.log`; ilk kayıt 2026-12-08T17:46:55Z | §2 P2 "log yoksa oluştur" | Mevcut log korunur, silinmez |
| Yedek anahtarları | `/etc/fonbridge/backup.env` (600, root). Anahtarlar: `R2_BACKUP_BUCKET`, `AWS_ACCESS_KEY_ID`, `AWS_SECRET_ACCESS_KEY`, `R2_ACCOUNT_ID`, `BACKUP_AGE_RECIPIENT`, `BACKUP_DATABASE_URL` | §2 P3 "değerleri girin" | Dosya zaten var; üzerine yazılmaz (§2 G1) |
| Kova | `fonbridge-backups` | Yeni hedef `fonbridge-db-yedek` (AB) | Mevcut kova ayrı; adı farklı |
| Son otomatik yedek | 2026-12-16T22:30Z, `fonbridge-20261216T223001Z.dump.age`, 9 047 840 bayt, "R2'de doğrulandı", toc_entries=1411 | — | Yükleme log'da doğrulanmış |
| Ölçülmeyenler | Kovanın bölgesi; kovadaki saklama kuralı; bu kovadan gerçek geri yükleme | Belgelerin bazısı AB ve 30 gün varsayar | Bunlar biliniyormuş gibi yazılmaz. Bölge ve saklama kuralı karar 3 ile panelden okunacak (henüz okunmadı) |

**Sonuç:** Canlı yedek hattı var. Bu belgedeki "sıfırdan kurulum" dili kaldırıldı; asıl iş, mevcut hattı
kesintisiz ve geri alınabilir biçimde AB kovasına taşımaktır.

---

## 1. Patron adım listesi (yalnız patronun yapacakları)

Cloudflare menü adları değişebilir; bulamazsanız Cloudflare R2 belgesinde aynı konuyu arayın.

**Adım 1 — Yeni yedek kovası (AB).** R2 → *Create bucket*, ad `fonbridge-db-yedek`, **bölge: AB yargı bölgesi
(European Union)**. Bu kovaya yalnız `https://<hesap>.eu.r2.cloudflarestorage.com` adresiyle ulaşılır.
Mevcut kova `fonbridge-backups` bu adımda **değiştirilmez ve silinmez**.

**Adım 2 — Silme kilidi, 30 gün (yalnız yeni kova).** `fonbridge-db-yedek` → *Settings* → *Bucket Lock* → süre **30 gün**,
önek **boş**. Kural "sonsuza kadar" yapılmaz. Kilit yeni kovada yüklenen her nesneyi 30 gün silinmez kılar; bu nedenle
test nesnesi yüklenmez (§1.1).

**Adım 3 — Yaşam döngüsü, 30 gün (yalnız yeni kova).** `fonbridge-db-yedek` → *Object lifecycle rules* → önek **`db/`**,
30 gün sonra sil. Kilit ve yaşam döngüsü ikisi de 30 gün: çakışma yok (§4).

**Adım 4 — Yeni yazma anahtarı.** R2 → *Manage API tokens* → *Create API token*. İzin: **Object Read & Write**
(Admin değil). Kapsam: yalnız `fonbridge-db-yedek`. Üç değer: *Account ID*, *Access Key ID*, *Secret Access Key*.
Parola yöneticisinde tutulur; sohbete ve ekran görüntüsüne girmez. **Mevcut token (`fonbridge-backups` için) bu adımda
iptal edilmez**; karar 6 gereği yeni kova doğrulanana kadar iptal de silme de yapılmaz; iptal ayrıca onaylanır.

**Adım 5 — age anahtarı.** Önerim: **yeni anahtar üretilmez**; mevcut özel anahtar korunur, çünkü eski yedekler (`fonbridge-backups`
içindeki) bu anahtarla çözülebilmelidir. Yeni bir alıcı gerekirse eski açık anahtar da listede kalır (age çoklu alıcı).
Özel anahtar sunucuya konmaz; mevcut kopyaları (parola yöneticisi + şifreli USB) doğrulanır.

**Adım 6 — Kalp atışı servisi: ertelendi** (patron ek kararı, 16.12.2026). Bir şey yapmayın; `BACKUP_HEARTBEAT_URL` boş kalır. Ayrıntı: §3.

**Adım 7 — Yeni değerleri sunucuya girmek (G3).** Sunucuda kendi SSH oturumunuzla, mevcut dosyayı bozmadan:
`sudo BACKUP_ENV_FILE=/etc/fonbridge/backup-eu.env bash /opt/fonbridge-backup/deploy/vps/backup-env-setup.sh`.
Betik yeni dosyayı ayrı yazar; mevcut `backup.env` dokunulmaz. Sonra yalnız "değerler girildi" yazın.

**Adım 8 — Geri yükleme provası (G8, §5; karar 5).** **Mevcut kovadan** (`fonbridge-backups`) indirme ve izole geri yükleme
provası, yeni kovayı ve G0–G7'yi beklemeden, ayrı ve önce yapılabilir. Önce bölge panelden okunur (karar 3); bölge
tahmin edilirse yanlış bölgede kova listelenemez ve prova FAIL verir. Yeni kovanın provası G5'ten sonra yapılır.
Bu prova RPO iddiasını ilk kez kanıtlar.

**Onaylar:** Ajan, canlı sunucuda her ✋ adımı yalnız sizin onayınızla koşar (§2 "kim koşar" sütunu).

---

### 1.1 Beyan edilen ama henüz ölçülmeyen değerler — yeni kovada ilk canlı adımda nasıl doğrulanır

Silme kilidi 30 gün olduğu için **test nesnesi yüklenmez**. Doğrulama salt-okur kontrollerle ve gerçek ilk yedekle (G5) yapılır:

| Beyan | Nasıl doğrulanır | Yanlışsa |
|---|---|---|
| Yeni kova AB'de | G4 (`backup-to-r2.sh --check` ile `BACKUP_ENV_FILE=/etc/fonbridge/backup-eu.env`): `head-bucket`, `eu.r2` uç noktası; yalnız okuma | Dur; kova yanlış bölgede |
| Kilit 30 gün, önek boş | Cloudflare paneli: patron okur, değeri yazar. API ile okuma token yetkisine bağlı, **ölçülmedi** | Dur; kilit düzeltilmeden G5 yok |
| Yaşam döngüsü `db/` 30 gün | Cloudflare paneli: patron okur | Dur |
| Token yalnız yeni kovaya, okuma+yazma | G4'te `head-bucket`; G5'te `head-object` (betik içinde) | Token'ı yeniden oluştur |
| age açık anahtarı geçerli | G4: `age -r` ile yalnız şifreleme denemesi; özel anahtar gerekmez | Dur |
| Eski kova (`fonbridge-backups`) bölgesi ve saklama kuralı | Karar 3: Cloudflare paneli, patron yalnız okur. **Henüz okunmadı** | Mevcut kovadan prova (G8) bölge okunmadan koşulmaz |

Bu doğrulamalar dolmadan G5'e geçilmez.

---

## 2. Geçiş sırası (mevcut hat çalışırken)

Sıra: **yedekle → hazırlık → yeni değerler → kuru kontrol → yeni kovaya ilk yedek → cron'u geçir → izle**.
**Kural:** Eski cron ve eski `backup.env` **G6'ya kadar olduğu gibi kalır**. Yeni kova doğrulanmadan eski hat durdurulmaz.
Canlı checkout `/opt/fonbridge` olduğu gibi kalır; geçiş onu değiştirmez.

"Kim koşar": **ajan** = bu depoyu yürüten ajan, yalnız patron onayından sonra; **patron** = sizin kendi oturumunuz.

| # | Adım | Komut (özet) | Beklenen çıktı / kanıt | Durma koşulu | Geri alma | Kim koşar |
|---|---|---|---|---|---|---|
| G0 | Yedekleme ✋ | `sudo cp -a /etc/fonbridge/backup.env /etc/fonbridge/backup.env.bak-<tarih>`; `sudo cp -a /etc/cron.d/fonbridge-backup /root/fonbridge-backup.cron.bak-<tarih>`; `sha256sum` ile kayıt | İki yedek dosya var; sha256 kayda geçer; izinler 600 / 644 | Yedek alınamadı | — (yalnız kopya) | ajan (onayla) |
| G1 | Araçlar ✋ | §2.2 (age, AWS CLI v2; pg_dump ≥16) | `pg_dump --version` ≥16; `age --version`; `aws --version` (v2) | Biri yok ya da imza doğrulanamadı | §2.2 | ajan (onayla) |
| G2 | Betik kopyası ✋ | `git archive <sha> deploy/vps scripts/backup \| ssh … 'sudo tar -x -C /opt/fonbridge-backup'`; `<sha>` = NG-579'un birleşik commit'i | `sha256sum` kayda geçer; `/opt/fonbridge-backup/deploy/vps/backup-to-r2.sh` var; **canlı checkout'a dokunulmaz** | Commit NG-579 öncesiyse dur | `sudo rm -rf /opt/fonbridge-backup` (**G6'dan sonra koşulmaz**: cron bu dizini çağırır; önce G6 geri alınır) | ajan (onayla) |
| G3 | Yeni değerler ✋ | §1 Adım 7: `sudo BACKUP_ENV_FILE=/etc/fonbridge/backup-eu.env bash …/backup-env-setup.sh` | Yeni dosya 600; zorunlu 7 satır `dolu`; `BACKUP_HEARTBEAT_URL: boş` | Herhangi `BOS`, `DUR:`; mevcut `backup.env` değişmiş ise dur | `sudo shred -u /etc/fonbridge/backup-eu.env` | **patron** |
| G3b | Salt-okur rol kontrolü ✋ | Canlı DB'de: `select rolsuper, rolbypassrls from pg_roles where rolname='fabrika'` (yalnız okuma) | `true` / `true` | İkisi de `false` → dur; yedek boş çıkar | — | ajan (onayla) |
| G4 | Kuru kontrol ✋ | `sudo BACKUP_ENV_FILE=/etc/fonbridge/backup-eu.env /opt/fonbridge-backup/deploy/vps/backup-to-r2.sh --check` | Her satır `KONTROL ok`; `KONTROL sonucu: HAZIR`; çıkış 0. Yükleme, yerel döküm, kalp atışı yok | Herhangi `KONTROL FAIL` → dur | — (yalnız okur) | ajan (onayla) |
| G4b | Disk payı | `df -h /var/backups`; `select pg_size_pretty(pg_database_size(current_database()))` (salt-okur) | Boş alan ≥ 3 × DB boyutu | G4 "boş alan yetersiz" | — | ajan (onayla) |
| G5 | İlk yedek, yeni kovaya ✋ | `sudo BACKUP_ENV_FILE=/etc/fonbridge/backup-eu.env /opt/fonbridge-backup/deploy/vps/backup-to-r2.sh` (cron DEĞİŞMEZ) | `ok: fonbridge-<damga>.dump.age <n> bayt R2'de doğrulandı`; yeni kovada `db/` altında nesne | `FAIL:`; `head-object` hatası; boyut uyuşmazlığı → **kör yeniden deneme yok** | Yeni kovadaki nesne silinemez (kilit 30 gün); token'ı iptal et; eski hat etkilenmedi | ajan (onayla) |
| G6 | Cron'u geçir ✋ | Yalnız G5 başarılıysa: **§2.4'teki blok** (önce ön kontrol, sonra tek satır değişir). Repodaki `fonbridge-backup.cron` burada `install` **edilmez** | Son satır `G6 tamam`; `grep -c 'backup-eu.env' /etc/cron.d/fonbridge-backup` → 1 | G5 başarısız, G4 eksik ya da blok `DUR:` yazdı → **geçilmez**, cron eski hâlinde kalır | G0'daki kopyayı geri koy: `sudo cp -a /root/fonbridge-backup.cron.bak-<tarih> /etc/cron.d/fonbridge-backup` | ajan (onayla) |
| G7 | Zamanlı çalışma | Cron, sunucu saatiyle 01:30; ertesi gün `sudo tail -n 20 /var/log/fonbridge-backup.log` | Yeni `ok:` satırı, yeni kovada nesne | Satır yok ya da `FAIL` → G6 geri alma | G6 geri alma | ajan (izler) |
| G8 | Geri yükleme provası ✋ (canlı DEĞİL; karar 5) | §5: **G0–G7'den bağımsız**, önce yapılabilir. Mevcut kova `fonbridge-backups` için bölge okunmuş olmalı (karar 3). Yeni kova `fonbridge-db-yedek` için G5'ten sonra | `PROVA: ok`; `temizlik: konteyner kalan=0, geçici dizin kalan=no` | Herhangi `FAIL` → dur. Bölge okunmadan koşulmaz | — (izole) | **patron** |
| G9 | Eski kovanın kaderi ve yerel temizliğin açılması | Eski kovadaki yedekler, eski token'ın iptali, eski kovanın saklama/silme kararı; yerel temizlik: **§2.5** | — | Karar 6: yeni kova doğrulanana kadar hiçbiri silinmez | — | **patron** (ayrı karar; bu belge silme yetkisi vermez) |

**Not (G5):** Eski kova ve yeni kova aynı `db/` önekini kullanır; ad çakışması yoktur, çünkü kovalar ayrıdır.
Eski kovaya yazım G6'ya kadar sürer. Eski yedekler G9 kararına kadar silinmez.

### 2.1 Adım G3 — yeni değerleri sunucuya girmek (patron, kendi SSH oturumunda; ajan görmez)

1. Sunucuya kendi terminalinizden bağlanın (G2 tamamlanmış olmalı).
2. Çalıştırın: `sudo BACKUP_ENV_FILE=/etc/fonbridge/backup-eu.env bash /opt/fonbridge-backup/deploy/vps/backup-env-setup.sh`
3. Betik sırayla sorar: R2 Account ID, kova adı (`fonbridge-db-yedek`), age açık anahtarı, Access Key ID (gizli),
   Secret Access Key (gizli), kalp atışı adresi (gizli; **ertelendi: boş bırakın**). Gizli değerler ekranda görünmez.
4. Veritabanı bağlantısı, canlı `deploy/vps/.env.db` içindeki `POSTGRES_PASSWORD` değerinden **ekrana basılmadan**
   kurulur: kullanıcı `fabrika` (compose'daki süper kullanıcı), adres `127.0.0.1:<PG_HOST_PORT veya 5432>`.
   Parola yüzde-kodlanır.
5. Betik `/etc/fonbridge/backup-eu.env` dosyasını 600 izinle yazar ve yalnız `dolu` / `BOS` satırlarını gösterir.
   Mevcut `/etc/fonbridge/backup.env` bu adımda değişmez.
   Not (kod okundu, değiştirilmedi): betik yeni dosyaya `R2_JURISDICTION=eu` ve `FONBRIDGE_REPO=/opt/fonbridge-backup`
   yazar. Yani yeni dosya canlı checkout'a bağlı değildir. Mevcut `backup.env`'in hangi değerleri taşıdığı §0'da
   ölçülmedi; G0 kopyası bu yüzden önemlidir.
   Betik ayrıca `BACKUP_LOCAL_PRUNE='off'` yazar: geçiş boyunca yerel yedek silinmez (§2.5).
   Hedef dosya zaten varsa betik `evet` ister ve üzerine yazmadan önce aynı dizine 600 izinli
   `<dosya>.bak-<UTC damga>.<rastgele>` kopyasını alır, yolunu basar. Kopya alınamazsa `DUR:` yazar, dosya değişmez.
   Kopya eski sırları taşır; ne zaman silineceği G9 kararıdır.
6. Sonra sadece "değerler girildi" yazın. Ajan G4 ile kontrol eder; değerleri istemez.

### 2.2 Adım G1 — eksik araçlar (ajan, onayla; sürümler ve imza doğrulamalı)

`pg_dump` zaten PGDG 16 ile gelir (G1'de yalnız sürüm). Eksikse:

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
Bu adımlar yalnız araç ekler; canlı uygulamanın paketlerine dokunmaz. Araçlar zaten kuruluysa G1 yalnız sürümü kaydeder.

### 2.3 Patron için kopyalanabilir sıra

```text
Adım 1–5 (patron): yeni kova (AB), kilit, yaşam döngüsü, yeni token, age (yeni anahtar üretilmez).
Paket A  (ajan, tek onay): G0 + G1 + G2     (yedek kopyaları; betik kopyası; canlı mevcut hat değişmez)
Adım G3  (patron, kendi SSH oturumu): sudo BACKUP_ENV_FILE=/etc/fonbridge/backup-eu.env bash …/backup-env-setup.sh
         kalp atışı adresi BOŞ; "değerler girildi" yazın.
Paket B  (ajan, tek onay): G3b + G4 + G4b   (salt-okur kontroller; hiçbir şey yüklenmez)
Paket C  (ajan, tek onay): G5              (yeni kovaya ilk gerçek yedek)
Paket D  (ajan, tek onay): G6              (yalnız G5 başarılıysa; cron'u yeni kovaya geçirir)
Adım G8  (patron): geri yükleme provası (izole, canlı değil). G0–G7'den bağımsız, önce yapılabilir:
         1) mevcut kova `fonbridge-backups`: bölgesi panelden okunduktan sonra `restore-drill-local.sh`
         2) yeni kova `fonbridge-db-yedek`: G5'ten sonra; bölge sorusuna `eu`
```

Kural: Paketler sırayla; bir paketteki herhangi bir satır `FAIL`/`DUR` ise sonraki paket koşulmaz.

### 2.4 Adım G6 — cron'u geçirmek (ajan, onayla)

**Neden ön kontrol:** `/opt/fonbridge-backup` yokken cron satırı oraya bakarsa her gece çıkış 127 alınır. Bu yalnız
`/var/log/fonbridge-backup.log`'a düşer; kalp atışı kapalı olduğu için (§3) kimseye haber gitmez ve yedek sessizce durur.
Bu yüzden blok önce betikleri, ayar dosyasını, G0 kopyasını ve `--check` sonucunu arar; biri eksikse `DUR:` yazar ve
cron'a dokunmaz.

**Neden repodaki cron dosyası kurulmaz:** `fonbridge-backup.cron` satırında `BACKUP_ENV_FILE` yoktur; kurulursa yedek
`/etc/fonbridge/backup.env`'e, yani eski kovaya döner. O dosya yalnız sıfırdan kurulum içindir (RUNBOOK §8.1).

```bash
sudo bash -euo pipefail <<'G6'
E=/etc/fonbridge/backup-eu.env
R=/opt/fonbridge-backup
C=/etc/cron.d/fonbridge-backup
dur() { echo "DUR: $1; cron değişmedi" >&2; exit 1; }
# 1) Ön kontrol
[ -x "$R/deploy/vps/backup-to-r2.sh" ] || dur "$R/deploy/vps/backup-to-r2.sh yok ya da çalıştırılamıyor (G2)"
[ -f "$R/scripts/backup/pg-backup.sh" ] || dur "$R/scripts/backup/pg-backup.sh yok (G2)"
[ -s "$E" ] || dur "$E yok (G3)"
ls /root/fonbridge-backup.cron.bak-* >/dev/null 2>&1 || dur "G0 cron kopyası yok"
BACKUP_ENV_FILE="$E" "$R/deploy/vps/backup-to-r2.sh" --check || dur "kuru kontrol HAZIR değil (G4)"
[ "$(grep -c '^[^#].*backup-to-r2[.]sh' "$C")" = 1 ] || dur "beklenen tek iş satırı bulunamadı"
[ "$(grep -c '^30 1 [*] [*] [*] root .*backup-to-r2[.]sh' "$C")" = 1 ] || dur "iş satırı beklenen biçimde değil"
# 2) Yeni dosya /root altında hazırlanır; saat alanları değişmez
N="$(mktemp /root/fonbridge-backup.cron.yeni.XXXXXX)"
sed "s|^30 1 [*] [*] [*] root .*backup-to-r2[.]sh.*|30 1 * * * root BACKUP_ENV_FILE=$E $R/deploy/vps/backup-to-r2.sh >> /var/log/fonbridge-backup.log 2>\&1|" "$C" > "$N"
[ "$(grep -c "^30 1 [*] [*] [*] root BACKUP_ENV_FILE=$E $R/deploy/vps/backup-to-r2.sh >> " "$N")" = 1 ] || dur "yeni satır üretilemedi"
diff "$C" "$N" || true
# 3) Kur ve doğrula
install -m 644 -o root -g root "$N" "$C"
cmp "$N" "$C"
echo "G6 tamam: cron yeni kovaya geçti"
G6
```

`diff` çıktısında yalnız iş satırı değişmiş olmalı; başka satır görünürse G0 kopyası geri konur. Ertesi gün G7 ile
logda yeni `ok:` satırı aranır; `No such file or directory` ya da satırın hiç olmaması başarısızlıktır.

### 2.5 Adım G9 — yerel temizlik ne zaman açılır

Geçiş boyunca `BACKUP_LOCAL_PRUNE` kapalıdır (`off`; boş da kapalı demektir) ve `/var/backups/fonbridge` büyür. Ölçülen son
yedek 9 047 840 bayt, yani günde yaklaşık 9 MB; disk payı G4b'de ölçülür.

**Açma koşulu, hepsi birden:** G5 `ok:` · G7'de zamanlı en az bir `ok:` · yeni kovadan G8 `PROVA: ok` · patronun yazılı kararı.
Sonra `/etc/fonbridge/backup-eu.env` içinde satır `BACKUP_LOCAL_PRUNE='on'` yapılır.

Açıkken kural: yeni yedek R2'de doğrulandıktan sonra, `BACKUP_KEEP_DAYS` (7) günden eski bir yerel `.dump.age` yalnız kendisi ve
(yerelde varsa) `.sha256` eşi **aynı kovada aynı boyutta** bulunuyorsa silinir. Bulunmuyorsa ya da sorgu hata verirse dosya kalır,
log'a `UYARI` düşer; yedek başarısız sayılmaz.

- Geçişten önce eski kovaya gitmiş yerel dosyaların yeni kovada karşılığı yoktur: silinmezler ve her gece `UYARI` verirler.
  Onların kaderi eski kovayla birlikte G9'da kararlaştırılır.
- Yeni kovada 30 günlük yaşam döngüsü vardır; temizlik 30 günden geç açılırsa kovadan düşmüş nesnelerin yerel kopyaları da
  aynı nedenle kalır ve elle karar ister.
- `backup-env-setup.sh` yeniden koşulursa ayar `off`'a döner.
- **G6'ya kadar eski hat kendi kuralıyla çalışır:** canlı checkout'taki eski betik, `BACKUP_KEEP_DAYS` (varsayılan 7) günden eski
  yerel dosyaları R2'ye bakmadan siler. Bunu G6'dan önce durdurmak canlıdaki `backup.env`'i değiştirmek demektir; ayrı patron onayı ister.

---

## 3. Başarısızlıkta haber verme (D7)

**Durum: ertelendi** (patron ek kararı, 16.12.2026). Dış servis şimdilik kurulmaz; `BACKUP_HEARTBEAT_URL` boş kalır.
Kod ve testi yerinde durur; servis eklenirse yalnız `backup-eu.env`'e (ve geçiş sonrası `backup.env`'e) adres girilir.
**Açık risk:** yedek durursa dışarıya haber gitmez; yalnız sunucu logunda (`FAIL:` ya da eksik `ok:` satırı) görünür.
Bu risk `docs/DR-DB2-ROLLBACK-PLAN.md` D7'de kayıtlı.

Betik başarısızlığı çıkış koduyla ve `FAIL:` satırıyla yazar. Sunucu tamamen çökerse yerel log da kaybolur; bu yüzden
**başarıda** dış bir "ölü adam anahtarı" isteği gider. Betik bu isteği yalnız başarıda, tek bir GET ile yapar:
- içinde dosya adı, boyut, veritabanı bilgisi ya da hata metni **yoktur**;
- adres env dosyasında tutulur, log'a ve çıktıya **yazılmaz**;
- servis yanıt vermezse yedek başarısız sayılmaz; log'a `UYARI: kalp atışı gönderilemedi` düşer.

Dış servis seçenekleri (karar patronun; hesap açma ajanın işi değil; fiyat ve özellikler servisin güncel
belgesinden doğrulanmalı):

| Seçenek | Ne yapar | Artısı | Eksisi |
|---|---|---|---|
| A. Healthchecks.io (öneri) | Ping URL'si; periyot + tolerans; süre dolunca e-posta/bildirim | Ping URL modeli betikle birebir; kurulum tek URL | Ücretsiz katmanın limitleri belgeden kontrol edilmeli |
| B. Better Stack Heartbeats | Heartbeat URL'si; süre dolunca uyarı | Aynı şirketin izleme ürünleriyle entegre | Hesap ve ek ürün bağımlılığı |
| C. Cronitor | Cron izleme; ping URL | Cron'a özel arayüz | Ücretli planlar ve ayrıntılar belgeden kontrol edilmeli |

**Öneri: A.** Gerekçe: betiğin istediği tam model (tek ping URL) ve bildirim kanalı; küçük bağımlılık.
Seçilen servisin verdiği adres yalnız env dosyasına girilir (§2.1 adım 3).

Ayrıca: dış izleme eksik ping'i yakalar (sunucu çökmüş olsa bile). Bu yüzden servis tarafında **periyot 24 saat +
tolerans** ayarlanır (cron 01:30 sunucu saati).

---

## 4. Silme kilidi ile 30 gün silme kuralı çakışıyor mu?

Cloudflare belgesine göre (**bu oturumda doğrulanmadı; geçiş öncesi resmî R2 belgesinden teyit edilmeli**):
kilit kuralları yaşam döngüsü kurallarına öncelikli olmalı; kilitli nesne yaşam döngüsüyle silinmez. Kilit ve yaşam döngüsü
süresi ikisi de 30 gün ve önek `db/`: nesne yüklendikten 30 gün sonra iki koşul da dolar; silme bu andan sonra yapılır.
**Çakışma yok.**

- Kilit > yaşam döngüsü: silme gecikir; 30 gün hedefi tutmaz.
- Kilit < yaşam döngüsü: yaşam döngüsü belirleyicidir. Çakışma değildir.
- Kilit "sonsuza kadar": **yasak** (30 gün hiç uygulanmaz).

**Token ile ilişki:** Kilit kurallarını değiştirmek "bucket configuration" izni ister; "Object Read & Write" bunu
yapamaz. Anahtar çalınsa bile kilitli yedekler 30 gün silinemez ve üzerine yazılamaz; anahtar yeni nesne yazabilir.
Bu kabul edilmiş risktir.

**Token izni:** Cloudflare R2 token izin adları (bu oturumda panelden doğrulanmadı; patron Create API token ekranında
teyit eder): *Object Read & Write* ve benzeri. "Yalnız yazma" seçeneği **olmayabilir**; olmadığında en dar okuma+yazma
seçilir. Nedeni: betik `head-object` ile boyutu doğrular; AWS'de bu için `s3:GetObject` gerekir. R2'nin S3 uyumluluğu bu
noktada ayrıca doğrulanmadı; G5'te ölçülecek.

---

## 5. Geri yükleme provası (G8; patron; izole ortam; canlı DEĞİL)

**Yer:** patronun WSL Ubuntu makinesi ve Docker. **Canlı sunucuda yapılmaz**; özel anahtar canlıda bulunmaz. Ajan
anahtarı görmez, istemez.

**Tek komut:**

```bash
bash <depo>/deploy/vps/restore-drill-local.sh
```

Betik sırayla sorar: R2 Account ID, kova adı (Enter = `fonbridge-db-yedek`; **mevcut kova için `fonbridge-backups` yazın**),
**R2 yargı bölgesi** (`eu` = AB kovası; Enter = bölgesiz; başka değer hemen durdurur, sır istenmez), R2 Access Key ID ve Secret
(gizli), age özel anahtar dosyasının tam yolu. Bölge, `backup-to-r2.sh`'deki `R2_JURISDICTION` ile aynı değerlerdir.
**Mevcut kova `fonbridge-backups` için bölge henüz bilinmiyor** (karar 3: panelden okunacak). Bölge okunmadan
bu prova mevcut kovada koşulmaz; yanlış bölge girilirse kova listelenemez ve betik indirmeden FAIL verir. Sonra:

1. En yeni `db/*.dump.age` nesnesini seçer ve indirir (yalnız okuma).
2. **sha256'yı çözmeden önce** doğrular; uyuşmazsa durur.
3. `age -d` ile geçici dizinde çözer (özel anahtar kopyalanmaz).
4. İzole konteyner (`pgvector/pgvector:pg16`, rastgele parola, ağa yayımlanmaz) canlıdaki süper kullanıcı adıyla
   (`fabrika`) kurulur; canlı rol adlarını (`fabrika_owner`, `fabrika_jobs`, `fabrika_app`, `fabrika_system`,
   `fabrika_migrate`; login ve parolasız) oluşturur; `pg_restore --exit-on-error` çalıştırır. Dökümdeki bir rol bu listede
   yoksa geri yükleme durur.
5. Döküm envanteriyle (`pg_restore --list`) geri yüklenen tablo, RLS ve politika sayılarını karşılaştırır; uyuşmazsa `FAIL`.
   Tablo başına satır sayısı, RLS durumu ve süreyi basar. Satır içeriği ve sır basılmaz.
   **Boş yedek `FAIL`'dir:** toplam 0 satır ya da çekirdek tablolardan (`ModuleCatalog`, `Plan`, `Programme`, `Tenant`, `User`,
   `Membership`) biri boş/eksikse betik tabloyu adıyla yazar ve çıkış kodu 1 olur.
6. **Her çıkışta** (başarı ya da hata) konteyneri ve geçici dizini siler; `temizlik: konteyner kalan=…, geçici dizin
   kalan=…` satırı silindiğini kanıtlar.

**Başarıda beklenen satırlar:** bölge seçimi için `yargı bölgesi=AB (R2_JURISDICTION=eu)` ya da `yargı bölgesi=bölgesiz`;
son satırlar `PROVA: ok …` ve `temizlik: konteyner kalan=0, geçici dizin kalan=no`. Bölge geçersizse beklenen çıktı
`FAIL: R2_JURISDICTION geçersiz (…)` ve hiçbir R2 çağrısı yoktur.

Provanın canlı veritabanına ve R2'ye yazma yetkisi yoktur: betik yalnız okur ve yerel konteynere geri yükler.
**Geri yükleme provası henüz canlı kovadan (mevcut ya da yeni) denenmedi**; RPO iddiası bu provayla kanıtlanana kadar
"doğrulanmamış" kalır. Karar 5 gereği patron bu provayı ayrı koşacak (G8); bu turda koşulmadı (canlı kova ve gerçek R2 kullanılmadı).

---

## 6. Ön koşul ve geri alma özeti

- `fabrika_system` (ve `DATABASE_URL_SYSTEM`) yedek hattı için **gerekmez**. Geri yükleme provası bu rolü kendi
  izole konteynerinde oluşturur; canlıda bu rolü oluşturmak ADR-0013 uygulamasıdır; ayrı patron onayı gerekir.
- Geçişin geri alması: G6 geri alma (cron dosyasını G0 kopyasına döndür) → yazım yeniden eski kovaya gider.
  Yeni kovadaki nesneler kilit süresince silinemez (beklenen); yeni token'ı iptal et → yazma biter.
  Canlı uygulama etkilenmez.
- Açık kalanlar: (1) kalp atışı servisi ertelendi (§3; risk kayıtlı); (2) yedek rolü `fabrika` süper kullanıcıdır; RLS'i
  atlar ama süper kullanıcı yetkisi taşır. Ayrı salt-okur yedek rolü önerilir, **ölçülmedi**; (3) KVKK m.9 hukuk
  görüşü (bölge kararı verildi, görüş bekleniyor); (4) ADR-0013 `fabrika_system` (ayrı onay); (5) **kapandı (17.12.2026,
  karar 1–2):** cron saat dilimi sunucu saatinde kalır; cron yolu ayrı kopyaya geçer (G2 kopya, G6 cron; uygulama
  bu adımlarda); (6) eski kovanın silme kararı (G9) **açık**; karar 6 gereği yeni kova doğrulanana kadar silinmez;
  (7) mevcut kovanın bölgesi ve saklama kuralı (karar 3) **henüz okunmadı**.

---

## 7. İzole prova (NG-579, 2026-12-16)

Kaynak: Postgres 16 + pgvector konteyneri (`ng579docs`), şema 127 public tablo, 96 RLS açık, 220 politika,
`graphile_worker` 5 tablo. Canlı rol modeli: süper kullanıcı `fabrika`; `fabrika_owner` sahip (süper kullanıcı değil,
BYPASSRLS, login yok); ACL `fabrika_app`'e. Yedek: `pg_dump --format=custom --no-owner` → age → yerel S3 uyumlu depo
(`cgr.dev/chainguard/minio`, test; gerçek R2 değil) → **gerçek `restore-drill-local.sh`** indirir, doğrular, geri yükler.
Test anahtarı yalnız prova içindir; patron anahtarı değildir. Ölçümler ve ham çıktılar NG-579 raporunda.
Betikte düzeltme öncesi (eski `restore-drill-local.sh`): `role "fabrika" does not exist` ile `pg_restore` düşüyor.

Bu provada gerçek R2 ve canlı kova kullanılmadı; canlı mevcut hat (§0) bu prova ile doğrulanmış sayılmaz.

---

## 8. Değişiklik notu (17.12.2026, NG-579 7. tur)

- Patron kararları 1–6 bu belgenin başına ve §0, §1.1, §2 (G8, G9), §5, §6 bölümlerine işlendi.
- `restore-drill-local.sh`: R2 yargı bölgesi sorusu eklendi (`eu` = AB uç noktası; boş = bölgesiz; başka değer hemen
  durur). Önceki sürüm her zaman AB uç noktasını kuruyordu; bölgesiz kovaya ulaşılamıyordu.
  Test: `tests/restore-drill-local.test.ts` (önce kırmızı: bölgesiz 1 test ve geçersiz değer 1 test düştü; sonra yeşil).
- `backup-to-r2.sh`: canlı `backup.env` biçimiyle (bölgesiz, yeni değişken yok) sahte aws ile koşan test eklendi
  (`tests/backup-to-r2.test.ts`); mevcut betikle ilk koşuda geçti (regresyon kilidi).
- Cron satırı (`30 1 * * *`) değişmedi; yalnız yorum satırları düzeltildi (`fonbridge-backup.cron`, `backup-to-r2.sh`,
  `docs/RELEASE_CHECKLIST.md` §4.1).

### 8. tur (17.12.2026, inceleme düzeltmeleri)

- `restore-drill-local.sh`: 0 satırlı yedek ve boş/eksik çekirdek tablo artık `FAIL` (§5 madde 5).
- `backup-to-r2.sh`: yerel temizlik yüklemeden sonraya alındı, R2'de karşılığı olmayan dosya silinmez, varsayılan kapalı (§2.5).
- `backup-env-setup.sh`: üzerine yazmadan önce 600 izinli kopya; `BACKUP_LOCAL_PRUNE='off'` yazar (§2.1).
- G6 somut komut, ön kontrol ve durma koşulu aldı (§2.4); RUNBOOK §8.1 ile çelişki giderildi.
