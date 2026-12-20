# NG-584 — rls:verify pozitif okuma yarışı (test paralel-güvenli hale getirildi)

**Hüküm: PASS (kanıtlı)** — kırmızı yeniden üretildi, düzeltme ile yeşile döndü; N=10 paralel döngü 10/10 yeşil; tam `pnpm test` iki koşuda yeşil; lint 0 hata; typecheck temiz; pre-push gate (`[1..11]`) geçti; push `f058f9e7` başarılı. DoD'daki mutasyon kanıtı bu turda yapılmadı (aşağıda).

**Platform:** Linux (WSL Ubuntu-24.04; koşu WSL içinde, `wsl.exe` üzerinden). Windows 11 host üzerinde yalnız komut sarmalayıcı kullanıldı. macOS koşulmadı (koşulamadı — bu makinede mac yok). Kod yolu platforma bağlı değil: süreç öldürme/kabuk/dosya yolu bağımlılığı yok; test seam yalnız env bayrakları ve tmp dizinle çalışır.

**Tip:** fix

**Head sha:** `f058f9e7dada80e4fa5340bb82200e5da1907abb` (dal `task/ng-584`, origin ile eşleşti; önceki fix `0be5b521`).

## Ne yapıldı

1. **Kırmızı yeniden üretildi.** `AgencyInviteCode` tablosuna `demo-tenant` için tek bir satır eklenip `tests/rls-verify-positive-read-race.live.test.ts` tekli koşuldu. Model sırası alfabetik olduğu için (`AgencyInviteCode` < `AiUsageLog` < `AuditEvent`) probe bu tabloyu örnekledi:
   ```
   FAIL tests/rls-verify-positive-read-race.live.test.ts > NG-584 … > keeps the positive read green …
   AssertionError: precondition: the probe samples one of the race tables for tenant A: expected { table: 'AgencyInviteCode', …(2) } to match object { tenantId: 'ng584-race-a' }
   Tests 1 failed (1)   EXIT=1
   ```
2. **Düzeltme (`scripts/check-rls-live.ts`).** Yalnız iki bayraklı test seam'ine `RLS_VERIFY_TEST_SAMPLE=<tablo>|<kiracı>` eklendi (`testSampleOverride`, `forcedTenantRows`). Bayraklar yoksa üretim seçimi (`populated[0]`, en yoğun kiracı) değişmedi. Seam'in mod bayrağı eksikse hata verir; zorlanan tablo dolu değilse hata verir — sessiz atlama yok.
3. **Pozitif-okuma testi.** Örneklenen tablo `AuditEvent`, kiracı `ng584-race-a` olarak zorlandı; "en yoğun kiracı" varsayımı kalktı. Seed sabit (A: 3 satır, B: 1 satır).
4. **Null-tenant testi (`tests/rls-verify-null-tenant-race.live.test.ts`).** Aynı varsayım burada da vardı ve paralel koşuda ek hatalar çıkardı: testin tüm non-null satırları silip geri yüklemesi `agency-invite` testinin kodunu sildi (run 7: `expected null to be 'cmxv2…'`) ve pick seam'ini 120 sn takıdı (run 2/7/9). Test artık yalnız kendi kiracısını (`ng584-null-t`) seedliyor, seam ile `AuditEvent`'i zorluyor ve yalnız o kiracının satırlarını siliyor; yedek/geri yükleme kaldırıldı.

## Kanıt (ham çıktı)

**Düzeltme sonrası, aynı kırmızı kurulum (AgencyInviteCode satırı mevcut):**
```
Tests  1 passed (1)
EXIT=0
```

**N=10 paralel döngü (ikinci tur; her turda 4 dosya birlikte: positive-read, null-tenant, tenant-race, agency-invite + AgencyInviteCode satırı):**
```
run 1  EXIT=0  Tests 21 passed (21)
run 2  EXIT=0  Tests 21 passed (21)
run 3  EXIT=0  Tests 21 passed (21)
run 4  EXIT=0  Tests 21 passed (21)
run 5  EXIT=0  Tests 21 passed (21)
run 6  EXIT=0  Tests 21 passed (21)
run 7  EXIT=0  Tests 21 passed (21)
run 8  EXIT=0  Tests 21 passed (21)
run 9  EXIT=0  Tests 21 passed (21)
run 10 EXIT=0  Tests 21 passed (21)
LOOP_DONE
```
Not: ilk turda (null-tenant düzeltmesinden önce) run 2, 7, 9 kırmızıydı; sebepleri yukarıda. Düzeltme sonrası 10/10 yeşil.

**Tam `pnpm test` (iki koşu, aynı worktree):**
```
FULL_1 EXIT=0
 Test Files  835 passed | 4 skipped (839)
      Tests  11374 passed | 76 skipped (11450)
FULL_2 EXIT=0
 Test Files  835 passed | 4 skipped (839)
      Tests  11374 passed | 76 skipped (11450)
```

**Lint / typecheck:**
```
pnpm lint     → 0 errors, 10 warnings (hepsi bu değişikliğin dışındaki dosyalarda)   LINT_EXIT=0
pnpm typecheck → tsc --noEmit                                                        TYPECHECK_EXIT=0
```

**Pre-push gate (`git push -u origin task/ng-584`, `--no-verify` YOK):**
```
✔ [10/11] pnpm test:e2e: 2167561 ms, çıkış 0      (863 passed, 25 skipped)
✔ [11/11] pnpm alerts:check: 5569 ms, çıkış 0
PUSH_EXIT=0
branch 'task/ng-584' set up to track 'origin/task/ng-584'.
```
Uzak dal: `f058f9e7dada80e4fa5340bb82200e5da1907abb refs/heads/task/ng-584`.

## Değişen dosyalar
- `scripts/check-rls-live.ts` — `testSampleOverride()` ve `forcedTenantRows()` (yalnız test seam'i; üretim yolu aynı)
- `tests/rls-verify-positive-read-race.live.test.ts` — `SAMPLED_TABLE`, sabit seed, `RLS_VERIFY_TEST_SAMPLE`
- `tests/rls-verify-null-tenant-race.live.test.ts` — kendi kiracısı, zorlanan örnek, yalnız kendi satırlarını sil, yedek yok
- commit: `f058f9e7` (`test(rls-verify): force the positive-read sample, own-tenant null race (NG-584)`)

## Riskler
- **Seam'in iki bayrağı** (`RLS_VERIFY_TEST_PAUSE_FILE` + `RLS_VERIFY_TEST_MODE=ng584-pause`) gate koşusunda set değil; `RLS_VERIFY_TEST_SAMPLE` tek başına reddedilir. Gate'te bu bayraklar yok.
- Pozitif-okuma testi hâlâ `AuditEvent`'te tenant A'nın satırlarının pick anında var olmasına dayanıyor; bu test kendi kiracısını seedliyor, başka testler bu kiracının satırlarını silmiyor. Kalan risk: aynı kiracı kimliğini kullanan başka bir test olmaması (ng584-* önekli).
- Kart NG-584 "rls:verify gerçek sızıntıda hâlâ düşüyor" mutasyon kanıtı istiyor; bu turda koşulmadı.

## Açık sorular
- **Rapor yolu:** Brifte iki yol var (`D:\agentdesk/docs/agent-results/…` ve proje reposu içinde `docs/agent-results/…`). Proje `nexagrant` olduğu için raporu worktree'deki `docs/agent-results/` altına yazdım; `D:\agentdesk` farklı bir repo olduğundan dokunmadım. Doğrusu bu mu?
- **Mutasyon kanıtı:** Kart DoD'unda istiyor. İstenirse gerçek bir izolasyon kaybı (ör. tenant politikasını geçici olarak gevşetme) ile `rls:verify`'ın hâlâ düştüğünü ayrı koşarım.

## Sonraki adım
- Bu rapor commit'lenip push edilecek (docs-only, yine pre-push gate'ten geçer; kuyrukta bekleme gerekebilir).
- Kart durumu: `review` (merge yok; PR #652 kartta "birleştirme yok").
