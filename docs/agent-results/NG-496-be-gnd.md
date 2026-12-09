# NG-496 — avukat Q3 (tek kişilik dışa aktarma) ve Q4 (180 gün kalıcı silme)

**Ajan:** be-gnd (Backend Mühendisi) · **Kart:** TASK-MXDVFKGGRVYVN · **Sprint:** NG-S1-FAZ3-ORTAK · **Dal:** task/ng-496 (base 7aa83f45 = task/ng-56 HEAD)
**Platform beyanı:** Linux (WSL Ubuntu-24.04), Windows host'tan yönetildi. Platforma bağlı yol veya süreç kodu yok.
**Hüküm:** Q3 ve Q4 kodu ve testleri tamam; tam `pnpm gate` bu oturumda koşulmadı (push yasak, gate kilidi lider kuyruğunda). İnceleme ve PR henüz yok.

## Ne yapıldı

- **Q3 — tek kişilik dışa aktarma.** `GET /api/lead-contacts/{id}/contact-log/export` bir `LeadContact`'ın temas satırlarını verir. Yetki `can(role, 'client_pipeline_admin')` (TENANT_OWNER, TENANT_ADMIN). Her başarılı çağrı `AuditEvent` `lead_contact.contact_log_exported` yazar. Sorgu dizgisi okunmaz. Toplu dışa aktarma (`/api/contact-log/export` 403) korundu. Hesabı olmayan kişiye self-servis yol yok.
- **Q4 — 180 gün kalıcı silme.** Job `lead-contact-purge` (cron `5 4 * * *`) soft-delete'ten (`deletedAt`) `LEAD_CONTACT_PURGE_DAYS` gün (varsayılan 180, 1..3650) sonra `LeadContact` satırlarını siler; `ContactLog` FK cascade ile gider. `Deal.primaryContactId` silmeden önce null'lanır (FK NO ACTION). Kiracı başına `lead_contact.purged` denetim kaydı (yalnız sayılar). Hata kiracı başına `SystemAlert` yazar ve yeniden fırlatılır. İş idempotent.
- **Engel kaydı (NG-54) korunur.** "Bana yazmayın" kayıtları `AuditEvent` `email.unsubscribed` / `email.declined` satırlarıdır, `LeadContact`'a bağlı değildir. Canlı testte kanıtlandı.
- **Dokümanlar.** `docs/DATA_MODEL.md` §44 (ContactLog) altına tek kişilik dışa aktarma ve kalıcı silme maddeleri eklendi; silme maddesi güncellendi. `docs/adr/ADR-0010-tenant-export-and-deletion.md` satır 87 (ContactLog) export ve C sütunlarında güncellendi.

## Kararlar (seçtim, değiştirebilirsiniz)

1. Q3 rolü: mevcut `client_pipeline_admin` action'ı kullanıldı; yeni RBAC action eklenmedi.
2. Q4 purge kiracı bazlı: `LeadContact` RLS'li ve cross-tenant system-scope politikası yok (`prisma/rls.sql`), bu yüzden `prisma.tenant.findMany` + her kiracı için `withTenant`. `rls.sql`'e dokunulmadı.
3. Süre env'den: `z.string()` regex (`/^[1-9][0-9]{0,3}$/`), `leadContactRetentionDays()` tam sayı ve aralık dışı değerde `RangeError` fırlatır. String tutuldu çünkü `scripts/efatura-preflight.ts` env'i `Record<string,string>` olarak okuyor; number tipi typecheck'i kırdı.
4. Denetim: export için `lead_contact.contact_log_exported`, purge için `lead_contact.purged`.

## Kanıt (ham çıktı)

**Typecheck** (`pnpm typecheck`, son koşu):
```
$ tsc --noEmit
TC_EXIT=0
```

**Lint** (`pnpm lint`, son koşu): `LINT_EXIT=0`, `$ eslint` çıktısında hata yok.

**Hedefli testler** (son koşu, vitest):
```
 ✓ tests/lead-contact/single-export.test.ts (18 tests) 5ms
 ✓ tests/lead-contact/retention.test.ts (6 tests) 4ms
 ✓ tests/contact-log.live.test.ts (6 tests) 475ms
 ✓ tests/lead-contact/export-purge.live.test.ts (7 tests) 505ms
 ✓ tests/jobs-schedule.test.ts (17 tests) 38ms
 ✓ tests/where-guard-src.test.ts (3 tests) 2361ms
 ✓ tests/api/api-error-body-guard.test.ts (22 tests) 8180ms
 Test Files  7 passed (7)
      Tests  79 passed (79)
```

**Tam test takımı** (`pnpm test`, son koşu):
```
TEST_EXIT=0
 Test Files  749 passed | 4 skipped (753)
      Tests  10572 passed | 76 skipped (10648)
```

**RLS denetimleri:**
```
RLS_CHECK_EXIT=0
✅ SUCCESS: every one of them DISABLEs row level security in its own migration.
BYPASS_EXIT=0
✅ SUCCESS: no new tenant bypass. 0 call site(s) allowed with a recorded reason, 77 on the sanctioned cross-tenant path, 0 still owed.
```

**Canlı DB:** izole DB `fabrika_test_ng496` (docker `ng496-pg`, 127.0.0.1:5596). `export-purge.live.test.ts` 7/7 geçti. Q3: MEMBER 403 ve RUN metni yok; owner 200, 2 satır, komşu satır yok, audit actorId = owner ve count 2; başka kiracı 404; `a,b` 400; sorgu dizgisiyle genişleme yok. Q4: 181 gün önce gizlenen silinir ve ContactLog 0; 179 gün kalır ve ContactLog 1; görünür kişi kalır; Deal kalır, primaryContactId null; `email.unsubscribed` denetim kaydı kalır; ikinci koşuda `lead_contact.purged` sayısı değişmez.

**Eksik kanıt (dürüst beyan):** Kırmızı-yeşil (fail→fix→pass) kaydı tutulmadı; kod testlerden önce yazıldı. Bu yüzden yalnızca yeşil koşular var. Tam `pnpm gate` bu oturumda koşulmadı. Yalnızca hedefli testler, typecheck, lint, tam vitest ve iki RLS denetimi koşuldu. Gate kilidi lider kuyruğunda.

## Değişen dosyalar

- Yeni: `src/lib/lead-contact/retention.ts`, `src/lib/lead-contact/single-export.ts`, `src/lib/jobs/tasks/lead-contact-purge.ts`, `src/app/api/lead-contacts/[id]/contact-log/export/route.ts`, `tests/lead-contact/retention.test.ts`, `tests/lead-contact/single-export.test.ts`, `tests/lead-contact/export-purge.live.test.ts`
- Değişen: `src/lib/env.ts` (LEAD_CONTACT_PURGE_DAYS), `src/lib/jobs/schedule.ts` (cron girdisi), `src/lib/jobs/tasks/index.ts` (kayıt), `tests/jobs-schedule.test.ts` (cron tablosu), `tests/where-guard-src.test.ts` (retention.ts için açıklamalı KNOWN girdileri), `docs/DATA_MODEL.md`, `docs/adr/ADR-0010-tenant-export-and-deletion.md`
- Commit'e girmeyen: `.env` (gitignore'lu: `.env*`), worktree'deki `.env` yalnız izole DB'ye işaret eder.

## Riskler

1. **Birleştirme kopyasının temas geçmişi kaybolur.** `src/modules/m18/server/merge-leads.ts` soft-delete ettiği kopyanın `ContactLog` satırlarını kazanan kişiye yeniden bağlamıyor. Bu satırlar 180 gün sonra kopyanın kalıcı silinmesiyle gider. Bu bir veri kaybıdır ve NG-496 kapsamında düzeltilmedi.
2. **`doNotContact` satırı silinince yeniden içe aktarma riski.** `LeadContact` kalıcı silinince "bana yazmayın" bilgisi de (kişiye bağlıysa) gider; aynı kişi yeniden içe aktarılırsa tekrar aranabilir. E-posta engel kaydı (`AuditEvent`) etkilenmez; yalnız `LeadContact` üzerindeki alan riskli.
3. **Kalıcı silme geri alınamaz.** Cascade sonrası satır yoktur. Süre yapılandırılabilir ama silme yolunda yedek yok.

## Açık sorular

- Merge edilen kopyanın `ContactLog` satırları kazanan kişiye taşınmalı mı, yoksa silinmeli mi? (avukat / ürün)
- `doNotContact` kişi silinince de korunmalı mı? Korunacaksa bu ayrı bir `AuditEvent` ya da tabloya mı yazılmalı? (avukat)
- `docs/DATA_MODEL.md` §43 kartta "ContactLog" diye yazılmıştı; §43 CordisProject, ContactLog §44. Güncelleme §44'e yapıldı.

## Sonraki adım

1. Lider gate kuyruğu: tam `pnpm gate` (bu dalda, izole DB ile). Push yalnız lider onayıyla yapılır.
2. Lider incelemesi ve PR `dev`'e (kart DoD'sinin "İnceleme ONAY" ve "PR dev'e" maddeleri bu aşamada işaretlenmez).
3. Açık risk 1 ve 2 için avukat / ürün kararı.
