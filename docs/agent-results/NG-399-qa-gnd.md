# NG-399 — RLS bekçi (watchdog) sağlamlığı — QA raporu

**Kart:** TASK-MX0HSD3TQXL4R · **Ajan:** qa-gnd · **Dal:** task/ng-399 (origin/dev 302dfa92 tabanlı)
**Platform beyanı:** Linux (WSL Ubuntu 24.04) üzerinde koşuldu. macOS ve Windows koşulmadı: watchdog testleri POSIX process grupları ve SIGKILL kullanıyor (`win32`'de atlanır, CI'da hata verir). Mac/Windows doğrulaması yapılmadı.
**Karar:** Kapı (gate) ve tüm kriterler yeşil; PR taslak olarak açıldı, birleştirilmedi.

## Ne yapıldı

| Kapsam | Yapılan | Durum |
|---|---|---|
| K3-1 dropStrays tek simple-query | `DROP_STRAYS_STEPS` her ifadeyi ayrı sorguyla çalıştırıyor; `withDdlRestoreGuard` restore olarak adım listesi kabul ediyor. Çoklu ifade tek sorgu = tek transaction olduğu için tüm ACCESS EXCLUSIVE kilitler sonuna kadar tutuluyordu. | Yapıldı, testler yeşil |
| K3-2 restore zaman sınırı | Çocuk süreç `SET lock_timeout` (varsayılan 120 s, `DDL_RESTORE_GUARD_LOCK_TIMEOUT` ile değişir) uyguluyor; 150 s'de `unref` edilmiş bir arka plan zamanlayıcısı süreci çıkarıyor (kod 12). | Yapıldı, test yeşil |
| K3-3 ölüm yolu hatası görünür | Hata, `os.tmpdir()/ddl-restore-guard-<pid>.log` dosyasına TEK satır olarak yazılıyor: zaman, pid, aşama, neden, restore adımları, hangi adımda hata olduğu. | Yapıldı, test yeşil |
| K3-4 kilitli restore | `withDdlRestoreGuard(..., locks)` kilitleri çocuğa geçiriyor; çocuk restore'dan önce aynı advisory kilitleri alıyor. Test: kilit başka bir oturumda tutuluyken restore çalışmamalı, serbest kalınca çalışmalı. Mutant "kilitsiz restore" testi kırmızıya düşürüyor. | Yapıldı, mutant kanıtı aşağıda |
| K3-5 kilit kullanımı | NG-183 testi ve intake DDL testleri `INTAKE_DDL_LOCKS` kullanıyor; cookie testleri `COOKIE_CONSENT_RECORD_LOCK`, `system-scope` ve `expert-prereg-app-role` `EXPERT_PREREG_ATTEMPT_LOCK`/`EXPERT_DIRECTORY_POLICY_LOCK` kullanıyor. Kilit sırası: PUBLIC_LEAD → EXPERT_DIRECTORY_POLICY → COOKIE_CONSENT_RECORD → EXPERT_PREREG_ATTEMPT. | Yapıldı (tests/public-intake-append-only.live.test.ts'e DOKUNULMADI, aşağıda) |
| K3-6 (opsiyonel) | Uygulanmadı. Kendi kendini onaran bir `beforeAll`, ön koşulun yakalamak için olduğu kirli DB'yi maskeleyeceği için gereksiz bulundu. | Atlandı, gerekçe bu |

## Kanıt (ham çıktı)

**1. Üç ardışık yeşil koşu (ng399 DB, altı dosya, `RLS_MUTATION_DB=ng399`)** — `ng399-proof.sh` çıktısı:

```
pg_policies md5 before: a4a0345db33ae585209f411043580e30
green-run1: Test Files  6 passed (6)   Tests  65 passed (65)
green-run2: Test Files  6 passed (6)   Tests  65 passed (65)
green-run3: Test Files  6 passed (6)   Tests  65 passed (65)
pg_policies md5 after:  a4a0345db33ae585209f411043580e30
orphan watchdog children: []
orphan fixtures:          []
```

Altı dosya: ddl-restore-guard, rls-verify-system-scope-policy-set, cookie-consent-record, cookie-consent-retention, system-scope, expert-prereg-app-role. `public-intake-append-only.live.test.ts` ilk koşuda (run1, 7 dosya) 19/19 geçti; onu üç koşuya dahil etmedim (`ng399-proof.sh` listesinde yok).

**2. Kill -9 sonrası kilit ve politika kontrolü:** üç koşuda da `kill -9` testleri geçti (control: kill olmadan mutasyon kalır; guard'lı: kill sonrası restore çalışır). `pg_policies` md5 koşu öncesi ve sonrası aynı (`a4a0345d…`). Yetim `ddl-restore-guard-child` ve `ddl-restore-guard-fixture` süreci yok.

**3. K3-4 mutant kırmızı → yeşil** (`mutant-k3-4-red.log`):

```
mutant (DDL_RESTORE_GUARD_LOCKS = []):
 × NG-399 K3-4: the restore waits for the lock the dead test held, then runs
 × NG-399 K3-2/K3-3: a restore that cannot take its lock in time gives up and logs the lock timeout
 Tests  2 failed | 4 passed (6)
revert, yeniden koşu (run2-guard):
 ✓ NG-399 K3-4: the restore waits for the lock the dead test held, then runs 4729ms
 ✓ NG-399 K3-2/K3-3: a restore that cannot take its lock in time gives up and logs the lock timeout 2430ms
 Tests  6 passed (6)
```

**4. Kapı (gate), ikinci koşu** (`gate2.log`, `E2E_PORT=5611`, `RLS_MUTATION_DB=fabrika_test_ng399`):

```
Test Files  650 passed | 4 skipped (654)
Tests  9289 passed | 72 skipped (9361)
i18n:check, rls:check, rls:bypass-check, rls:verify --require-db, db:rls-role: çalıştı
playwright: 742 passed, 22 skipped (27.9m)
açık SystemAlert satırı: 19 · öksüz (orphan) alarm: 0
✅ Öksüz alarm yok
GATE_RC=0
```

`pnpm lint` ve `pnpm typecheck` temiz (lint=0, tsc=0).

**5. Gate'in ilk koşusu (kayıt için):** ilk koşu (`gate.log`) `jobs-enqueue-force.live` dosyasında düştü: "refusing to write on database \"ng399\"". Bu bir kod regresyonu değil; DB adım (`ng399`) izole-DB kuralına uymuyordu. Çözüm: aynı verinin klonu `fabrika_test_ng399` olarak oluşturuldu, `.env` ona yönlendirildi, kapı yeniden koşuldu (yukarıdaki ikinci koşu).

**6. CI:** Henüz yok — PR açıldıktan sonra beklenecek.

## Değişen dosyalar

- tests/helpers/ddl-restore-guard.ts — adım listesi, kilit geçişi
- tests/helpers/ddl-restore-guard-child.mjs — lock_timeout, zaman sınırı, tek satır log
- tests/helpers/ddl-restore-guard-fixture.mts — FIXTURE_LOCKS, FIXTURE_RESTORE
- tests/helpers/test-db-lock.ts — `withTestDbLocks`, `COOKIE_CONSENT_RECORD_LOCK`, `EXPERT_PREREG_ATTEMPT_LOCK`, `INTAKE_DDL_LOCKS`
- tests/ddl-restore-guard.live.test.ts — K3-2/K3-3/K3-4 testleri
- tests/rls-verify-system-scope-policy-set.live.test.ts — K3-1 (`DROP_STRAYS_STEPS`), NG-243/NG-183 kilitleri
- tests/system-scope.live.test.ts — kilit sırası
- tests/cookie-consent-record.live.test.ts — cookie kilidi
- tests/cookie-consent-retention.live.test.ts — cookie kilidi
- tests/expert-prereg-app-role.live.test.ts — attempt kilidi
- docs/agent-results/NG-399-qa-gnd.md — bu rapor

Üretim kodu, `prisma/rls.sql` ve `tests/public-intake-append-only.live.test.ts` değiştirilmedi.

## Riskler

1. **public-intake-append-only.live.test.ts (be-gnd / NG-400):** bu dosya COOKIE ve ATTEMPT kilitlerini almıyor. Bu worktree'de geçti (19/19), ama dev CI'da önceden kırmızı olduğu kaydedildi. NG-400 bu dosyaya iki kilidi eklemeli.
2. **Gate sarmalayıcısının çıkış kodu güvenilmez görüldü:** ilk koşuda log `ELIFECYCLE ... exit code 1` gösterirken sarmalayıcı `GATE_RC=0` yazdı. Bu yüzden karar log içeriğine dayandırıldı (ELIFECYCLE satırı yok, tüm adımlar çalıştı). Kapı sarmalayıcısının (`scripts/gate-lock.mjs`) çocuk süreç hatasını yutup yutmadığı incelenmeli.
3. **Kilit beklemesi:** kapı, ng-400'ün `gate:core` kilidini bekledi (~30 dk). Push sırasında pre-push kancası tam kapıyı yeniden koşacak.
4. **POSIX'e bağlı testler:** kill -9 ve process grupları yalnızca POSIX'te. Windows'ta atlanıyor (CI'da hata).
5. **K3-6 atlandı:** kendini onaran `beforeAll` kirli DB'yi maskelerdi.

## Açık sorular

- `scripts/gate-lock.mjs` çıkış kodu: bir çocuk başarısız olduğunda 0 dönüyor mu? (Lider/altyapı)
- NG-400 ile COOKIE/ATTEMPT kilitlerinin public-intake dosyasına eklenmesi: kim, hangi kartta?

## Sonraki adım

1. Taslak PR açılır (dev hedef), CI izlenir (kırmızı ise ham log ile raporlanır).
2. NG-400 ekibine public-intake-append-only.live.test.ts için COOKIE ve ATTEMPT kilit notu iletilir.
3. Kart review'a alınır; birleştirme yapılmaz.
