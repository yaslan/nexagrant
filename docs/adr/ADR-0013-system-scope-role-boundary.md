# ADR-0013 — Sistem kapsamına uygulama rolü dışında sınır (kimlik yazımı)

- **Durum:** KABUL — seçim **A** (K-591685, 10.12.2026: "Ayrı rol fabrika_system + ikinci havuz"). Uygulama (Faz 2) henüz yapılmadı; bkz. §6.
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
