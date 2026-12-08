hüküm: Bitti: PIC-only sabitleme testi izin listesine çevrildi; findFirst / $queryRaw / bracket eklemelerinin üçü de testi kırmızıya çeviriyor (eski test üçünde de yeşildi); lint + typecheck yeşil, tam vitest'te kodla ilgisiz 2 yük kaynaklı düşüş tek başına yeşil.
platform: Linux (WSL2 Ubuntu 24.04, Node + pnpm, izole pgvector pg16 konteyneri 127.0.0.1:55578/fabrika_test_ng478). Değişiklik yalnız bir vitest dosyası (regex + saf fonksiyon); süreç, yol ayracı ya da kabukla ilgili kod yok. mac/Windows'ta davranış aynı, ama orada koşulmadı (iş WSL'de yürütüldü).

# NG-478 — PIC-only sabitleme testi: yasak listesinden izin listesine

**Kart:** TASK-MXDJQ7OI371TE · **Dal:** `task/ng-478` (taban `task/ng-472` @ 2398f799) · **Ajan:** be-gnd
**Kaynak:** coe-gnd NG-472 ön incelemesi Ö-1 / Ö-2

## Ne yapıldı
`src/lib/billing/nexagrant/bindings.test.ts`:
- `picOnlyViolations(text)` adında saf bir fonksiyon eklendi. Bir PIC-only dosyasına (`NG_PIC_ONLY_READERS`) izin verilenler:
  1. Dosyada tam olarak **1** `PARTNER_TABLE` eşleşmesi olacak. Global sayımda tarama ile aynı biçimler sayılıyor: accessor, bracket, destructuring, relation include/select ve ham FROM/JOIN/UPDATE/INTO.
  2. Bu tek eşleşme `cordisOrganization.findUnique({ where: { organisationId: <tanımlayıcı> } })` çağrısı olacak ve aynı indekste duracak. Yani tek erişim başka biçimdeki bir erişimle değiştirilemez.
  3. `$queryRaw` / `$executeRaw` (Unsafe dahil) / `Prisma.sql|raw` olmayacak. Ham SQL, tablo adını `PARTNER_TABLE`'ın göremeyeceği bir biçimde yazabilir.
- Ö-2: değişken adına bağlı `organisationId: pic` gevşetildi. Artık herhangi bir tanımlayıcı ya da özellik yolu kabul ediliyor (`tenantPic`, `tenant?.pic`).
- Gerçek dosya testi (`NG-472: every PIC-only reader…`) artık `picOnlyViolations(read(file))` değerinin `[]` olmasını bekliyor. Ayrıca dosyanın var olduğunu ve listenin boş olmadığını kontrol ediyor.
- Kalıcı fixture'lar eklendi (`NG-478 PIC-only allow-list`): 3 izinli biçim ve 6 reddedilen biçim. Reddedilenler: findFirst, $queryRaw, bracket, tablo adı görünmeyen `$queryRawUnsafe`, findUnique yerine findMany, hiç okuma olmaması.

Ürün kodunda değişiklik yok. `org-type-source.ts` bugünkü haliyle izin listesinden geçiyor.

## Kanıt (ham çıktı)

### Hedef dosya
```
✓ src/lib/billing/nexagrant/bindings.test.ts (62 tests) 75ms
Test Files  1 passed (1)
     Tests  62 passed (62)
```

### Negatif kanıt
Her ek, gerçek `src/lib/evidence/org-type-source.ts` dosyasının sonuna yazıldı. Önce eski test (task/ng-472), sonra yeni test koşuldu, ardından dosya geri yüklendi (betik: `~/ng478tmp/neg.sh`).
```
=== addition: findFirst ===
export const leak = (tx: Pick<TenantTx, "cordisOrganization">) => tx.cordisOrganization.findFirst({ where: { country: "DE" } });
      Tests  1 passed | 52 skipped (53)
  [OLD test (task/ng-472) + findFirst] exit=0
     × NG-472: every PIC-only reader exists and reads the tenant PIC row only 6ms
AssertionError: src/lib/evidence/org-type-source.ts must hold the one PIC read and nothing else: expected [ Array(1) ] to deeply equal []
+   "2 partner-table accesses, want exactly 1: \".cordisOrganization\", \".cordisOrganization\"",
      Tests  1 failed | 61 skipped (62)
  [NEW test (NG-478) + findFirst] exit=1
=== addition: queryRaw ===
export const leak = (tx: TenantTx) => tx.$queryRaw`SELECT * FROM "CordisOrganization"`;
      Tests  1 passed | 52 skipped (53)
  [OLD test (task/ng-472) + queryRaw] exit=0
     × NG-472: every PIC-only reader exists and reads the tenant PIC row only 9ms
+   "2 partner-table accesses, want exactly 1: \".cordisOrganization\", \"FROM \\\"CordisOrganization\"",
+   "raw SQL in a PIC-only file",
      Tests  1 failed | 61 skipped (62)
  [NEW test (NG-478) + queryRaw] exit=1
=== addition: bracket ===
export const leak = (tx: TenantTx) => tx["cordisOrganization"].findMany();
      Tests  1 passed | 52 skipped (53)
  [OLD test (task/ng-472) + bracket] exit=0
     × NG-472: every PIC-only reader exists and reads the tenant PIC row only 6ms
+   "2 partner-table accesses, want exactly 1: \".cordisOrganization\", \"x[\\\"cordisOrganization\\\"]\"",
      Tests  1 failed | 61 skipped (62)
  [NEW test (NG-478) + bracket] exit=1
=== restored ===
 M src/lib/billing/nexagrant/bindings.test.ts
```
Sonuç: eski test üç eklemede de **yeşil** kaldı (kör nokta doğrulandı), yeni test üçünde de **kırmızı**. Geri yüklemeden sonra yalnız test dosyası değişik görünüyor.

### lint / typecheck / test
`fabrika_test_ng478` üzerinde, `pnpm db:setup` sonrası:
```
LINT=0
TC=0
TEST=1
 Test Files  2 failed | 717 passed | 5 skipped (724)
      Tests  2 failed | 10271 passed | 86 skipped (10359)
 FAIL tests/decision-log.live.test.ts > reactivation (NG-241) > of two concurrent reactivations …
   PrismaClientKnownRequestError: Too many database connections opened: remaining connection slots are reserved for roles with the SUPERUSER attribute
 FAIL tests/migration-owner-chain.live.test.ts > … without SET on app.system_scope the whole chain runs, and a second run before db:rls refuses
```
Bu iki dosya tek başına yeniden koşuldu:
```
 ✓ tests/decision-log.live.test.ts (30 tests) 1424ms
 ✓ tests/migration-owner-chain.live.test.ts (20 tests) 55667ms
 Test Files  2 passed (2)
      Tests  50 passed (50)
```
İlk tam koşu `ng478` adlı DB'deydi. Orada bütün testler geçti (10278 passed), yalnız `jobs-enqueue-force.live` suite'i DB adı koruması yüzünden açılmadı ("refusing to write on database "ng478"… Point DATABASE_URL at `fabrika_test_ng<number>`"). Bu yüzden DB `fabrika_test_ng478` olarak yeniden kuruldu.

## Değişen dosyalar
- `src/lib/billing/nexagrant/bindings.test.ts` (+58 / −3)
- `docs/agent-results/NG-478-be-gnd.md` (bu rapor)

## Riskler
- Test metin üstünde çalışıyor, dosyayı derlemiyor. `Reflect.get(tx, 'cordis' + 'Organization')` gibi dinamik bir ad kurulumu hâlâ görünmüyor. Bu sınır hem `PARTNER_TABLE` taramasında hem eski testte de vardı ve bilinçli olarak kapsam dışı bırakıldı.
- Ham SQL yasağı kesin: bu dosyaya ileride tablo dışı bir amaçla `$queryRaw` gerekirse test kırmızıya döner. Bu bilerek seçildi: böyle bir okuma PIC-only muafiyetini zaten hak etmez.
- Tam `pnpm test` koşusu paylaşımlı makinede (20+ pg konteyneri) bağlantı sınırına takılıp ara sıra düşebiliyor. Bu kodla ilgili değil.

## Açık sorular
Yok.

## Sonraki adım
- Lider: NG-472 dev'e birleştikten sonra `task/ng-478`'i push kuyruğuna alıp PR'ı dev'e açsın (gate'i ve push'u ben koşmadım; talimat gereği).
- PR incelemesi (DoD 3. madde) bekliyor.
- İzole DB konteyneri `ng478-pg` (55578) PR birleşene kadar açık bırakıldı; iş bitince `docker rm -f ng478-pg`.
