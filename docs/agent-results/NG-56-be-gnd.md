# NG-56 — İletişim kaydı (`ContactLog`), kişi verisi kuralı, toplu dışa aktarım yasağı

**Ajan:** be-gnd (Backend Engineer) · **İş:** st1 · **Kart:** TASK-MW2SUGFWUOUHK · **Dal:** `task/ng-56` · **Taban:** `origin/dev` (d61325a6)
**Hüküm:** Kapsam tamamlandı ve yerelde doğrulandı. Push yapılmadı (lider talimatı). Canlı/prod DB'ye dokunulmadı.

## Ne yapıldı

- **(a) Tablo + servis:** `ContactLog` tablosu (tenantId zorunlu, composite FK'ler, RLS `ENABLE + FORCE` + `tenant_isolation`). Migration additive ve idempotent. Elle kayıt servisi `recordContactLog(scope, input)` ve Zod şeması `ContactLogInputSchema` (`src/lib/contact-log/records.ts`).
- **(b) "Başvur" kararı öncesi kişi verisi yok:** `leadContactId` verilen kayıt, aynı fırsat için `DecisionLog.kind = APPLY` kaydı yoksa `NOT_APPLIED` ile reddedilir. Fırsat `WITHDRAWN` ise de reddedilir (`canProcessPersonData`). Kişi kaydı sorgusu, karar kontrolünden sonra çalışır. Kişi kaydı, kişi verisi taşıyan özet (e-posta/telefon) içeriyorsa `CONTACT_DETAILS_IN_SUMMARY` ile reddedilir (`maskContact` ile karşılaştırma).
- **(c) Toplu dışa aktarım yasağı:** `GET /api/contact-log/export` her istekte `403 {"error":"bulk_contact_export_refused"}` döner, `Cache-Control: no-store`. Satır, sayı veya kimlik dönmez (`src/app/api/contact-log/export/route.ts`, `src/lib/contact-log/export-guard.ts`).
- **Dokümantasyon:** `docs/DATA_MODEL.md` §43 (yeni bölüm), `docs/adr/ADR-0010-tenant-export-and-deletion.md` (ContactLog satırı: D / E / C sınıflandırması).
- **Kapsam dışı (bilerek yapılmadı):** outreach bağlantısı, NG-19/NG-53 avukat kapısı. Kullanıcı arayüzü ve `can()` yetki bağlaması da yok; yalnızca servis fonksiyonu var.

## Kanıt (ham çıktı)

### Migration: iki kez koşma + doğrulama

Komut: `docker exec` ile `prisma/migrations/add-contact-log.sql` iki kez uygulandı (`ON_ERROR_STOP=1`). Betik: `C:\Users\aslan\AppData\Local\Temp\claude\s\257460987403\scratchpad\ng56-migrate-verify.sh`

```
== counts before (DecisionLog | Opportunity | LeadContact)
0|5|1
== ContactLog exists before run 1? t
== run 1
NOTICE:  relation "ContactLog" already exists, skipping
NOTICE:  relation "ContactLog_tenantId_opportunityId_contactedAt_idx" already exists, skipping
NOTICE:  relation "ContactLog_tenantId_leadContactId_idx" already exists, skipping
NOTICE:  relation "ContactLog_createdById_idx" already exists, skipping
rc=0
== run 2 (idempotency)
(aynı NOTICE satırları)
rc=0
== verify table + RLS
ContactLog|t|t
tenant_isolation|ALL|("tenantId" = current_setting('app.tenant_id'::text, true))
system_scope|ALL|( SELECT system_scope_open('"ContactLog"'::regclass) AS system_scope_open)
== verify foreign keys
ContactLog_createdById_fkey|FOREIGN KEY ("createdById") REFERENCES "User"(id) ON UPDATE CASCADE ON DELETE SET NULL
ContactLog_leadContactId_tenantId_fkey|FOREIGN KEY ("leadContactId", "tenantId") REFERENCES "LeadContact"(id, "tenantId") ON UPDATE CASCADE ON DELETE CASCADE
ContactLog_opportunityId_tenantId_fkey|FOREIGN KEY ("opportunityId", "tenantId") REFERENCES "Opportunity"(id, "tenantId") ON UPDATE CASCADE ON DELETE CASCADE
ContactLog_tenantId_fkey|FOREIGN KEY ("tenantId") REFERENCES "Tenant"(id) ON UPDATE CASCADE ON DELETE CASCADE
== verify enum
EMAIL / PHONE / MEETING / OTHER
== counts after (DecisionLog | Opportunity | LeadContact)
0|5|1
```

Not: "before" sayımı zaten bir önceki koşudan kalan `ContactLog` tablosunu gösteriyor (`exists before run 1? t`); yani iki koşu da "zaten var" yolunu test etti. Sıfırdan kurulum yolu `pnpm db:setup` ile ayrıca koştu (önceki oturumda `db-setup: done`). Sayımlar değişmedi.

### Lint, typecheck, rls:check

```
LINT_RC=0
TC_RC=0
RLS_RC=0
$ tsx scripts/check-rls.ts
Found 76 tenant-scoped models requiring RLS policies: ... ContactLog ...
✅ SUCCESS: All 76 tenant-scoped models have RLS policies registered.
CHECK 4b — 45 tenant-scoped tables are created by migrations.
✅ SUCCESS: every one of them carries ENABLE + FORCE + tenant_isolation in its own migration.
CHECK 4c — 11 policy-less tables are created by migrations: ...
✅ SUCCESS: every one of them DISABLEs row level security in its own migration.
```

### Testler

Tam koşu (`pnpm test`, log: `/home/aslan/ng56-test2.log`):

```
Test Files  2 failed | 728 passed | 4 skipped (734)
Tests  10272 passed | 126 skipped (10398)
FAIL  tests/decision-log.live.test.ts
FAIL  tests/invitation-accept.live.test.ts
  PrismaClientKnownRequestError ... Code: `53300`. Message: `remaining connection slots are reserved for roles with the SUPERUSER attribute`
```

Bu iki dosya, testlerin kendisi değil veritabanı bağlantı havuzu tükenmesi nedeniyle düştü (assertion yok, `53300`). Aynı iki dosya tek başına koşuldu:

```
Test Files  2 passed (2)
Tests  50 passed (50)
```

Ayrıca `tests/core-bare-guard.test.ts` (önceki oturumda düşüyordu): 4/4 geçiyor. Kök neden: worktree'de `githooks/pre-commit` ve `scripts/git-core-bare.sh` dosyalarının mod bitleri indeksten sapmıştı (Windows'tan açılan worktree). Mod bitleri indeksteki değerlere geri alındı (`ng56-restore-modes.sh`); `git diff --name-only origin/dev -- githooks scripts tests` boş.

**Yeni birim testler (TDD, kırmızı→yeşil):** `src/lib/contact-log/records.test.ts` (11), `src/lib/contact-log/export-guard.test.ts` (2), `src/app/api/contact-log/export/route.test.ts` (2). Hepsi geçiyor. `tests/api/api-error-body-guard.test.ts` geçiyor (route'ta `status: 403` literal).

## Değişen dosyalar

- `prisma/schema.prisma` — `ContactLog` modeli, `ContactChannel` enum, Tenant/User/Opportunity ilişkileri
- `prisma/migrations/add-contact-log.sql` (yeni) — additive, idempotent
- `prisma/migrations/add-contact-log.down.sql` (yeni) — geri alma (yıkıcı: tablo ve enum silinir; yalnızca `migration-down-guard` ile)
- `prisma/migrations/apply-order.txt` — yeni migration eklendi
- `prisma/rls.sql` — `ContactLog` tenant listesine eklendi
- `src/lib/contact-log/records.ts`, `records.test.ts` (yeni)
- `src/lib/contact-log/export-guard.ts`, `export-guard.test.ts` (yeni)
- `src/app/api/contact-log/export/route.ts`, `route.test.ts` (yeni)
- `docs/DATA_MODEL.md` — §43
- `docs/adr/ADR-0010-tenant-export-and-deletion.md` — ContactLog satırı
- `docs/agent-results/NG-56-be-gnd.md` (bu dosya)

Commit'e girmeyen: `.claude/`, `.gemini/`, `.qwen/` altındaki symlink→dosya mod gürültüsü (worktree'den kaynaklı, önceden vardı).

## Riskler

- **Kişi silinince bileşik CASCADE:** `leadContactId` FK'si `ON DELETE CASCADE` (SET NULL olamaz; `tenantId` de NULL'lanırdı). Bir kişi silinirse ona bağlı iletişim kayıtları da silinir. Bu, ADR-0010 sınıflandırmasıyla (E) uyumlu ama veri kaybı olarak değerlendirilmeli.
- **Kişi verisi kuralı yalnızca servis katmanında:** Veritabanı seviyesinde değil. Başka bir yazıcı yolu eklenirse kural atlanabilir.
- **Kullanıcı arayüzü ve yetki yok:** `can()` bağlaması yapılmadı; `recordContactLog` şu an çağrılabilir bir servis, ama bir uç nokta yok (toplu dışa aktarım uç noktası hariç, o da reddediyor).
- **Canlı testler bağlantı havuzuna bağlı:** Tam koşuda iki canlı dosya `53300` ile düştü; tek başına koşuda geçiyor. Gate/CI'da paralel canlı testler aynı DB'yi kullanıyorsa bu tekrar edebilir (lider değerlendirsin).
- **Worktree artefaktları:** Windows'tan açılan worktree'de `.git` dosyası UNC yolu gösterdi (WSL'de düzeltildi), script exec bitleri ve skill symlink'leri bozuktu. Commit'e girmez.

## Açık sorular

1. Kişi silindiğinde iletişim kayıtları silinmeli mi (mevcut CASCADE), yoksa kişi-bağı anonim tutulup kayıt mu korunmalı? Bu bir ürün/hukuk kararı; teknik olarak `SET NULL` için `tenantId` ayrı tutulacak şekilde FK yeniden tasarlanmalı.
2. `recordContactLog` için kullanıcı arayüzü ve `can()` yetkisi hangi kartta?

## Platform beyanı

- Backend mantığı (servis, migration, API guard): platform bağımsız, yerelde (WSL Ubuntu 24.04, Docker pgvector pg16, izole DB `fabrika_test_ng56`) doğrulandı.
- **Koşulamadı + neden:** mac yerel ortam ve Hostinger canlı HTTP koşusu — bu oturumda canlı/prod DB ve canlı HTTP kullanılmadı (kural); yalnızca yerel konteyner ve yerel route testi.

## Sonraki adım

Push komutu (lider onayıyla, gate kuyruğu dolu olduğu için yapılmadı):

```
cd /home/aslan/alan/FONBRIDGE-ng56 && E2E_PORT=<boş port> git push -u origin task/ng-56
```

Sonra: PR açılınca kabul kriterleri ve `docs/DATA_MODEL.md` §43 ile eşleştirilir; konteyner `ng56-pg` iş bitince `docker rm -f ng56-pg` ile kaldırılır.
