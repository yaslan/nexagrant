# NG-413 — runCordisImport catch bloğu koşullu güncellemeye alındı

**Hüküm:** DONE — düzeltme yapıldı, gerçek DB testi ve mutant kanıtı alındı, `pnpm gate` yeşil (exit 0).
**Tip:** düzeltme (bug, NG-408 bulgu 2 — NG-408 review'un devamı)
**Platform:** Linux (WSL2 Ubuntu-24.04, sunucu tarafı). Windows'ta `pnpm install` copy-on-write paniğine girdiği için koşu WSL içinde yapıldı; Windows'ta koşulmadı.

## Ne yapıldı

- `src/lib/k2-cordis/importer.ts`: `runCordisImport` catch bloğu, RUNNING satırını korumasız `prisma.cordisImportRun.update({ where: { runId: runRecord?.runId || 'unknown' } })` ile yazıyordu. Bu, `sweepStaleCordisRuns` tarafından zaten FAILED'a çekilmiş bir koşunun hata metnini import'un kendi hatasıyla ezmesine yol açıyordu. Catch artık #487'deki diğer bitiş yolları gibi `closeRunningRun` (RUNNING-guarded `updateMany`) kullanıyor. Yeni genel helper `closeRunningRun(runId, data)`: `runId` yoksa (`isPresentId`) hiçbir şey yapmaz (undefined runId'nin where'den düşüp tüm RUNNING satırları etkilemesini engeller); `count !== 1` ise `logger.warn` yazar. `finishRunningRun` bu helper'a dayanır.
- `tests/cordis-import-catch-guard.live.test.ts` (yeni): gerçek DB'de iki senaryo. (1) Bozuk zip ile import; sweep, import'un `recordRawFetch` çağrısı sırasında (RUNNING iken) çalışır; beklenen: status FAILED, hata metni `/^Stale RUNNING:/`, `finishedAt` = sweep zamanı. (2) Sweep'siz başarısız import: FAILED, hata import'un kendi hatası, `Stale` değil. İzole DB ve `usedDatabaseName` guard'ı kullanır; `fabrika` DB'sinde kendini atlar.
- `tests/live-suite-shared-db-guard.test.ts`: yeni live dosya USED_CONNECTION listesine eklendi.
- `tests/cordis-csv.test.ts`: 3 assertion'daki uyarı metni `at finish` → `at close` (helper'ın yeni mesajı).

## Kanıt (ham çıktı)

### 1) Mutant kırmızı (korumasız catch geri konuldu)

Komut: `node /tmp/ng413-mutant.js` (catch bloğunu eski korumasız `update` ile değiştirir), sonra `pnpm exec vitest run tests/cordis-import-catch-guard.live.test.ts`. Ham çıktı: `/tmp/ng413-mutant-full.log` (WSL).

```
== fixed hash: ffb010bf6325a1b6
== mutant hash: 8af4a1342195bda3
== RUN mutant
     × a run the sweep closed keeps the sweep FAILED status and error when the import then throws 67ms
     ✓ a RUNNING run that throws is closed as FAILED with the import error (no sweep) 16ms
 FAIL  tests/cordis-import-catch-guard.live.test.ts > runCordisImport catch path (NG-413) > a run the sweep closed keeps the sweep FAILED status and error when the import then throws
AssertionError: expected 'FILE_ENDED' to match /^Stale RUNNING:/
     99|     expect(row.status).toBe('FAILED');
 Test Files  1 failed (1)
      Tests  1 failed | 1 passed (2)
MUTANT_RUN_EXIT=1
```

Mutant, sweep'in yazdığı "Stale RUNNING" hata metnini import'un `FILE_ENDED` hatasıyla ezdiğini gösteriyor; test bunu yakalıyor.

### 2) Düzeltme yeşil (importer geri yüklendi, hash `ffb010bf6325a1b6` ile aynı)

```
== restored hash: ffb010bf6325a1b6
== RUN fixed
[WARN] [k2-cordis] run was no longer RUNNING at close; its status was left as it was {"runId":"cmx405z8f0000fsfswwzh17r1","attemptedStatus":"FAILED"}
 ✓ tests/cordis-import-catch-guard.live.test.ts (2 tests) 120ms
 Test Files  1 passed (1)
      Tests  2 passed (2)
FIXED_RUN_EXIT=0
```

### 3) Birim/entegrasyon tam koşu (düzeltme ile, gate öncesi)

```
 Test Files  667 passed | 4 skipped (671)
      Tests  9487 passed | 76 skipped (9563)
```

### 4) `pnpm gate` (E2E_PORT=3113, DB `fabrika_test_ng413` @ 127.0.0.1:5613) — son koşu

Log: `/home/aslan/ng413-gate.log` (WSL, temizlenmiş kopya `/tmp/ng413-gate-clean.log`).

```
 Test Files  667 passed | 4 skipped (671)
      Tests  9487 passed | 76 skipped (9563)
✅ i18n check passed: both catalogs agree, every key used in src/ resolves, and no file gained hard-coded text.
✅ SUCCESS: All 70 tenant-scoped models have RLS policies registered.
✅ SUCCESS: no new tenant bypass. 0 call site(s) allowed with a recorded reason, 75 on the sanctioned cross-tenant path, 0 still owed.
✅ 70 kiracıya özel tabloda politika yerinde ve izolasyon fabrika_app rolüyle GERÇEKTEN ölçüldü: okuma ve yazma, kiracı sınırında reddedildi.
  750 passed (26.5m)   [22 skipped]  (e2e)
✅ Öksüz alarm yok: her açık alarm ya bir tenant adı taşımıyor ya da yaşayan bir tenant’ı gösteriyor.
GATE_EXIT=0 2026-12-01T04:12:30+03:00
```

Gate zinciri `&&` ile bağlı olduğu için exit 0, lint + typecheck + test + i18n + rls + rls:bypass + rls:verify + e2e + alerts:check adımlarının tamamının geçtiği anlamına gelir.

## Koşu sırasında yaşanan aksaklıklar (kod etkisi yok)

- İlk gate koşusu `timeout 3000` (50 dk) ile sarılmıştı; makine çapı kilit kuyruğu (ng-48) beklemesi bu süreye dahildi ve e2e'nin ortasında `GATE_EXIT=124` ile kesildi. Sarmalayıcı `timeout 10800`'e çıkarıldı (NG-363 notu: zaman aşımı kilit beklemesini kapsamalı).
- İkinci denemede `E2E_PORT=3113` başka bir süreç tarafından (benim yetim `next dev` sunucum, önceki koşudan) işgal edildi; gate port'u reddetti. Yetim süreç yalnız cwd'si `wt/ng-413` olan benim süreçlerimdi, sonlandırıldı. Başka ajanların süreçlerine (ng-48, ng-47, ng-412) dokunulmadı.
- Çalışma ağacında 31 dosya "M" görünüyor; 26'sı yalnız satır sonu (CRLF/LF) farkı (önceki WSL kurulumundan kalan), içerik değişikliği yok. Commit'e yalnız gerçek 3 dosya ve yeni test dosyası girecek.

## Değişen dosyalar

- `src/lib/k2-cordis/importer.ts` (catch bloğu → `closeRunningRun`; helper eklendi)
- `tests/cordis-import-catch-guard.live.test.ts` (yeni)
- `tests/live-suite-shared-db-guard.test.ts` (+1 satır)
- `tests/cordis-csv.test.ts` (3 assertion metni)
- `docs/agent-results/NG-413-coe-gnd.md` (bu dosya)

## Riskler

- Canlı test gerçek DB gerektirir; CI'da (`GITHUB_ACTIONS`) DB yoksa `skipOrFailInCi` ile başarısız olur (sessiz atlanmaz) — bu bilinçli.
- `closeRunningRun` `count !== 1` durumunda yalnız `logger.warn` yazar; satırın zaten başka bir yol tarafından kapatılmış olması normal kabul edilir. Sessiz kalmaz ama işi de durdurmaz.

## Açık sorular

- Yok.

## Sonraki adım

- Taslak PR (`task/ng-413` → `dev`, merge yok); kart `review`'a alınır.
