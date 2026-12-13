---
görev: REVIEW-NG551 — NG-551 (TASK-MXK5WXV2NMTOE, board kısa anahtarı NG-554) PR #615 kod incelemesi
kod: REVIEW-NG551
ajan: crw-gnd
hüküm: ONAY — bloke eden bulgu yok; Ö-1 (var olmayan rapora verilen referans) birleşmeden önce kolayca düzeltilebilir, birleşmeyi engellemez
tip: review
platform: Linux (WSL Ubuntu-24.04, Windows 11 Pro üzerinde; Postgres pgvector pg16 Docker, 127.0.0.1:5551/fabrika_test_ng551)
---

# REVIEW-NG551 — SystemAlert dedupe anahtarı için kısmi indeks (crw-gnd)

**Hüküm: ONAY.** Bloke eden bulgu yok. İndeks, Prisma'nın gerçekte gönderdiği sorguyla eşleşiyor ve yeni bir anahtarın ilk aramasında seçiliyor. Ölçüm: 48,9 ms ve 2554 blok yerine 0,044 ms ve 3 blok. Migration idempotent. CONCURRENTLY doğru kullanılmış. INVALID kalıntıyı onarıyor, tanımı farklı aynı adlı indekste duruyor. down.sql çalışıyor. `db push` drift üretmiyor. rbac-guard mutantının anlamı korunmuş. Merge çözümü doğru. Geliştiricinin raporu olmadığı için kabul kanıtını aşağıda ben topladım.

İncelenen: `task/ng-551` HEAD `620f7b89` (worktree `/home/aslan/alan/FONBRIDGE-ng551`). Commit'ler: d60553a0, b05ba597, 1e442211, 620f7b89 (merge). Önceki rapor: `REVIEW-NG551-crw-gnd*.md` yok (D:\agentdesk ve repo). Bu ilk tur.

## Ne yapıldı

1. Dalın kendi diff'ini okudum (`git diff d60553a0^ 1e442211`): migration, down, apply-order, schema yorumu, system-alert.ts yorumu, rbac-guard, DATA_MODEL, RELEASE_CHECKLIST, NG-534 notu.
2. Prisma'nın `findOpenDuplicate` için ürettiği SQL'i gerçek istemciden (`$on('query')`) yakaladım. Aynı `where/orderBy/take/select` ile, `@prisma/adapter-pg` üzerinden.
3. İzole DB'de geri alınan bir işlem içinde 100 bin satır ekledim ve EXPLAIN ANALYZE koştum: indeksli, indekssiz (işlem içinde DROP), yalnız `->>` indeksli. Ayrıca adlı ifade için generic plan durumunu ölçtüm. Hepsi ROLLBACK edildi (rv551 satırı = 0, indeks listesi değişmedi).
4. Migration'ı canlı DB'ye karşı denedim: ikinci koşu, `-1` ile koşu, `--down`, guard'sız düz psql ile down, aynı adlı farklı tanım, INVALID kalıntı onarımı. Son durumda indeks yeniden geçerli (aşağıda "final state").
5. `prisma migrate diff --from-config-datasource --to-schema` ile drift kontrolü yaptım.
6. İlgili 5 test dosyasını koştum.

## Bulgular (önem sırasına göre)

Bloke eden bulgu yok.

### Ö-1 (düşük, dokümantasyon): kanıt referansı var olmayan bir dosyayı gösteriyor
- `prisma/migrations/add-systemalert-dedupe-key-index.sql:11`: `(docs/agent-results/NG-551-de-gnd.md)`. Aynı dosyanın 31. satırı da "see the result file" diyor.
- `docs/DATA_MODEL.md:178`: "iki `pnpm db:setup` ile doğrulandı" ve "6657 blok, 36–40 ms" ölçümleri bu rapora dayanıyor.
- Senaryo: `ls docs/agent-results/NG-551*` → `No such file or directory`. Bu dosya D:\agentdesk altında da yok. Sonradan okuyan biri ölçümün ve `db push` doğrulamasının kaynağını bulamaz.
- Düzeltme: de-gnd `NG-551-de-gnd.md`'yi ham EXPLAIN çıktılarıyla yazmalı ya da referans bu incelemeye çevrilmeli. Bu rapordaki ölçüm 2554 blok ve 48,9 ms; veri dağılımı farklı ama büyüklük aynı.

### Ö-2 (öneri): indeksin kullanıldığını kilitleyen bir regresyon testi yok
- İndeksin seçilmesi Prisma'nın SQL biçimine (`"meta"#>ARRAY[$3]::text[])::jsonb::jsonb = $4`) ve adsız ifadeye bağlı. Bunu DATA_MODEL de yazıyor.
- Ölçtüm: adlı ifadeyle `force_generic_plan` kullanılırsa plan `SystemAlert_source_createdAt_idx`'e düşüyor ve `meta #> ARRAY[$3]` filtreye kalıyor (kanıt aşağıda). Yani Prisma ya da adapter sürümü değişir de `statementNameGenerator` gelirse indeks **sessizce** devreden çıkar ve hiçbir test kırılmaz.
- Öneri, bu PR'ı engellemez: indeksi kuran canlı bir test (`*.live.test.ts`). Test Prisma'nın yakalanan SQL'ini EXPLAIN eder ve planda `SystemAlert_dedupeKey_open_idx` geçtiğini doğrular. Ayrı kart olabilir.

### Ö-3 (bilgi): iki deploy aynı anda koşarsa indeks bir kez yeniden kurulur
- Adım 1 (`:52-59`), `\gexec` ile INVALID bir indeksi düşürür. Ancak CONCURRENTLY kurulumu sürerken indeks INVALID görünür. B koşusu A'nın süren kurulumu için DROP üretir. DROP, A'nın kilidini bekler. A bitince indeks geçerlidir, ama B onu düşürür ve 2. adımda yeniden kurar.
- Sonuç güvenli: son durum geçerli indeks ve postcondition geçiyor. Bedeli yalnız ikinci bir kurulum. Bu desen NG-544 0c ile aynı ve kabul edilmiş. Düzeltme gerekmiyor.

### Kapsam dışı gözlemler (bu PR'ın değil)
- `prisma migrate diff` çıktısında `ContactLog_leadContactId_tenantId_fkey` için DROP görünüyor. Bu, `add-contact-log.sql`'in şemada olmayan FK'si; NG-551 ile ilgisi yok.
- `docs/RELEASE_CHECKLIST.md:187` "44 dosya / `44 files applied`" diyor, `apply-order.txt`'te ise 109 satır var. Bu sayı `cf62e2c10`'dan beri eskimiş. NG-551 yalnız bir satır ekliyor.

## Doğrulama maddeleri

### 1. İndeks koşulu ile sorgu WHERE'i birebir mi? EVET (EXPLAIN kanıtı)
Sorgu `src/lib/observability/system-alert.ts:378-394`: `level, source, resolvedAt: null, meta: { path: ['alertDedupeKey'], equals }`, `orderBy createdAt desc`, `take 5`. İndeks: `((meta #> '{alertDedupeKey}'), "createdAt") WHERE "resolvedAt" IS NULL`. Yüklem sorgudaki `"resolvedAt" IS NULL` ile aynı. İfade, Prisma'nın katlanmış ifadesiyle aynı. `createdAt` ikinci kolon olduğundan `Index Scan Backward` sıralamayı da karşılıyor, Sort adımı yok.

Ham çıktı (`node /tmp/ng551-review/explain.cjs`, işlem ROLLBACK edildi):
```
=== Prisma SQL ===
SELECT "public"."SystemAlert"."id", "public"."SystemAlert"."meta", "public"."SystemAlert"."message" FROM "public"."SystemAlert" WHERE ("public"."SystemAlert"."level" = $1 AND "public"."SystemAlert"."source" = $2 AND "public"."SystemAlert"."resolvedAt" IS NULL AND ("public"."SystemAlert"."meta"#>ARRAY[$3]::text[])::jsonb::jsonb = $4) ORDER BY "public"."SystemAlert"."createdAt" DESC LIMIT $5 OFFSET $6
params=["warn","llm-call-cut","alertDedupeKey","\"llm-call-cut:M17:review:2026-12-12T20\"","5","0"]

=== AFTER (index present), new key, unnamed stmt (as adapter-pg sends) ===
Limit (actual time=0.022..0.022 rows=0 loops=1)
  Buffers: shared hit=3
  ->  Index Scan Backward using "SystemAlert_dedupeKey_open_idx" on "SystemAlert" (actual time=0.021..0.021 rows=0 loops=1)
        Index Cond: ((meta #> '{alertDedupeKey}'::text[]) = '"llm-call-cut:M17:review:2026-12-12T20"'::jsonb)
        Filter: ((level = 'warn'::text) AND (source = 'llm-call-cut'::text))
        Buffers: shared hit=3
Planning Time: 0.331 ms
Execution Time: 0.044 ms

=== BEFORE (index dropped in-tx), new key ===
Limit (actual time=48.867..48.868 rows=0 loops=1)
  Buffers: shared hit=2554
  ->  Index Scan Backward using "SystemAlert_createdAt_idx" on "SystemAlert" (actual time=48.865..48.865 rows=0 loops=1)
        Filter: (("resolvedAt" IS NULL) AND (level = 'warn'::text) AND (source = 'llm-call-cut'::text) AND ((meta #> '{alertDedupeKey}'::text[]) = '"llm-call-cut:M17:review:2026-12-12T20"'::jsonb))
        Rows Removed by Filter: 100040
        Buffers: shared hit=2554
Execution Time: 48.881 ms

=== ->> variant index only, new key ===
  ->  Index Scan Backward using "SystemAlert_createdAt_idx" on "SystemAlert" (actual time=46.236..46.237 rows=0 loops=1)
        Rows Removed by Filter: 100040
Execution Time: 46.255 ms

=== after ROLLBACK: rv551 rows=0 indexes=SystemAlert_createdAt_idx,SystemAlert_dedupeKey_open_idx,SystemAlert_pkey,SystemAlert_resolvedAt_createdAt_idx,SystemAlert_source_createdAt_idx
```
DATA_MODEL ve yorumdaki "`->>` seçilmez" ve "eskiden `SystemAlert_createdAt_idx`'i yürüyordu" iddiaları doğrulandı.

Generic plan riski (Ö-2), `psql -f /tmp/ng551-review/generic.sql`, ROLLBACK:
```
SET  (force_custom_plan)
 Limit
   ->  Index Scan Backward using "SystemAlert_dedupeKey_open_idx" on "SystemAlert"
         Index Cond: ((meta #> '{alertDedupeKey}'::text[]) = '"llm-call-cut:new"'::jsonb)
SET  (force_generic_plan)
 Limit
   ->  Index Scan Backward using "SystemAlert_source_createdAt_idx" on "SystemAlert"
         Index Cond: (source = $2)
         Filter: (("resolvedAt" IS NULL) AND (level = $1) AND ((meta #> ARRAY[$3]) = $4))
 rv551_rows = 0
```
`src/lib/db.ts:156` `new PrismaPg(pool)`, `statementNameGenerator` verilmiyor. Bugün adsız ifade kullanılıyor, yani custom plan. Doküman bu konuda doğru.

### 2. Idempotentlik, kilit, transaction, down.sql: DOĞRU
- `scripts/apply-migrations.sh:251` her dosyayı `psql ... -c "SET app.system_scope = 'on'" -f "$dir/$f"` ile koşuyor. `-1` yok, dosyada BEGIN yok, autocommit. CONCURRENTLY bu akışta çalışır (ilk gate'te zincir yeşil geçti, `~/ng551-push.log` `✔ [11/11]`, `push exit=0`).
- CONCURRENTLY gerekli ve kullanılmış. Kurulum SHARE UPDATE EXCLUSIVE alır, `recordAlert` INSERT/UPDATE'leri sürer. Canlıda `SystemAlert` bütün uyarıları alır; düz `CREATE INDEX` kurulum boyunca bütün uyarı yazmalarını bekletirdi.

Ham çıktı (`bash /tmp/ng551-review/idem.sh`, sahip rol `fabrika`):
```
== 1) second run on existing index
NOTICE:  relation "SystemAlert_dedupeKey_open_idx" already exists, skipping
CREATE INDEX
DO
exit=0
== 2) inside a transaction (-1)
ERROR:  CREATE INDEX CONCURRENTLY cannot run inside a transaction block
exit=3
== 3) down via apply-migrations --down
==> [down] add-systemalert-dedupe-key-index.down.sql
apply-migrations: rolled back with add-systemalert-dedupe-key-index.down.sql as fabrika
exit=0      (sonraki sorguda SystemAlert_dedupeKey_open_idx listede yok)
== 3b) down directly with plain psql (guard should stop it)
HINT:  Without its app.system_scope session the file sees no tenant rows under FORCE RLS. docs/RELEASE_CHECKLIST.md §3.2.
== 4) same name, other definition
CREATE INDEX
ERROR:  add-systemalert-dedupe-key-index: "SystemAlert_dedupeKey_open_idx" is missing, invalid or has another definition
HINT:  Drop the index (DROP INDEX CONCURRENTLY) and run this file again.
exit=3
== 5) INVALID leftover (failed unique CONCURRENTLY build on duplicate rows)
DETAIL:  Key ((meta #> '{alertDedupeKey}'::text[]))=("x") is duplicated.
"SystemAlert_dedupeKey_open_idx"|f|CREATE UNIQUE INDEX ... WHERE (("resolvedAt" IS NULL) AND (id ~~ 'rv551-%'::text))
DELETE 2
DROP INDEX        <- adım 1 INVALID kalıntıyı düşürdü
CREATE INDEX
DO
exit=0
== final state
"SystemAlert_dedupeKey_open_idx"|t|CREATE INDEX "SystemAlert_dedupeKey_open_idx" ON public."SystemAlert" USING btree (((meta #> '{alertDedupeKey}'::text[])), "createdAt") WHERE ("resolvedAt" IS NULL)
```
`-1` ile alınan hata, RELEASE_CHECKLIST 0d'nin uyardığı mesajın aynısı. down.sql (`:1-12`): guard'lı, `DROP INDEX CONCURRENTLY IF EXISTS`, yalnız indeksi düşürüyor. Doğru.

### 3. schema.prisma ile SQL tutarlı mı, drift var mı? Drift YOK
`prisma/schema.prisma:847-849` yalnız yorum içeriyor, `@@index` eklenmemiş. Prisma ifade ve kısmi indeks yazamaz, bu doğru bir tercih. Drift kontrolü:
```
$ pnpm -s prisma migrate diff --from-config-datasource --to-schema prisma/schema.prisma --script
Loaded Prisma config from prisma.config.ts.
-- DropForeignKey
ALTER TABLE "ContactLog" DROP CONSTRAINT "ContactLog_leadContactId_tenantId_fkey";
```
`SystemAlert_dedupeKey_open_idx` için DROP yok, yani `db push` indekse dokunmaz. ContactLog satırı kapsam dışı (yukarıda). DATA_MODEL `:24-25` ve `:178` ile RELEASE_CHECKLIST 0d (`:151-155`) içerik olarak doğru: komut, CONCURRENTLY uyarısı, `-1` yasağı, INVALID onarımı, `has another definition` ve geri alma komutu. Tek eksik Ö-1'deki referans.

### 4. system-alert.ts davranış değiştiriyor mu? HAYIR. rbac-guard mutantı korunmuş mu? EVET
- `system-alert.ts`'teki değişiklik yalnız `recordAlert` JSDoc'u (`:312-323`). 3 satır yorum 12 satır oldu (+9). Çalışan kod aynı.
- rbac-guard (`tests/server-action-rbac-guard.test.ts:2049`) beklenen mesajda yalnız satır numaraları değişti: 329→338, 331→340, 344→353 (+9). Satır içerikleri:
```
new 338:    if (existing && db.systemAlert.update) {          old 329: aynı
new 340:      await db.systemAlert.update({                     old 331: aynı
new 353:    const created = await db.systemAlert.create(...)    old 344: aynı
```
Mutant ve beklenen yazma listesi aynı. Yalnız konumlar kaydı, anlam korunuyor.

### 5. 620f7b89 çakışma çözümü: DOĞRU
```
 add-audit-event-target-index.sql
+ add-rate-limit-window.sql
 +add-systemalert-dedupe-key-index.sql
```
`add-rate-limit-window.sql` yalnız yeni `RateLimitWindow` tablosunu ve onun yetkilerini kuruyor (`:27` CREATE TABLE, SystemAlert'e değmiyor). NG-551 yalnız `SystemAlert` indeksi. İki dosya bağımsız, sıra anlamsal olarak önemsiz. Dev'in satırını önce koymak, dev'deki sırayı bozmadığı için doğru tercih. 620f7b89'un gate'i (`~/ng551-push2.log`) kuyrukta (#6, tahmini ≈00:30); sonucu bu raporun kapsamında değil.

### 6. Kabul kanıtı: testler
```
$ pnpm -s vitest run tests/server-action-rbac-guard.test.ts tests/system-alert.live.test.ts tests/llm-call-cut-dedupe.live.test.ts tests/migration-down-guard.test.ts src/lib/observability/__tests__/system-alert-dedupe.test.ts
 ✓ tests/migration-down-guard.test.ts (106 tests) 12ms
 ✓ src/lib/observability/__tests__/system-alert-dedupe.test.ts (20 tests) 11ms
 ✓ tests/system-alert.live.test.ts (1 test) 186ms
 ✓ tests/llm-call-cut-dedupe.live.test.ts (2 tests) 217ms
 ✓ tests/server-action-rbac-guard.test.ts (65 tests) 1382ms
 Test Files  5 passed (5)
      Tests  194 passed (194)
```
İlk tam gate (1e442211): `~/ng551-push.log`, `✔ [10/11] pnpm test:e2e ... çıkış 0` (848 passed), `✔ [11/11] pnpm alerts:check ... çıkış 0`, `push exit=0 at 2026-12-12T20:23:14+03:00`.

Kartın kabulü ("EXPLAIN ANALYZE'da yeni anahtarın ilk araması indeksi kullanıyor, önce/sonra ham çıktı") madde 1'deki çıktıyla karşılandı.

## Değişen dosyalar
İncelemede kod değişmedi. Yazılan tek dosya bu rapor. Geçici betikler WSL `/tmp/ng551-review/` altında (explain.cjs, generic.sql, idem.sh ve çıktıları). İzole DB'de kalıcı değişiklik yok: geçici satırlar silindi ya da ROLLBACK edildi, indeks son durumda geçerli ve tanımı aynı.

## Riskler
- Ö-2: Prisma veya adapter güncellemesi indeksi sessizce devreden çıkarabilir. Test yok.
- Canlıya uygulama ayrı onay ister (kart ve 0d). Dosya `apply-order.txt`'te, yani bu sürüm onay olmadan canlıya çıkamaz. Bu bilinçli bir karar ve 0d'de yazılı.

## Açık sorular
- Yok. Ö-1 için tercih (de-gnd raporu mu, referansı değiştirmek mi) liderindir.

## Sonraki adım
- 620f7b89 gate'i yeşil biterse PR #615 birleşebilir. Ö-1 birleşmeden önce tek satırlık bir doküman düzeltmesiyle kapatılabilir.
- Ö-2 için ayrı bir kart önerilir: canlı EXPLAIN testi.

**Platform beyanı:** Doğrulama Linux'ta yapıldı: Windows 11 Pro üzerinde WSL Ubuntu-24.04, Node ve pnpm worktree'nin kendi sürümü, Postgres 16 + pgvector Docker. Değişiklik yalnız SQL migration, şema yorumu ve dokümandan oluşuyor; platforma bağlı bir kod yolu yok. `apply-migrations.sh` bash ile koşar, Windows-yerel koşu bu akışta zaten desteklenmez. mac koşulamadı (makine yok), ama Postgres davranışı işletim sisteminden bağımsız.
