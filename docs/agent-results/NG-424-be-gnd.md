# NG-424 — GDPR canlı testi yalnız kendi verisini görsün (be-gnd)

**Kart:** NG-424 · TASK-MX79565UO73F8 · **Dal:** `task/ng-424` (base `dev`) · **PR:** https://github.com/yaslan/nexagrant/pull/506 (taslak, birleştirme yok)
**Commit:** `e36e226d` · **Platform:** Linux (WSL Ubuntu-24.04), Postgres 16 + pgvector (Docker, `fabrika_test_ng424`, port 5524)

Bitti: GDPR canlı testi artık yalnız kendi oluşturduğu hesabı süpürüyor; paralel 5/5 yeşil, mutant kırmızı, tam `pnpm test` 60 s.

## Ne yapıldı
- Kök neden: `tests/gdpr-data-subject.live.test.ts` `purgeDueUsers(30)`'u kapsamsız çağırıyordu. İş tüm `User` tablosunu okuyor; testin guard'ı "tek due kullanıcı benim" diye assert ediyordu. Paralel bir canlı dosyanın bıraktığı due hesap guard'ı kırıyor ve 6 teste yayılıyordu.
- Düzeltme: `purgeDueUsers(gracePeriodDays, options)` içine opsiyonel `onlyUserIds` kapsamı. Varsayılan davranış değişmedi (filtre eklenmez). Boş dizi hiçbir şeye eşleşmez. Test kendi `ids.subject`'ini geçiyor ve `dueCount === 1` assert ediyor; eski guard kaldırıldı.
- Birim testleri: varsayılanda `id` filtresi yok, `onlyUserIds` `in`, boş kapsam `in: []`.
- `vitest.config.mts` ve `task/ng-419`'a dokunulmadı. `afterAll` temizliği zaten vardı (`cleanup()`).

## Kanıt (ham çıktı)

### 1. Kök neden tekrar üretildi (düzeltme öncesi kod, foreign due kullanıcı tohumlandı)
```
× erases the due subject for real and leaves every other tenant intact
AssertionError: expected [ 'u-foreign-due', 'u-subj-c58e5764' ] to deeply equal [ 'u-subj-c58e5764' ]
× leaves no row still carrying the erased id ...
× the erased focal point is detached from the relationship ...
× detaches rather than destroys ...
× no OAuth calendar credential of the erased subject survives
× writes an audit record that does not re-create the erased identifier
Test Files  1 failed (1)
Tests  6 failed | 14 passed (20)
```
Not: Temiz DB'de paralel 1 koşu (öncesi) 1217/1217 yeşil geçti; flake yalnız yabancı due satır varken çıkıyor.

### 2. Düzeltme + yabancı due satır varken (tek başına)
```
Test Files  1 passed (1)
Tests  20 passed (20)
EXIT=0
```

### 3. Mutant (kapsam `where`'den kaldırıldı → kırmızı, sonra geri alındı)
```
× erases the due subject for real and leaves every other tenant intact
AssertionError: expected 2 to be 1 // Object.is equality
Tests  1 failed | 19 passed (20)
RESTORED_OK   (cmp ile birebir)
```

### 4. Paralel tam canlı suite, 5 koşu (`vitest run .live.test`)
| Koşu | Test Files | Tests | Süre | Çıkış |
|---|---|---|---|---|
| 1 | 134 passed / 2 skipped | 1217 passed / 66 skipped | 74.88 s | 0 |
| 2 | 134 passed / 2 skipped | 1217 passed / 66 skipped | 73.79 s | 0 |
| 3 | 134 passed / 2 skipped | 1217 passed / 66 skipped | 72.20 s | 0 |
| 4 | 134 passed / 2 skipped | 1217 passed / 66 skipped | 54.18 s | 0 |
| 5 | 134 passed / 2 skipped | 1217 passed / 66 skipped | 74.03 s | 0 |

Koşulardan önce `u-foreign-due` (40 gün önce talep) tohumlandı. Her koşuda GDPR dosyası yeşil.

### 5. Birim + statik
- `vitest run tests/users-scheduled-deletion.test.ts`: `Tests 17 passed (17)`
- `pnpm lint`: exit 0 · `pnpm typecheck`: exit 0

### 6. Tam `pnpm test`
```
Test Files  689 passed | 4 skipped (693)
Tests  9798 passed | 76 skipped (9874)
EXIT=0 WALL=60s
```
Seri ayar (242 s) ile karşılaştırma: 60 s. Hedef "~67 s bandı" içinde.

### 7. `pnpm gate` (izole DB, `E2E_PORT=3124`)
- Son koşu `EXIT=0`: lint, typecheck, test (689/9798), i18n:check, rls:check, rls:bypass-check, rls:verify --require-db, db:rls-role, e2e (`771 passed`, `24 skipped`), alerts:check ("Öksüz alarm yok").
- Pre-push: `→ veritabanı: 127.0.0.1:5524/fabrika_test_ng424`, aynı tree için önbellek kaydı kullanıldı, push başarılı.
- Not: ilk gate koşusu benim koyduğum 25 dk süre duvarında kesildi (e2e 549/795'te); sahipsiz kalan `next dev` süreçlerini kendi pid'lerimle durdurdum. İkinci koşu, port dolu olduğu için başlamadı; üçüncüsü kilit sırasında temiz koştu.

## Değişen dosyalar
- `src/lib/jobs/tasks/users-scheduled-deletion.ts`: `PurgeDueUsersOptions`, `purgeDueUsers(gracePeriodDays, options = {})`, `where` kapsamı. Varsayılan yol aynı.
- `tests/gdpr-data-subject.live.test.ts`: kapsamlı çağrı, eski guard kaldırıldı.
- `tests/users-scheduled-deletion.test.ts`: 3 birim testi.

## Üretim davranışı
Değişmedi. Opsiyonel parametre yalnız testte kullanılıyor. Silme adımları, `user.delete`, audit ve alarm mantığına dokunulmadı.

## Riskler
- Yan bulgu (kapsam dışı): `tests/e2e/purge-failure-alert-console.spec.ts:83` `purgeDueUsers()`'u kapsamsız çağırıyor. Canlı suite'le paralel koşarsa aynı sınıf sorun çıkabilir. Ayrı kart önerilir.
- `pnpm gate` ~30 dk (e2e tek worker, 795 test). Makine kilidi nedeniyle kuyrukta beklenebilir.

## Açık sorular
Yok.

## Sonraki adım
Patron onayıyla PR #506 birleştirme. CI durumu PR sayfasında; bu rapor yazılırken CI sonucu henüz bilinmiyor.
