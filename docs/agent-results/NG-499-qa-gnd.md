# NG-499 — Gate'teki kararsız live testler (QA-NG / qa-gnd)

**Kart:** TASK-MXEINCMW5XJ91 · **Dal:** `task/ng-499` (origin/dev `370afb8a` üzerine, push EDİLMEDİ) · **Commit:** `6512e902`
**Platform:** Linux (WSL2, Ubuntu 24.04). Mac / Windows: koşulamadı — bu test Postgres'e karşı koşuyor ve izole DB yalnız WSL'de kuruldu; kod yolu platforma bağlı değil (saf Prisma işlemi + Postgres `REPEATABLE READ`), dolayısıyla davranışı platformdan bağımsız beklerim ama doğrulamadım.

## Hüküm

- **NG-443 sayfa testi (`expert-assignment.live.test.ts`, "?sayfa=999999 …"): kök neden KANITLANDI ve test tarafında DÜZELTİLDİ.** Yarış, lider hipotezinin aynısı: aynı işlemde olmayan iki okuma arasına paralel bir test `Call` ekleyince sayım 1 kayıyor. Assertion'lar değiştirilmedi; iki okuma tek snapshot'a alındı. Düzeltilmiş dosya churn altında 5/5 yeşil, tek başına 5/5 yeşil.
- **Öteki 7 test: BU RAPORDA DÜZELTİLMEDİ, ayrı kart açılmadı.** Log'lardaki 8 dosyayı (71 test) tek koşuda izole DB'mde koşturdum: hepsi geçti. Yani bu koşuda yeniden üretemedim; kök neden bilinmiyor. Gate'te düşmeleri yük / zamanlama kaynaklı olabilir, ama bunu kanıtlamadım.
- **`pnpm gate` tam koşusu: HENÜZ YEŞİL DEĞİL (bekliyor).** Gate kilidi `ng495` (pid 3606306, 3,6 saat önce başladı) tarafında; benim sıram #5, tahmini başlama ~158 dk. Arka planda kuyrukta: log `/home/aslan/ng499-gate.log`. Sonuç geldiğinde bu dosyaya eklenecek.
- **CI:** dal push edilmediği için bu dal için CI koşmadı. Dev CI durumu bu raporda kontrol edilmedi.

## Ne yapıldı

1. Kök neden tespiti: `tests/expert-assignment.live.test.ts` 422-431 satırları iki ayrı işlemde okuyor:
   - `total = await rls(a.tenantId, tx => tx.call.count())`
   - `p = await rls(a.tenantId, tx => expertCallCatalog(tx, 999999))` (bu da kendi içinde `count` + `findMany` yapıyor)
   `Call` tablosu global bir katalog (NG-441: katalog tüm tenant'ların çağrılarını döndürüyor), dolayısıyla diğer canlı test dosyaları paralelde satır ekleyip siliyor. READ COMMITTED'da her ifade ayrı snapshot alır; iki okuma arasındaki ekleme, beklenen son sayfa uzunluğunu kaydırır.
   Ürün kodu sorun değil: sayım ve katalog ikisi de filtresiz; "farklı filtre" hipotezi çürütüldü.
2. Yeniden üretme: geçici bir churn probe (`Call` satırlarını sıkı döngüde ekleyip silen bir test dosyası) ile hedef dosyayı aynı vitest koşusunda çalıştırdım (gate'in yaptığı gibi paralel). Orijinal dosya kırıldı.
3. Düzeltme: test dosyasında `rlsSnapshot` yardımcısı (`state.rls.$transaction(..., { isolationLevel: 'RepeatableRead' })` + `set_config('app.tenant_id', …)`); NG-443 testinde `total` ve `p` aynı snapshot'tan okunuyor. Ürün kodu (`src/lib/db.ts` `TenantTxOptions` izolasyon seviyesi geçirmiyor) değiştirilmedi — kart "önce lidere sor" dediği için bu yol seçildi; `TenantTxOptions`'a `isolationLevel` eklemek ayrı bir ürün-kodu kararı olarak öneriliyor.
4. Geçici probe dosyası silindi; commit'e girmedi.

## Kanıt (ham çıktı)

**A. Orijinal dosya + churn (kırmızı):**
```
race-2 (orijinal, sıkı churn): AssertionError: expected 28 to be 26 // Object.is equality
 FAIL  tests/expert-assignment.live.test.ts > NG-441 … > NG-443: ?sayfa=999999 reads the last page …
 Tests  1 failed | 27 passed (28)
baseline-1: [ng499-churn] inserted 21319 calls  → AssertionError: expected 25 to be 23
baseline-2: [ng499-churn] inserted 18555 calls  → AssertionError: expected 26 to be 25
baseline-3: [ng499-churn] inserted 18878 calls  → AssertionError: expected 44 to be 42
```
(Not: yarış hafif churn'de bir koşuda, 15 ms aralıklı insert ile, geçti: 28/28. Tutarlı tetik sıkı churn.)

**B. Düzeltilmiş dosya + aynı churn (yeşil):**
```
fixed-1: [ng499-churn] inserted 20264 calls   Test Files 2 passed (2)   Tests 28 passed (28)  RC=0
fixed-2: [ng499-churn] inserted 20427 calls   Test Files 2 passed (2)   Tests 28 passed (28)  RC=0
fixed-3: [ng499-churn] inserted 20278 calls   Test Files 2 passed (2)   Tests 28 passed (28)  RC=0
fixed-4: [ng499-churn] inserted 22625 calls   Test Files 2 passed (2)   Tests 28 passed (28)  RC=0
fixed-5: [ng499-churn] inserted 21530 calls   Test Files 2 passed (2)   Tests 28 passed (28)  RC=0
```

**C. Düzeltilmiş dosya tek başına, süre duvarlı (`perl … 900 pnpm vitest run tests/expert-assignment.live.test.ts`), 5 ardışık koşu:**
```
run 1: RC=0  Test Files 1 passed (1)   Tests 27 passed (27)
run 2: RC=0  Test Files 1 passed (1)   Tests 27 passed (27)
run 3: RC=0  Test Files 1 passed (1)   Tests 27 passed (27)
run 4: RC=0  Test Files 1 passed (1)   Tests 27 passed (27)
run 5: RC=0  Test Files 1 passed (1)   Tests 27 passed (27)
```

**D. Öteki log'lardaki dosyalar, tek koşu (`/home/aslan/ng499-others.log`):**
```
 ✓ tests/email-opt-out.live.test.ts (9 tests)
 ✓ src/lib/billing/pilot.test.ts (14 tests)
 ✓ tests/deleted-tenant-sessionless.live.test.ts (5 tests)
 ✓ tests/auth-jwt-membership-refresh.live.test.ts (8 tests)
 ✓ tests/call-changes-replay.live.test.ts (7 tests)
 ✓ tests/g0-rescore-queue.test.ts (2 tests)
 ✓ tests/ddl-restore-guard.live.test.ts (6 tests)
 ✓ tests/migration-owner-chain.live.test.ts (20 tests)
 Test Files  8 passed (8)
 Tests  71 passed (71)
```

**E. Statik kapılar (değişen dosya üzerinde):**
```
pnpm rls:bypass-check → ✅ SUCCESS: no new tenant bypass. 0 call site(s) allowed with a recorded reason, 77 on the sanctioned cross-tenant path, 0 still owed.  RC=0
npx eslint tests/expert-assignment.live.test.ts → ESLINT_RC=0
pnpm typecheck → TSC_RC=0
pre-commit kancası → ✓ Kapı temiz (staged kapsamı).
```

**F. Log'lardaki hata özeti (kart "önce 3 log'u oku" maddesi):**
- push1: `pilot.test.ts`, `auth-jwt-membership-refresh`, `call-changes-replay` (NG-417), `deleted-tenant-sessionless`, `email-opt-out` — kart bunları listeliyor; bu log'da `×` satırları ayrıca görünmedi, neyin düştüğü log'da net değil.
- push2: `ddl-restore-guard` (NG-399 K3-2/K3-3 kilit zaman aşımı, `×` satırı mevcut), `g0-rescore-queue` (2 test, `×` mevcut), `migration-owner-chain`.
- retry: yalnızca `expert-assignment` NG-443 (`expected 25 to be 24`).

## Değişen dosyalar

- `tests/expert-assignment.live.test.ts` — `rlsSnapshot` yardımcısı eklendi (REPEATABLE READ); NG-443 testinde iki okuma tek snapshot'ta. Assertion'lar aynen.
- `docs/agent-results/NG-499-qa-gnd.md` — bu rapor.

## Riskler

- **Yerel `dev` eski:** `dev` (`d2db428e`) origin/dev'in 617 commit gerisinde. Dal origin/dev `370afb8a`'dan açıldı (test dosyası yerel dev'de yoktu). Lider dev'i güncellemeli.
- **Diğer 7 test:** bu koşuda üretilemedi; gate yükü altında (paralel ~10 bin test, kilit/zaman aşımı) düşüyor olabilirler. Düzeltilmediler.
- **Probe'un yük etkisi:** churn yalnız bu test dosyasını hedefledi; tam gate yükünde yarış penceresi farklı olabilir. Tam gate sonucu bu yüzden kritik.
- **Docker konteyneri:** `ng499-pg` (127.0.0.1:55499, DB `ng499_test`) gate bitene kadar ayakta kalmalı; bitince `docker rm -f ng499-pg`.
- **Git Bash yolu:** Windows Git Bash `/home/aslan` yolunu yanlış çözüyor; tüm WSL komutları `wsl.exe -d Ubuntu-24.04` + `MSYS_NO_PATHCONV=1` ile koşturuldu.

## Açık sorular

1. Öteki 7 test için ayrı kart açılsın mı (önerim: evet, kanıtı ayrı tutmak için); ben mi açayım?
2. `TenantTxOptions`'a `isolationLevel` eklemek (ürün kodu, `src/lib/db.ts`) istenir mi? Şu an test yardımcısında çözüldü; ürün kodunda da yararlı olabilir.
3. Dev'in güncellenmesi (yerel `dev` 617 commit geride).

## Sonraki adım

1. Gate kuyruğundan çıkınca `~/ng499-gate.log` sonucu bu dosyaya eklenecek (`pnpm gate` yeşil ise DoD maddesi kapanır).
2. Push lider tarafından sıraya konacak (ben push etmedim).
3. Öteki 7 test için ayrı bir kart (lider onayı ile).

## Definition of Done

- [x] NG-443 sayfa testinin kök nedeni yazıldı ve düzeltildi; 5/5 yeşil kanıtı var (B ve C)
- [ ] Öteki 7 testin her biri için düzeltme + kanıt ya da "ayrı kart açıldı" notu — **yapılmadı** (D: bu koşuda geçti, kök neden bilinmiyor; kart açılmadı, lider onayı bekleniyor)
- [ ] `pnpm gate` yeşil çıktısı rapora eklendi — **bekliyor** (kuyrukta; log `/home/aslan/ng499-gate.log`)
- [x] Platform: Linux/WSL2'de doğrulandı; CI durumu: dal push edilmedi, CI koşmadı
