# NG-419 — NG-418 incelemesinin beş bloke olmayan riski (coe-gnd)

**Platform:** Linux/WSL, sunucu tarafı (Node/TypeScript, Postgres 16 + pgvector). Canlı testler izole `fabrika_test_ng419` DB'sinde (port 5562, `ng419-pg`); paylaşılan `fabrika` DB'sine ve 3000 portuna dokunulmadı.
**Dal:** `task/ng-419` · **PR:** #503 (taslak, base `dev`) · **Commit'ler:** `1293c0ac`, `016a89bb`

## Ne yapıldı

| # | Risk (NG-418 incelemesi) | Çözüm | Kanıt |
|---|---|---|---|
| 1 | Başarılı fan-out sonrası stale alarmı açık kalıyordu | `markFanoutOk` başarılı `markOk` sonrası `resolveAlerts` ile `…-stale` dedupe anahtarını kapatır | `tests/call-changes-stale.live.test.ts` "successful run closes the stale alarm" |
| 2 | Eşik 48 saat | `CALL_CHANGE_STALE_HOURS = 36`; günlük koşu 02:00 UTC, sweep 04:15 UTC | canlı testte 24/36 saat alarm yok, 48/72 saat alarm var |
| 3 | İ eşleşmesi collation'a bağlıydı | `lower(replace("topicId" COLLATE "C", 'İ', 'i'))`; `COLLATE "C"` altında da test | `tests/call-changes-turkish-i.live.test.ts` (3/3 geçti) |
| 4 | İş hiç koşmazsa alarm çıkmıyordu | `alertIfFanoutStale` alerts-sweep içinden bağımsız çağrılır | `src/lib/jobs/tasks/alerts-sweep-fanout.test.ts` + canlı "never-run sweep alarm" testi |
| 5 | Legacy heartbeat (`meta.lastOkAt` yok) test edilmemişti | `resolvedAt` fallback'i canlı testle kapsandı | `tests/call-changes-stale.live.test.ts` legacy satır testi |
| 6 (ek, kullanıcı onaylı) | Canlı testler paylaşılan DB'de birbirini bozuyordu | `vitest.config.mts`: canlı dosyalar ayrı projede `fileParallelism: false`; birim projesi paralel kalır | aşağıda tam koşu çıktısı |

## Kök neden (ek madde 6)

`tests/gdpr-data-subject.live.test.ts` tüm `User` tablosunda `deletionRequestedAt` 30+ gün önce olan satırları tarıyor ve `toEqual([ids.subject])` bekliyor. `tests/auditevent-immutable.live.test.ts` (`USER_ERASED`, 31 gün önce) ve `tests/stale-relationship-reminder.live.test.ts` (`U.gone`) aynı tabloya satır yazıyor. Paralel koşuda bu satırlar gdpr taramasına giriyor ve test düşüyordu (önceki pre-push'ta `[u-subj, …(1)]` fazlalığı). Düzeltme: canlı dosyalar tek tek koşar; birim testleri paralel kalır. Ek kanıt: izole DB'de koşu öncesi `deletionRequestedAt IS NOT NULL` sayısı 0 (artık veri yok) — sorun kalıcı artıktan değil, eş zamanlı dosyalardan.

## Kanıt (ham çıktı)

**Mutant M3 (İ fold'unu kaldır) — kırmızı, yeniden üretildi:**
```
--- mutated fold line:
478:      AND lower("topicId" COLLATE "C") IN (${Prisma.join(foldKeys)})`);
     ✓ both the exact İ spelling and the lowercase spelling are flagged 25ms
     × an opportunity stored with the dotted İ is matched by an ASCII change identifier 11ms
     ✓ under COLLATE "C" lower() keeps İ, and lower(replace(...)) folds it to the lowercase key 1ms
AssertionError: expected 'crwp-i-ng417i-0h6gr4kp' to be 'crwp-i-ascii-ng417i-0h6gr4kp' // Object.is equality
      Tests  1 failed | 2 passed (3)
[restored: identical to backup]
```
Aynı dosya, mutant yokken: `Tests 3 passed (3)`.

**Diğer mutantlar (M1, M2, M4, M5):** Önceki oturumda kırmızı olarak gözlendi; bu oturumda ham çıktıları yeniden üretilmedi. Yeniden koşturulabilir (`scratchpad/mutants.sh`); bu rapor onları kanıtlı saymaz.

**Tam birim + canlı koşu (vitest proje yapısıyla, `016a89bb` öncesi çalışma ağacı):**
```
 Test Files  681 passed | 4 skipped (685)
      Tests  9692 passed | 76 skipped (9768)
Duration  245.85s
UNIT3_EXIT=0
```

**Pre-push kapısı (`git push` → gate:core + e2e), `016a89bb`:**
```
 Test Files  681 passed | 4 skipped (685)
      Tests  9692 passed | 76 skipped (9768)
753 passed (26.7m)
1293c0ac..016a89bb  task/ng-419 -> task/ng-419
PUSH_EXIT=0
```

**Dal birleşebilirliği:** `git diff --stat origin/dev...HEAD` → 9 dosya (`docs/DATA_MODEL.md`, `src/lib/calls/call-changes.ts`, `src/lib/jobs/tasks/alerts-sweep-fanout.test.ts`, `src/lib/jobs/tasks/alerts-sweep.ts`, 3 canlı + 1 birim test, `vitest.config.mts`). `git merge-tree` çakışma vermedi. Dal `origin/dev`'in 342 commit gerisinde; PR farkı üç-nokta olduğu için etkilenmiyor.

**CI (PR #503):** `build-and-test`, `cordis-worker`, `i18n-audit`, `lighthouse-a11y` başladı (pending) — bu rapor yazılırken henüz yeşil değil.

## Değişen dosyalar

- `src/lib/calls/call-changes.ts` — stale kapanışı, 36 saat, `alertIfFanoutStale`, İ fold
- `src/lib/jobs/tasks/alerts-sweep.ts` — bağımsız stale kontrolü
- `src/lib/jobs/tasks/alerts-sweep-fanout.test.ts` (yeni)
- `tests/call-changes.test.ts`, `tests/call-changes-alerts.test.ts`, `tests/call-changes-stale.live.test.ts`, `tests/call-changes-turkish-i.live.test.ts`
- `docs/DATA_MODEL.md` — eşik, zamanlama, kapanış, C-collation notu
- `vitest.config.mts` — canlı dosyalar seri proje (kapsam dışı dosya; kullanıcı onayıyla, gerekçe yukarıda)

## Riskler

- **Canlı testler artık seri:** tam koşu süresi değişmedi (245 s); yine de canlı dosya sayısı arttıkça süre uzayabilir.
- **Mutant kanıtı kısmi:** M1, M2, M4, M5 için bu oturumda ham çıktı yok (yukarıda belirtildi).
- **Kuyruk gecikmesi:** Kapı makine çapında tek kilit; ng-422 ve sync283 pushları nedeniyle push yaklaşık 1 saat bekledi.
- **Dev'in gerisi:** 342 commit; merge öncesi `dev` ile senkron gerekebilir.

## Açık sorular

- `vitest.config.mts` değişikliği kart kapsamında değildi; PR'da kalması mı yoksa ayrı bir kart mı açılsın?

## Sonraki adım

1. CI (PR #503) yeşil olana kadar izle; kırmızı ise nedenini ham çıktıyla raporla.
2. Bu rapor commit'lenip push edilir (pre-push kapısı yeniden koşar).
3. Kart TASK-MX5Q7QWXXHQBY: `review` (DoD kanıtlı işaretlerle).
4. `docker rm -f ng419-pg` (iş bitince).
