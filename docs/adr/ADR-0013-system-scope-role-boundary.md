# ADR-0013 — Sistem kapsamına uygulama rolü dışında sınır (kimlik yazımı)

- **Durum:** KABUL — **A + C** (patron onayı; kesin karar §8). Seçenek A (`fabrika_system` rolü + ikinci havuz) kodda hazır, canlıya uygulanmadı; seçenek C (`identity_create_user`) uygulandı. Canlı rol/env geçişi ayrı onay ister (§8).
- **Tarih:** 2026-12-10
- **Kart:** TASK-MXHAGHJP529HM (NG-529, NG-126 takibi)
- **Numara notu:** Kart bu taslağı ADR-0009 olarak istedi. `docs/adr/ADR-0009-signed-system-scope.md` zaten var ve "UYGULANDI" durumunda; o ADR'ın §4 "Hâlâ açık" (c) maddesi bu taslağın konusu. Çakışmamak için bu taslak **ADR-0013** numarası ile açıldı. Karar verilince ADR-0009 §4 buna işaret edecek.
- **İlgili:** ADR-0009 §2 (c) ve §4; NG-126 (`tests/identity-write-guard.live.test.ts`, `identity_write_guard`); `prisma/rls.sql` (`enter_system_scope`, `system_scope_sealed`, `fabrika_private.system_scope_key`).

## 1. Bağlam

NG-126, kimlik tablolarına (`User`, `Account`) yalnız mühürlü sistem kapsamından yazılmasını sağladı. Ancak bu sınır uygulama rolünün kendi içindedir:

- `fabrika_app` `enter_system_scope(purpose)` fonksiyonunu çağırabilir. Fonksiyon SECURITY DEFINER olduğu için sahibin anahtarıyla mühür üretir ve `app.system_scope` bayrağını açar.
- Bu yüzden `fabrika_app` adına kendi SQL'ini çalıştırabilen bir saldırgan (SQL enjeksiyonu) kimlik tablolarına yazabilir. Mühür bu saldırıyı durdurmaz; saldırgan mühürü aynı rolle üretir.
- Ölçüm: `enter_system_scope('subject-scoped')` aynı oturumdan çağrılınca `identity_write_guard` kabul eder (NG-126 kontrol testi). Yani sorun dokümantasyon değil, bağlantı yetkisi düzeyinde.

Kısıt: Veritabanı içi her mekanizma (fonksiyon, GUC, tablo, imza) aynı roldeki bir SQL yazıcısına açıktır. Bu yüzden "uygulama rolünün üretemeyeceği bir sır" yalnız sırrın veritabanı dışında tutulmasıyla ya da başka bir rol/bağlantıyla sağlanabilir.

## 2. Seçenekler (1-3-1)

| | Seçenek | Enjeksiyona karşı | Maliyet | Yan etki |
|---|---|---|---|---|
| A | **Ayrı DB rolü `fabrika_system`.** `system_scope` ve kimlik yazım politikaları yalnız bu role açılır. Sistem işleri (`withSystemScope` çağrıları, 35 yer) ikinci bağlantı havuzundan gider. | **Gerçek sınır.** `fabrika_app` bu role SET ROLE yapamaz; politika role bakar. | İkinci havuz (bağlantı sayısı artar), yeni `DATABASE_URL_SYSTEM` sırrı, deploy adımı. | `withSystemScope` gövdesi değişir, çağıranlar değişmez. ADR-0009 §2(c) ile uyumlu. |
| B | **Sırrı DB dışına taşımak.** Mühür anahtarı uygulama ortamında (KMS ya da env) tutulur; `enter_system_scope(purpose, sig)` her çağrıda imzayı ister. | Kısmen: saldırgan sırrı DB'den okuyamaz, ama imza SQL metninde geçer; `pg_stat_statements`/günlüklerde görünebilir. | Anahtar yönetimi, her çağrıda imza hesabı. | Mevcut `fabrika_private` sırrı kaldırılır; `db:rls` davranışı değişir. |
| C | **Kabul + tespit.** Sınırı belgele (ADR-0009 §4 kalır), `rls:verify`'a enjeksiyon modeli testi ekle, yalnız `enter_system_scope` çağrılarını denetim izine yaz. | Yok (önleme değil, tespit). | Düşük. | Açık risk kalır. |

**Öneri: A.** Açığı kapatan tek seçenek; ADR-0009'un kendi "sert sınır" notunu karşılar. B, A'nın ikinci havuzunu istemediğinde bir ara çözümdür ama sırrın günlüklerde sızma riskini taşır. C yalnız kısa vadede kabul edilebilir.

**Varsayılan (karar gelene kadar):** Hiçbir şey uygulanmaz; mevcut durum (ADR-0009 §4) geçerlidir. Ö-1 ve Ö-2 bu kararı beklemez.

## 3. Uygulama planı (yalnız A seçilirse)

1. `pnpm db:rls-role` içinde `fabrika_system` (NOLOGIN, NOBYPASSRLS) rolü; `fabrika_app` üyeliği yok.
2. `prisma/rls.sql`: `system_scope_open` ve kimlik yazım politikası `current_user = 'fabrika_system'` (ya da rol üyeliği) koşulunu ister; `enter_system_scope` bu rol dışından çağrılınca hata verir.
3. `src/lib/system-scope.ts` ikinci havuzu (`DATABASE_URL_SYSTEM`) kullanır; çağıran imzaları değişmez. Yeni anahtar `src/lib/env.ts` üzerinden okunur (`process.env` doğrudan değil).
4. Geçiş: önce `fabrika_system` rolü ve iki havuz, sonra politika sıkılaştırması (tek adımda değil). `rls:verify` her iki yolda da ölçer.
5. Canlı: `DATABASE_URL_SYSTEM` sırrı, `docs/RELEASE_CHECKLIST.md` §2.1'e eklenir.

## 4. Doğrulama planı (uygulama kararından sonra)

- Enjeksiyon modeli: `fabrika_app` bağlantısında `enter_system_scope('subject-scoped')` ve `SET ROLE fabrika_system` denemeleri reddedilir; `User` UPDATE'i 0 satır/RLS hatası.
- Mutasyon: rol koşulu kaldırılınca `rls:verify` exit 1.
- Pozitif kontrol: `withSystemScope` çağrıları ikinci havuzdan yazar (`tests/identity-write-guard.live.test.ts` yeşil kalır).

## 5. Açık sorular (karar_sor ile sorulur)

- Ana seçim: A / B / C (öneri A).
- A seçilirse ikinci bağlantı havuzunun bağlantı sınırı (öneri: sistem havuzu en fazla 5 bağlantı).

## 6. Karar sonrası: Faz 2 durumu ve açık tasarım noktası

- **Yapıldı:** Seçim A kaydedildi (K-591685 cevaplı, karar_anladim onaylı). Faz 1 (Ö-1 yardımcısı + mutasyon kanıtı, Ö-2 notu) ayrı commit'te.
- **Yapılmadı (Faz 2):** `fabrika_system` rolü, ikinci havuz (`DATABASE_URL_SYSTEM`), `identity_write_guard`/`system_scope_open` rol koşulu, enjeksiyon modeli testleri. Bunlar canlı DB gate'i (izole Postgres) ile doğrulanacak; bu turda koşulmadı.
- **Açık tasarım noktası (karar gerekmez, tasarımla çözülür):** `withSystemScopeIn(tx, ...)` bugün bir tenant transaction'ının İÇİNDE çalışır ve atomiklik sağlar. İkinci havuzda bu, ayrı bir bağlantı/transaction demektir: sistem yazımı tenant yazımından bağımsız commit olur. Önerim: `withSystemScopeIn` kullanan çağrılar ya ikinci havuzda kendi transaction'ını açar ya da tenant yazımından önce/sonra ayrı adım olur; her çağrı noktası tek tek gözden geçirilir. Bu, Faz 2'nin en büyük iş kalemi.
- **Çağrı sayısı:** `withSystemScope` çağrı noktası ~35 (`scripts/tenant-bypass-baseline.json` kayıtlı); değişen tek dosya beklenen `src/lib/system-scope.ts` + `prisma/rls.sql` + rol kurulumu, ama `withSystemScopeIn` çağrıları tek tek incelenmeli.

## 8. Kesinleşmiş karar: A + C (NG-529 crw5 düzeltmeleri)

**Karar:** A ve C birlikte kabul edildi. Bu, REVIEW-NG529-crw5 Ö-2 bulgusunu kapatır (önceki başlık yalnız A diyordu, kod C'yi de uyguluyordu).

| Seçenek | Durum | Kodda | Canlıda |
|---|---|---|---|
| A — `fabrika_system` rolü + ikinci havuz (`DATABASE_URL_SYSTEM`) | KABUL | hazır (`prisma/rls-system-role.sql`, `systemDbClient`) | **uygulanmadı** |
| B — sırrı DB dışına taşıma | REDDEDİLDİ (geçici kapalı kalmadı) | yok | yok |
| C — `identity_create_user` (SECURITY DEFINER, tek INSERT, doğrulamalı) | KABUL | uygulandı (`createIdentityUserIn`, 3 kayıt yolu) | **uygulanmadı** |

**Canlı geçiş için ayrı onay gerekir** (bu karar bunu vermez): `fabrika_system` rolünün oluşturulması, `DATABASE_URL_SYSTEM` sırrının eklenmesi, `pnpm db:rls` ile `enter_system_scope` kapatılması ve `identity_create_user` sahipliğinin `fabrika_system`'e geçirilmesi. Canlı `RELEASE_CHECKLIST.md` §2.1 ve §3.1 adımları bu onaydan sonra koşulur.

**C'nin kalan sınırı:** `emailVerified` değerini enjekte edilmiş bir uygulama oturumu şimdi-zamanı (`now()`) olarak damgalayabilir (Ö-1 pencere kontrolü 1970 / 2100 / dünkü tarihleri eler, anlık tarihi eleyemez). Bunu kapatmak, doğrulanmış işaretin güvenilir bir sağlayıcı adımından gelmesini gerektirir; ürün kartı olarak açık.

## 7. Ek (NG-529 faz 2b): seçenek C — `identity_create_user` ve enjeksiyon modeli

**Karar:** Seçenek B (kapalı, geçici) yerine seçenek C uygulandı. Üç kayıt yazımı (credentials kaydı, davet kabulü, kodlu OAuth kaydı) `withSystemScopeIn` yerine `createIdentityUserIn(tx, …)` ile geçer; bu da `public.identity_create_user(p_email, p_name, p_image, p_email_verified, p_locale)` fonksiyonunu **aynı kiracı işleminin içinde** çağırır. Yalnız bu üç yol değişti; diğer ~84 `withSystemScope` çağrısı değişmedi.

**Fonksiyonun sınırı (`prisma/rls.sql`):**
- Sahip `fabrika_system` (mühür üretebilen tek rol); `SECURITY DEFINER`; `SET search_path = pg_catalog, public` sabit. `REVOKE ALL … FROM PUBLIC`, `EXECUTE` yalnız `fabrika_app`'e.
- Tek işlem: `"User"` tablosuna **tek** satır INSERT. Güncelleme, bağlama (Account), yönetici bayrağı, kiracı üyeliği yok. Çağrıya `isPlatformAdmin` ya da herhangi bir yetki parametresi **eklenmedi**; imza testle sabitlendi.
- Girdi doğrulaması: e-posta NULL değil, 3–254 karakter, `^[^[:space:]@]+@[^[:space:]@]+\.[^[:space:]@]+$`; ad ≤200 karakter ve kontrol karakteri yok; görsel ≤2048 ve `^https://[^[:space:]]+$`; dil `tr`/`en` ya da NULL.
- Mühür yalnız bu çağrının içinde açılır (`subject-scoped`); çağrıdan önceki üç ayar (`app.system_scope`, `app.system_scope_purpose`, `app.system_scope_token`) geri yüklenir. Çağrı dönünce aynı işlemde kalan sonraki kimlik yazımı `identity_write_guard` tarafından reddedilir (test: "the seal does not outlive the call").

**Enjeksiyon modeli (fabrika_app'in bu fonksiyonla yapabildikleri):**
- Yapabildiği: geçerli bir e-posta ile **yeni** bir kullanıcı satırı oluşturmak (e-posta sahiplenme / "squatting" riski). Bu, eski `authorize` / davet akışlarının zaten yaptığı işin dar bir alt kümesidir ve kiracı verisine dokunmaz.
- Yapamadığı: mevcut bir kullanıcıyı güncellemek, hesap bağlamak (Account), yönetici yapmak, kiracı üyeliği/rolü yazmak; `enter_system_scope` ve `system_scope_seal` çağırmak (EXECUTE yok, canlı testle doğrulandı); `fabrika_private.system_scope_key` okumak (permission denied).
- Kalan risk: squatting. **Kabul edilmiş risk DEĞİL** (patron kararı, 19.12.2026, NG-565 madde 4): kullanıcı satırı e-posta doğrulanmadan yaratılmaz. **NG-587 ile uygulamanın kendi kayıt yollarında kapandı (§9); enjeksiyon yolu açık kalır** ve `rls:bypass-check` CHECK D ile izlenir (her `createIdentityUserIn` çağrısı, takma ad, çağrı dışı kullanım ve `identity_create_user` SQL'i baseline'da, NG-565; tarama sınırları DATA_MODEL §46'da).

**Doğrulama:** `tests/identity-create-user.live.test.ts` (15 durum: geçerli kayıt, 10 geçersiz girdi reddi, mühür sızıntısı yok, sahip/SECURITY DEFINER/search_path/EXECUTE ACL, imza, seal ve anahtar erişimi reddi). Mutasyon: görsel kontrolü kaldırınca iki durum kırmızı, geri alınınca yeşil. Enjeksiyon testi 6/6 korundu (`tests/system-role-injection.live.test.ts`).

**Açık konu:** `fabrika_system` sahipliği yalnız `db:rls` koşan rolün `ALTER FUNCTION … OWNER TO fabrika_system` yetkisi varsa geçer (RELEASE_CHECKLIST §3.1 adım 4'e not eklendi).

## 9. Ek (NG-587, 25.12.2026): kullanıcı satırı ancak e-posta doğrulandıktan sonra

**Karar (patron, 19.12.2026 ve 25.12.2026):** Kullanıcı satırı e-posta doğrulanmadan oluşmaz. Üretimde tek giriş Google olduğu için (ADR-0006) kanıt Google'ın `email_verified` beyanıdır. Bekleyen kayıt tablosu ve doğrulama e-postası **eklenmedi**; e-posta ya da şifreyle kayıt açılırsa bu karar yeniden ele alınır.

| Yol | Kanıt |
|---|---|
| Davetle Google kaydı | Google doğrulaması + adres davetle aynı (önceden de vardı) |
| Ajans koduyla Google kaydı | Google doğrulaması (**yeni**) |
| Düz Google kaydı | Google doğrulaması (**yeni**) |
| Demo girişi | yok; üretimde açılamaz (`src/lib/demo-login.ts`) |
| `create-superadmin.ts`, `beta-onboarding.ts` | yok; operatör istisnası (patron, 25.12.2026). Kişi satıra yalnız doğrulanmış Google girişiyle bağlanır |

Seed betikleri (`prisma/seed*.ts`, `scripts/seed-*`) ve `scripts/m17-calibrate.ts` test verisi için kanıtsız satır yazar; kayıt yolu değildir.

**İki kontrol:** `decideOAuthSignIn` reddeder (`/kayit?error=signup_email_unverified`, ajans kodu harcanmaz). Adaptörün `createUser`'ı yazmadan önce yeniden bakar; `signIn` kararının bıraktığı kanıt yoksa hata verir, satır yazmaz. Davetli ve kodlu kaydı yazan iki fonksiyon aynı kanıtı kendileri de ister (`assertProviderVerified`). `createIdentityUserIn` zorunlu `evidence` alanı alır.

**Kapanmayan:** `fabrika_app` oturumuna SQL enjekte eden biri `identity_create_user`'ı doğrudan çağırıp geçerli biçimli bir adresle satır açabilir ve `now()` damgası atabilir. Fonksiyon kanıtı doğrulayamaz.
