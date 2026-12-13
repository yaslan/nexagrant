---
görev: NG-529 — REVIEW-NG529#sync4 (PR #595, feat/ng-529-identity-write-guard, aralık 3b5b962f..74d7a12c)
kod: NG-529
ajan: crw5 (Kod İnceleme Uzmanı)
hüküm: DÜZELTME GEREKLİ — bloke eden bulgu YOK. Ö-1/Ö-3 düzeltmeleri doğru, merge temiz, testler yeşil. İki küçük takip (baseline budaması, DATA_MODEL'de eksik çağıran) bu PR'da yapılmalı; createIdentityUserIn kapı açığı ayrı karttır.
tip: review (sync4: merge doğrulaması, Ö-1/Ö-3 test düzeltmeleri, DATA_MODEL §46 kod uyumu, güvenlik sorusu)
platform: Windows 11 Pro ana makine; testler WSL Ubuntu-24.04 (Linux) üzerinde, pgvector/pgvector:pg16 izole konteynerinde (127.0.0.1:55641) koşuldu. macOS koşulamadı (bu makinede yok). Değişen kod yalnız test + DB/SQL katmanında; platforma bağlı yol içermiyor.
tarih: 2026-12-12
---

# REVIEW-NG529#sync4 — merge, test düzeltmeleri, DATA_MODEL uyumu, createIdentityUserIn

## Kapsam ve yöntem
- Aralık: `3b5b962f..74d7a12c` (yerel dal). Commit'ler: `25f61649` (origin/dev `8615fd6c` merge'ü), `4729de05` (Ö-1 + Ö-3 test düzeltmesi), `74d7a12c` (DATA_MODEL §46 + sync4 dev raporu).
- Ortam: ayrı detached worktree `/home/aslan/alan/crw5-ng529-sync4-review-1797109000` (HEAD `74d7a12c`, her koşuda yazdırıldı). İzole DB `crw5-ng529r4-pg` (127.0.0.1:55641, DB `crw5_ng529r4`), `pnpm db:setup` exit 0. Ortak `fabrika` DB'sine (5433) ve 3000 portuna bağlanılmadı. `FONBRIDGE-ng529b` ve ana checkout'a yazılmadı; push/commit yapılmadı.
- Süreç notu: ilk test komutu yanlışlıkla ana checkout dizininde (`FONBRIDGE-dev`, HEAD `6c03de76`) çalıştı; yalnız `git rev-parse` ve `git status` okundu, test koşulmadı, sonuçlara girmedi. Tüm test koşuları betik dosyasıyla worktree dizininden (HEAD `74d7a12c` yazdırılarak) yapıldı.

## Bulgular (önem sırasıyla)

### B-1 — ORTA (güvenlik kapısı boşluğu; bloke etmez): `createIdentityUserIn` / `identity_create_user` çağrıları hiçbir kapıyla sayılmıyor
- Yer: `scripts/tenant-bypass-scan.ts:483` `SYSTEM_SCOPE_CALL = /\bwithSystemScope(?:On|In)?\s*\(/g` — `createIdentityUserIn(` eşleşmez. `prisma/rls.sql:1122` `GRANT EXECUTE ON FUNCTION public.identity_create_user(...) TO fabrika_app`.
- Gerçek sınır SQL grant'ıdır, TS sarmalayıcısı değil: `fabrika_app` oturumundaki HER kod (yeni bir TS dosyası ya da ham `SELECT public.identity_create_user(...)`) "User" satırı yaratabilir. `createIdentityUserIn` yalnız bir kolaylık sarmalayıcısıdır.
- Başarısızlık senaryosu: yeni bir geliştirici `src/...` içine üçüncü bir `createIdentityUserIn(tx, …)` çağrısı ekler. `pnpm rls:bypass-check` yeşil kalır; kayıtlı sayılar bile azalır (aşağıdaki kanıt), uyarı bile vermez.
- Kanıt (ham çıktı, bu worktree'de `pnpm rls:bypass-check`):
  ```
  ⚠ 3 baseline entries are ahead of the tree:
    src/lib/auth.ts — system-scope:subject-scoped: recorded 2, found 1
    src/lib/invitations/accept.ts — system-scope:subject-scoped: recorded 1, found 0  ✔ fixed
    src/lib/oauth-registration.ts — system-scope:subject-scoped: recorded 1, found 0  ✔ fixed
    Somebody wrapped these. Run `pnpm rls:bypass-check --prune` and commit
    scripts/tenant-bypass-baseline.json alongside the change that closed them. Not a failure.
  ✅ SUCCESS: no new tenant bypass. 0 call site(s) allowed with a recorded reason, 89 on the sanctioned cross-tenant path, 0 still owed.
  BYPASS_EXIT=0
  ```
- Neden ORTA, neden bloke değil: çağıran sayısı yeni yetki açmaz — yetki zaten `fabrika_app`'in `EXECUTE` grant'ında var ve ADR-0013 "bilinen artık risk" (squatting: geçerli bir e-postayla önceden satır yaratma; mevcut satır devralınamaz, `Account` bağlanamaz) olarak belgelenmiş. Ama kapı artık bu çağrıları izlemediği için, uyarı bile çıkmadan, yeni kayıt-yaratma noktaları sessizce eklenebilir. Bu PR'ın kendi kodu bu boşluğu açmıyor; boşluk var olan bir tasarım tercihinin kapı tarafındaki eksiği.
- Öneri: AYRI KART — (a) CHECK D'ye `createIdentityUserIn(` ve ham `identity_create_user` SQL'ini ekle, baseline'da `kind: "system-scope"` ile say; (b) ADR-0013 squatting artığı için bir karar (örn. e-posta doğrulama adımı sonrası yaratma). Bu PR'ı engellemez.

### B-2 — DÜŞÜK (takip, bu PR'da yapılmalı): baseline bayat — `scripts/tenant-bypass-baseline.json` budanmadı
- Kanıt: B-1'deki ⚠ çıktısı. Kayıtlı 2/1/1 → bulunan 1/0/0. Araç "commit alongside the change" diyor; bu commit'te baseline dokunulmamış.
- Öneri: `pnpm rls:bypass-check --prune` çalıştırılıp `scripts/tenant-bypass-baseline.json` bu PR'a eklensin. Hiçbir kapı kırmızıya dönmez (uyarı, hata değil).
- Not: budama, B-1'in kanıtını da siler (sayılar gider); bu yüzden B-1 ayrı kartta, budama bu PR'da kalsın — karar dal sahibinin.

### B-3 — DÜŞÜK (doküman): DATA_MODEL §46 bir çağıranı eksik sayıyor; CHECK D açıklaması regex ile uyuşmuyor
- `74d7a12c` `docs/DATA_MODEL.md:1506`: "üç kayıt (authorize, registerInvitedOAuthUser, registerOAuthUserWithInvite)" diyor. Kodda üç nokta doğru (aşağıdaki Soru 3 kanıtı). Ancak `scripts/create-superadmin.ts:26` dördüncü bir çağıran: `prisma.$transaction` içinde `createIdentityUserIn(tx, {email, name, locale:'tr'})`. Metin "Kodda" yazım noktalarını src/ ile sınırlıyor gibi okunuyor; operatör script'i yazılmamış.
- Cümle "CHECK D withSystemScope / withSystemScopeOn çağrılarını sayar" diyor; regex ise `withSystemScope(?:On|In)?` — yani `withSystemScopeIn` (kaldırılmış bir yardımcı) hâlâ eşleşir. Kod ile doküman arasında küçük bir ölü ayrıntı; zararsız, ama "kaldırıldı" iddiasıyla tutarsız.
- Öneri: §46'ya `scripts/create-superadmin.ts`ı (operatör, `platform-admin` promote ayrı kapsamda) ekle; `tenant-bypass-scan.ts` regex'inden `In`'i ve 479. satırdaki `withSystemScopeIn` yorumunu temizle (B-1 kartıyla birlikte de olabilir).

### B-4 — DÜŞÜK (test kapsamı): `state.sys`'in fabrika_system olduğu test tarafından doğrulanmıyor
- Yer: `tests/resubscribe-rate-limit.live.test.ts:112-119`, `tests/email-resubscribe-b1.live.test.ts:132-138`. `assertRlsSubjectRole` yalnız `state.rls` (fabrika_app) için çağrılıyor (`:131`).
- Üretim yolu (`src/lib/db.ts:175-187`, `systemDbClient()`) bağlı kullanıcının `fabrika_system` olduğunu fail-closed doğruluyor; test mock'u bu kontrolü atlıyor. Etki: `DATABASE_URL_SYSTEM` yanlışlıkla superuser'a (`fabrika`) yönlendirilirse testler yine geçer ve ADR-0013 sınırı test edilmiş olmaz. Üretimi etkilemiyor.
- Öneri: `beforeAll`'da `SELECT current_user` = `fabrika_system` assert'i (ya da `assertRlsSubjectRole` benzeri). Bloke etmez.

## Sorulara cevaplar

**1. Ö-1 ve Ö-3 düzeltmeleri doğru mu, güvenlik iddiası gevşedi mi? Birleşik ağaçta resubscribe-rate-limit 7/7 mi?**
- Doğru. `4729de05` mock'u `withSystemScopeOn(state.rls)` (fabrika_app) yerine `withSystemScopeOn(state.sys)` (fabrika_system, `DATABASE_URL_SYSTEM`) yapıyor; üretimdeki `systemDbClient()` yoluyla aynı. Ö-3: `state.sys?.$disconnect()` eklendi (iki dosyada da, `afterAll`).
- Güvenlik iddiası gevşemedi: `assertRlsSubjectRole(state.rls)` korunuyor (`:131`); RLS/izolasyon ölçümleri ayrı testlerde ve yeşil. Ancak B-4'teki boşluk (state.sys rolü doğrulanmıyor) gerçek; düşük önemde.
- **7/7 evet** (ham çıktı, worktree HEAD `74d7a12c`):
  ```
  ✓ tests/resubscribe-rate-limit.live.test.ts > NG-543 … two clients on two server backends spend ONE budget …
  ✓ … 30 concurrent takes on two clients: exactly 20 pass (the upsert is atomic)
  ✓ … a window older than windowMs starts again at 1
  ✓ … fabrika_app cannot delete a window (a deleted row would reset it)
  ✓ NG-543: the lift POST (route) … 20 lifts pass, the 21st is 429 RESUBSCRIBE_RATE_LIMITED
  ✓ … a budget spent on instance B refuses the route on instance A
  ✓ … a forged token, an oversized body and a malformed form spend nothing; the first real lift counts 1
  [NG-543] route: 20 lifts -> 200; 21st -> 429 {"error":"too_many_requests","code":"RESUBSCRIBE_RATE_LIMITED"}
  [NG-543] forged/oversized/malformed -> stored count before real lift: null; after one real lift: 1
  ```
  (Dosya sayısı ve test sayısı, bu koşudaki dört dosyalık koşunun tamamında: `Test Files 4 passed (4), Tests 49 passed (49)` — resubscribe-rate-limit, email-resubscribe-b1, identity-write-guard, identity-create-user.)

**2. Merge 25f61649 temiz mi? Dev'in 4 commit'i ile birleşik ağaçta sync3 listesi yeşil mi?**
- Merge temiz: `git show --remerge-diff 25f61649` çıktısı boş (yalnız başlık). Yani kayıtlı merge sonucu, git'in otomatik birleştirmesinin aynısı; elle çözüm yok. Dev'in dört commit'i: `a58dc79c` (NG-543), `f566382d` (NG-539), `b26db544` (NG-549), `8615fd6c` (NG-542).
- Yeşil, ham çıktı (ikinci koşu, HEAD `74d7a12c`):
  ```
  ✓ tests/oauth-registration.live.test.ts (33 tests)
  ✓ tests/rls-verify-partial-measurement.live.test.ts (4 tests)
  Test Files  8 passed (8)
  Tests  191 passed (191)
  VITEST2_EXIT=0
  ```
  Koşulan 8 dosya: `oauth-registration.live`, `oauth-registration.test`, `invitation-accept.live`, `ng531-signup-invite-only.test`, `email-opt-out.live`, `system-scope.live`, `rls-verify-partial-measurement.live`, `rls-coverage.test`. Birinci koşu (4 dosya, 49 test) yukarıda. Toplam: 12 dosya, 240 test, hepsi geçti, atlanan yok.
- Sync3 listesiyle fark: sync3 `3b5b962f`'de 9 dosya / 167 test koşmuştu; burada aynı kimlik/OAuth/davet/opt-out/RLS dosyaları ve dev'in NG-543 testi koştu. Dev'in NG-549/NG-539/NG-542 için ayrı testleri bu koşuda ayrıca çalıştırılmadı (NG-549/NG-542 bu PR'ın alanına değmiyor; `email-opt-out` NG-542 değişikliğini kapsıyor).

**3. 74d7a12c DATA_MODEL metni kodla uyuşuyor mu?**
- **Üç yazım noktası — DOĞRU**: `src/lib/auth.ts:603` (`authorize`, `prisma.$transaction` içinde, satır 595), `src/lib/invitations/accept.ts:357` (`registerInvitedOAuthUser`, satır 337), `src/lib/oauth-registration.ts:432` (`registerOAuthUserWithInvite`, satır 424). Üçü de `createIdentityUserIn(tx, …)` çağırıyor.
- **"identity_create_user'ın sınırı"** — DOĞRU, ama bir ayrıntı: fonksiyon `SECURITY DEFINER`, sahibi `fabrika_system` (`rls.sql:1109-1115`), tek `"User"` INSERT'i yapıyor, `isPlatformAdmin` parametresi yok, `Account`'a dokunmuyor, mevcut satırı güncellemiyor; e-posta/isim/görsel/locale/emailVerified doğrulaması var. Test `tests/identity-create-user.live.test.ts`: 14/14 geçti (ham çıktı yukarıda). Metindeki "sınırı fonksiyonun kendisidir" doğru; asıl sınır SQL `GRANT` (`fabrika_app`'e EXECUTE), bkz. B-1.
- **"CHECK D `createIdentityUserIn`'i saymaz"** — DOĞRU (regex `tenant-bypass-scan.ts:483`; bkz. B-1 kanıtı).
- **Eksik/tutarsız**: (a) `scripts/create-superadmin.ts:26` dördüncü çağıran metinde yok (B-3). (b) "CHECK D withSystemScope/withSystemScopeOn sayar" cümlesi, regex'in `In` varyantını da içerdiği için tam değil (B-3, zararsız).

**4. Güvenlik sorusu: yeni bir çağıran sessizce eklenebilir mi, bu bir açık mı? Önem ve PR engeli?**
- Evet, sessizce eklenebilir: kapı (`rls:bypass-check`) `createIdentityUserIn(` ve ham `identity_create_user` çağrılarını saymıyor; üstelik bu tarama çalışırken kayıtlı sayılar bile 2→1, 1→0, 1→0 düştü ve yalnız uyarı çıktı (kanıt B-1). Ham SQL ile çağırmak için TS sarmalayıcısına bile gerek yok.
- "Açık" mı? Yeni yetki değil: `fabrika_app` zaten `EXECUTE` alıyor; ADR-0013'ün belgelediği squatting artığı var. Eklenen çağıran, bu artığı büyütmez; kapının bunu görmemesi bir **izleme/kapı açığı**. Önem: **ORTA**.
- Bu PR'ı engelliyor mu: **HAYIR**. Öneri: AYRI KART (B-1, CHECK D'ye sayım + ADR-0013 squatting kararı). Bu PR'da sadece baseline budaması (B-2) ve DATA_MODEL düzeltmesi (B-3) yapılsın.

## Doğrulama (ham çıktı özeti)
```
HEAD=74d7a12c TOP=/home/aslan/alan/crw5-ng529-sync4-review-1797109000
DB_ENV=4  SYS_URL_SET=1
Test Files 4 passed (4)  Tests 49 passed (49)           VITEST_EXIT=0
Test Files 8 passed (8)  Tests 191 passed (191)         VITEST2_EXIT=0
✅ SUCCESS (rls:bypass-check; baseline "ahead" uyarısı ile)  BYPASS_EXIT=0
db:setup: db-setup: done (127.0.0.1:55641/crw5_ng529r4)  DBSETUP_EXIT=0
```
Lint/typecheck bu aralıkta ayrıca koşulmadı (sync3 raporu `tsc` temiz; bu aralıkta yalnız test ve DATA_MODEL/test değişti).

## Riskler
- B-1: yeni `createIdentityUserIn` çağıranı kapıdan geçer; ADR-0013 squatting artığı büyüyebilir (yeni yetki değil).
- B-2: baseline bayat kalırsa bir sonraki "gerçek" ihlal, bu uyarıyla karışabilir.
- B-4: DATABASE_URL_SYSTEM yanlış rolse testler yeşil kalır (üretim etkilenmez).
- macOS koşulamadı; değişen kod platforma bağlı değil.

## Açık sorular
- B-1 için ADR-0013 squatting artığı kabul edilmiş mi, yoksa e-posta doğrulama adımı mı istenecek? (Karar sahibinin.)
- B-2: `--prune` bu PR'a mı eklensin, yoksa B-1 kartıyla birlikte mi? Önerim: bu PR'a (küçük, kapı bulgusu değil).

## Sonraki adım
1. Dal sahibi: `pnpm rls:bypass-check --prune` çalıştırıp `scripts/tenant-bypass-baseline.json` değişikliğini bu PR'a ekle (B-2).
2. DATA_MODEL §46'ya `scripts/create-superadmin.ts` ekle; regex/yorum tutarsızlığını temizle (B-3).
3. Ayrı kart aç: CHECK D'ye `createIdentityUserIn` + ham `identity_create_user` sayımı; ADR-0013 squatting kararı (B-1).
4. `state.sys` rol doğrulaması (B-4) — isteğe bağlı, aynı PR'da olabilir.
5. Ö-1/Ö-3 ve merge: onay; push/merge kararı dal sahibinde.
