---
sözleşme: 3
görev: TASK-MW2SU9BGZVSWN
kod: NG-54
ajan: be-gnd
motor: claude
tip: diğer
okur: ekip
hüküm: Bitti: S5 (kiracılar arası 14 gün), S6 (süresiz HMAC engel listesi) ve S7 (5 zorunlu öğe) kodda; 14 gün testi fail→pass, ham SELECT'te düz metin 0, lint/typecheck/test/rls:verify temiz; commit d2330826 task/ng-54'te, push YOK.
platform: Linux/WSL (Ubuntu 24.04, izole docker pg 127.0.0.1:5554/fabrika_test_ng54) doğrulandı. mac koşulmadı (makine yok; kod platformdan bağımsız TS/SQL). Hostinger/canlı bu turun dışında (lider kararı).
sürüm: 1
tarih: 2026-12-08T10:50:01.450Z
---

# NG-54 — İlk mesaj yasal veri kuralları (avukat S5/S6/S7)

Hüküm: Bitti — S5/S6/S7 kuralları kodda, kanıtlı; commit d2330826 (task/ng-54), PUSH YOK.
Tip: feature (backend, migration + RLS + i18n)
Platform: Linux/WSL doğrulandı (izole docker pg `fabrika_test_ng54` @127.0.0.1:5554). mac koşulmadı (makine yok, kod platformdan bağımsız). Hostinger/canlı bu turun dışında.

## Ne yapıldı
- **S5 — 14 gün, kişi başına, kiracılar arası.** Yeni `FirstContact` tablosu (kiracı tablosu: ENABLE+FORCE+`tenant_isolation`, türetilmiş `system_scope`). `fabrika_app` bu tabloda yalnız SELECT/INSERT yapabilir; silinen bir satır süreyi açardı. `src/lib/email/first-contact-store.ts`:
  - `claimFirstContact` / `checkFirstContact` tek bir `withSystemScope('subject-scoped')` işleminde çalışır ve `pg_advisory_xact_lock` ile kişi başına sıraya girer. Aynı anda iki kiracı denerse yalnız biri kazanır (canlı testte ölçüldü).
  - Yanıt yalnız `ok | blocked | wait | not-configured`. Öteki kiracının id'si ya da tarihi dönmez.
  - Süre `PlatformSetting.first_contact_cooldown_days` = 14 değerinden okunur (migration ekler, operatör değiştirebilir, geçerli aralık 1..365).
  - Aynı kiracının gün 5/10/14 takipleri durdurulmaz.
  - Saf kural `crossTenantCooldownActive` (`src/lib/email/first-contact.ts`).
- **S6 — süresiz, sistem geneli "bana yazmayın".**
  - Kiracısız `ContactBlock` tablosu: `SYSTEM_WIDE` + `SYSTEM_SCOPE_POLICY`, PK `subjectHash`.
  - `subjectHash` = HMAC-SHA256(normalize adres), anahtar `CONTACT_SUBJECT_HASH_KEY` (`src/lib/env.ts`, en az 32 karakter, AUTH_SECRET'a düşmez). Düz adres hiçbir yerde saklanmaz.
  - `LeadContact`'a FK yok, bu yüzden 6 aylık temizlik engeli silmez.
  - NG-42 yeniden yazılmadı, eklemeli değişti: token'a isteğe bağlı `b` (HMAC) alanı geldi, `withOptOut` `subjectHashKey` alıyor, `recordOptOut` aynı işlemde `ContactBlock`'a yazıyor. Eski token'lar geçerli; eski AuditEvent kayıtları da `isEmailOptedOut` ile `blocked` sayılıyor.
  - Davet rotası anahtarı geçiriyor.
  - `blockContact` ve `unblockContactBySubject` hazır.
- **S7 — 5 zorunlu öğe.** `src/lib/email/first-message.ts` → `prepareFirstMessage`:
  - Önce `withOptOut` ile ret bağlantısı eklenir.
  - Sonra kontrol edilen alanlar: gönderen kurum, gönderen kişi, veri kaynağı, amaç, gizlilik politikası bağlantısı (gövdede de olmalı) ve tek tık ret (`List-Unsubscribe`).
  - Eksik varsa mesaj dönmez, yani kaydedilemez ve gönderilemez.
  - Alan adları ve ret nedenleri TR+EN `FirstContact.*` altında. Hukuki metin yazılmadı.
- **Kapalı başarısız.** Anahtar ya da ayar yoksa sonuç `not-configured` olur ve ilk mesaj gitmez.
- **Seçimler (seçtim, değiştirebilirsin):**
  - Gönderim sonradan başarısız olsa da defter satırı kalır (S5'in temkinli yanı).
  - Süre en çok 365 gün.
  - HMAC etiketi `fonbridge:contact-subject:v1`.
- **NG-56 `ContactLog` ŞART DEĞİL.** O tablo kiracı içi elle tutulan not. Ne e-posta hash'i ne de ilk mesaj bayrağı var; kiracılar arası kullanılırsa düz adres paylaşılırdı. Bu yüzden ayrı defter tablosu açıldı.

## Kanıt (ham çıktı)
**14 gün birim testi fail→pass.** Önce `crossTenantCooldownActive` geçici olarak `return false` yapıldı, sonra geri alındı:
```
===== FAIL (stub) =====
FAIL first-contact.test.ts > crossTenantCooldownActive > follows the configured length, not a fixed 14
AssertionError: expected false to be true
 Tests  5 failed | 1 passed | 26 skipped (32)
===== PASS (gerçek kural) =====
 ✓ src/lib/email/__tests__/first-contact.test.ts (32 tests)
 Tests  32 passed (32)
```
**Gerçek kodla yazım, ardından canlı DB'den ham SELECT** (`docker exec ng54-pg psql`):
```
A claim : {"ok":true}
B claim : {"ok":false,"reason":"wait"}
block   : true
A blok  : {"ok":false,"reason":"blocked"}
 subjectHash                                                      | source | createdAt
 8aa65d78dceb97bd0841c61de045c84e4a1dcb00fb71241e2bba731368cd9b55 | manual | 2026-12-08 10:42:36.255
 tenantId                  | subjectHash                                                      | sentAt
 cmxeklnhh000060fsqnr7og0k | dcb6603042aa8a3957f1d6d1495799911cbe7bd799816dab8481b9f642dabc40 | 2026-12-08 10:42:36.221
 adres_iceren_satir  (ILIKE '%@%' / ayse / kanit / blok)
                  0
```
**Canlı test** `tests/first-contact.live.test.ts`, gerçek `fabrika_app` rolüyle (NOBYPASSRLS): 9/9 ✓. Kapsadığı durumlar:
- B'nin `wait` alması, A'nın takibinin serbest kalması, sürenin A'nın son mesajından itibaren işlemesi;
- eşzamanlı iki claim'den yalnız birinin kazanması;
- engelin iki kiracıyı da durdurması ve kaldırılması;
- NG-42 one-click'in `ContactBlock` yazması;
- iki tabloda da adresin bulunmaması;
- kapsam dışında `ContactBlock` 0 satır ve INSERT'in reddedilmesi;
- kiracının yalnız kendi defterini görmesi, DELETE'te `permission denied`.

**Migration idempotent.** `pnpm db:setup` iki kez koştu, ikisinde de `exit=0`, `[104/104] add-first-contact-rules.sql`. Ardından şunlar doğrulandı:
- RLS: ContactBlock t/f, FirstContact t/t.
- Politikalar: ContactBlock `system_scope`; FirstContact `system_scope` + `tenant_isolation`.
- Yetkiler (`fabrika_app`): ContactBlock DELETE, INSERT, SELECT; FirstContact INSERT, SELECT.

**Kapılar:**
```
pnpm lint exit=0 · pnpm typecheck exit=0 · pnpm i18n:check exit=0 · pnpm rls:check exit=0
pnpm rls:bypass-check exit=0 · pnpm rls:verify --require-db exit=0
  ✓ ContactBlock: sistem kapsamı dışında okuma 0 satır · INSERT reddedildi · subject-scoped içinde 2/2
pnpm test exit=0 → Test Files 744 passed | 4 skipped (748) · Tests 10554 passed | 76 skipped
```
İlk tam koşuda 4 kırmızı vardı:
- 2'si where-guard bulgusuydu, benim `deleteMany`'lerim. `requireActionId`/`requireId` ile düzeltildi.
- 2'si DB adının `ng54` olmasındandı (testler `fabrika_test_ng<no>` istiyor). DB `fabrika_test_ng54` adına taşındı.

Yukarıdaki koşu düzeltme sonrasıdır.

## Değişen dosyalar (commit d2330826, 24 dosya, +954/−13)
- Yeni: `prisma/migrations/add-first-contact-rules.sql` + `.down.sql`, `src/lib/email/first-contact.ts`, `first-contact-store.ts`, `contact-block.ts`, `first-message.ts`, `src/lib/email/__tests__/first-contact.test.ts`, `tests/first-contact.live.test.ts`
- Değişen: `prisma/schema.prisma`, `prisma/rls.sql`, `prisma/rls-app-role.sql`, `prisma/migrations/apply-order.txt`, `scripts/rls-models.ts`, `scripts/check-rls-live.ts` (ContactBlock ölçümü), `scripts/tenant-bypass-baseline.json` (+3 subject-scoped), `src/lib/env.ts`, `.env.example`, `src/lib/email/opt-out.ts`, `opt-out-store.ts`, `src/app/api/invitations/route.ts`, `messages/tr.json`, `messages/en.json`, `docs/DATA_MODEL.md` §44, `tests/rls-coverage.test.ts`

## Riskler
- **`CONTACT_SUBJECT_HASH_KEY` asla döndürülmemeli.** Dönerse eski engeller ve 14 günlük kayıtlar eşleşmez. Canlıda bu anahtar set edilmezse ilk mesaj `not-configured` döner ve gönderim kapalı kalır (bilinçli).
- **NG-42 AuditEvent opt-out hedefi hâlâ anahtarsız SHA-256** ve sözlükle geri çevrilebilir. Avukatın S6 teknik notu bu kayıt için de geçerli; takip işi gerekiyor.
- **`ContactBlock` DB amacına göre daraltılmadı.** Her mühürlü system_scope amacı (ör. tenant-discovery) tabloyu görebilir; içerik yalnız HMAC. İstenirse `system_scope_open` içinde `subject-scoped`/`platform-admin`/`cross-tenant-job` ile sınırlanabilir.
- **down.sql kayıplı:** engel listesini ve defteri siler. Önce `ContactBlock` dışa aktarılmalı.

## Açık sorular
- Yok. Teknik seçimleri ben yaptım: 365 gün üst sınırı, başarısız gönderimde satırın kalması, `ContactBlock` amaç daraltmasının yapılmaması. Hepsi değiştirilebilir.

## Sonraki adım
1. "Engeli kaldır" için imzalı bağlantı rotası. Kişinin adresine gider, `unblockContactBySubject` çağırır.
2. NG-97 gönderim yolu, SMTP'den hemen önce `prepareFirstMessage` ve `claimFirstContact`'ı çağırmalı.
3. AuditEvent opt-out hash'ini HMAC'e taşımak.
4. Canlıya `CONTACT_SUBJECT_HASH_KEY` set etmek; ardından Hostinger kanıtı.
5. Lider push'u: worktree `~/alan/FONBRIDGE-ng54`, izole DB konteyneri `ng54-pg` (5554) ayakta. İş bitince `docker rm -f ng54-pg`.
