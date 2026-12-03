# NG-423 — Çağrı değişikliği yayılımı: hiç başarılı koşmamış iş için stale alarmı

**Kart:** TASK-MX76PDY8JTYPZ · **Dal:** `task/ng-423` (base `dev` @ `61df68d6`, PR #503 birleşmiş) · **Ajan:** coe-gnd
**Hüküm:** TAMAM — tüm kabul kriterleri koşuyla doğrulandı; taslak PR açıldı, birleştirme yok. crw-gnd incelemesi bekleniyor.

## Ne yapıldı

1. **Sinyal seçimi (gerekçe):** "hiç başarılı olmamış" yayılım için beklenen başlangıç anı, graphile-worker'ın `graphile_worker._private_known_crontabs.known_since` değeri (`identifier = 'k1-daily-calls'`).
   - Gerekçe 1: `known_since` yalnız bir kez yazılır. graphile-worker kaynağında (`node_modules/graphile-worker/dist/cron.js:151-154`) `INSERT ... ON CONFLICT DO NOTHING`; yeniden başlatma değeri değiştirmez. Yani "ilk kayıt anı" güvenilir bir sinyal.
   - Gerekçe 2: heartbeat satırını yalnız `k1-daily-calls` cron'u yazar. `tr_agency_calls` için `SCHEDULE`'da ayrı bir cron yok; onu beklenen-başlangıç kaynağı yapmak yanlış olurdu.
   - `ScheduledJob.missedTickAlert` **reddedildi**: kart bu bayrağın "hiçbir yerde okunmadığını" yazıyor, ama bu artık doğru değil. `src/lib/jobs/schedule.ts` `findMissedTicks` içinde (`if (!job.missedTickAlert) continue;`) okunuyor ve `job-queue-health` tarafından kullanılıyor. Bayrağı yeni kontrole bağlamak `findMissedTicks`'in zaten yaptığı işi ikinci kez yapardı. DATA_MODEL'de düzeltildi.
   - Kart `src/modules/**/call-changes.ts` diyor; gerçek dosya `src/lib/calls/call-changes.ts`. Kod orada.
2. **`alertIfFanoutStale`** (`src/lib/calls/call-changes.ts`): heartbeat yoksa ve `scheduledSince` verilmişse, `known_since` 36 saatten eskiyse aynı stale `SystemAlert` üretilir (aynı `dedupeKey`, yeni alarm tipi yok, `meta.never = true`, `meta.neverOkSince`). Eşik `<=` kuralı aynen. `scheduledSince` yoksa ya da satır yoksa / okunamazsa alarm yok ve hata yalnız loglanır. Kapanış yolu (`markFanoutOk` → `resolveAlerts`) değişmedi.
3. **`carryCallChanges`** sync yolunda varsayılan olarak `scheduledSinceFromWorker` kullanır (`options.scheduledSince` ile ezilebilir).
4. **EK MADDE (crw-gnd NG-419 Risk 2):** `alerts-sweep.ts`'te `runAlertsSweep(sweep, checkFanout)`. Stale kontrolü `finally` içinde; sweep hata fırlatsa da koşar. Sweep'in hatası aynen yayılır (iş başarısız olur). Kontrolün kendi hatası yalnız loglanır, sweep hatasını gizlemez.
5. **Testler:**
   - `tests/call-changes-stale.live.test.ts`: "hiç çalışmamış" testi kart gereği güncellendi (eski: "alarm yok"). Yeni (a) 48 sa → alarm açık, (b) 12 sa → alarm yok, (c) ilk başarılı koşu → alarm kapalı.
   - `tests/call-changes-never-ok.test.ts` (yeni): sahte heartbeat ile birim testleri (48 sa alarm, 12 sa yok, tam 36 sa yok, okuyucu yok, okuyucu satır bulamadı, okuyucu hata verdi, ilk başarı kapatır + sonraki koşu sessiz).
   - `src/lib/jobs/tasks/alerts-sweep-fanout.test.ts`: `known_since` okuyucusunun bağlandığı kontrolü; sweep fırlatınca kontrol yine koşar; sweep hatası kontrol hatasıyla değişmez; başarılı sweep çıktısı döner.
6. **DATA_MODEL.md:** kayıp alarmı paragrafı güncellendi; "açık soru K2-a" kapatıldı; `known_since` kaynağı, sweep `finally` davranışı ve `missedTickAlert`'in kullanım yeri yazıldı.

## Kanıt (ham çıktı)

Canlı DB: izole Postgres konteyneri `ng423-pg`, port `127.0.0.1:55423`, DB adı `fabrika_test_ng423` (CLAUDE.md "Worktree'de gate" ve test korumasının `fabrika_test_ng<n>` kuralı). `pnpm db:setup` → `db-setup: done (127.0.0.1:55423/fabrika_test_ng423)`.

Canlı test (gerçek DB):
```
tests/call-changes-stale.live.test.ts (11 tests) — Tests 11 passed (11)
```

Birim testleri (yeni + ilgili):
```
Test Files 3 passed (3)
Tests 27 passed (27)
```
(`call-changes-never-ok`: 7, `alerts-sweep-fanout`: 6, `call-changes-alerts`: 14)

Tam paket (`pnpm test`, izole DB):
```
Test Files  691 passed | 4 skipped (695)
Tests  9821 passed | 76 skipped (9897)
EXIT=0
```

`pnpm lint` → `LINT=0`; `pnpm typecheck` → `TC=0`.

### Mutant kanıtı (`cmp` ile geri yüklendi)

Mutant A — `if (!scheduledSince) return;` yerine `if (!scheduledSince || true) return;` (never-ok alarmı susturulur):
```
× scheduled 48 h ago, never succeeded: one error alert, marked as never-ok
× a first success after the never-ok alert closes it, and the next run raises nothing
FAIL tests/call-changes-never-ok.test.ts
```

Mutant B — `await checkFanout();` yerine `void checkFanout;` (finally'de stale kontrolü atlanır):
```
× runs the stale check on every sweep, with the default heartbeat and seenBy alerts-sweep
× NG-423: the stale check passes the worker known_since reader
× a sweep that throws still runs the check, and the sweep error still reaches the job
× a failing check after a throwing sweep does not replace the sweep error
× a successful sweep returns its output and the check runs once
```
Geri yükleme: `RESTORED_OK` (dosyalar önceki haline `cmp` ile birebir eşit).

### Ek not (test kirliliği)
Mevcut `tests/call-changes-alerts.test.ts` içinde, `heartbeat` mock'u ile çağrılan `carryCallChanges` artık varsayılan `known_since` okuyucusunu çağırıyor; mock Prisma'da `$queryRaw` olmadığı için log'a `db.$queryRaw is not a function` düşüyor. Testler geçiyor; hata yakalanıp loglanıyor. Üretimde yol doğru (gerçek Prisma).

## Değişen dosyalar

- `src/lib/calls/call-changes.ts` — `FANOUT_SCHEDULED_JOB_ID`, `ScheduledSince`, `scheduledSinceFromWorker`, `alertIfFanoutStale` (4. parametre), `carryCallChanges` (`scheduledSince` seçeneği)
- `src/lib/jobs/tasks/alerts-sweep.ts` — `runAlertsSweep` (finally), `alertsSweepTask` bunu kullanır
- `tests/call-changes-stale.live.test.ts` — never-ok testi (a/b/c)
- `tests/call-changes-never-ok.test.ts` — yeni birim testleri
- `src/lib/jobs/tasks/alerts-sweep-fanout.test.ts` — sweep wiring + finally testleri
- `docs/DATA_MODEL.md` — stale alarm paragrafı
- `docs/agent-results/NG-423-coe-gnd.md` — bu dosya

Değişmeyen (kart kuralı): `CALL_CHANGE_STALE_HOURS = 36`, Türkçe katlama SQL'i, `vitest.config.mts`, K1/K2 çekici akışı.

## Platform beyanı

Koşu **Linux (Ubuntu-24.04, WSL2)** üzerinde yapıldı: test, lint, typecheck, `pnpm db:setup`, izole Postgres (Docker). Dokunulan kod platforma bağlı değil (süreç öldürme, dosya yolu, kabuk yok); Windows/macOS'ta aynı davranış beklenir, ayrıca koşulmadı.

## Riskler

- **Davranış değişikliği (sweep):** Önceden stale kontrolünün bir yazma hatası iş hatası üretirdi; artık yalnız loglanır. Gerekçe: kontrolün hatası iş sonucunu değiştirmemeli, ama bu, bir stale alarmının yazılamadığını bir sonraki güne kadar görünmez kılar. Crw-gnd incelemesinde bu karar değerlendirilsin.
- **Yeni kurulum yanlış alarm riski:** `known_since` 36 saatten eski olan ama hiç başarılı olmamış bir yayılım alarm üretir. Bu hedeflenen davranış; ama `known_since` DB sıfırlanmadığı sürece kurulumdan sonra ilk 36 saat sessiz.
- **`known_since` DB sıfırlamasında:** `db:setup` ile yeniden kurulan DB'de `known_since` yenilenir; bu bir stale alarmını 36 saat ertelemek anlamına gelir. Kabul edilebilir (yeni kurulum).
- **Test kirliliği:** yukarıdaki `$queryRaw` logları gürültü; ileride unit test mock'una `$queryRaw` eklenebilir.

## Açık sorular

- `tr_agency_calls` yayılımının bir zamanlaması var mı? Şu an yalnız `k1-daily-calls` cron'u tanımlı; tr-agency yalnız manuel/başka bir tetikleyiciyle çalışıyorsa, onun hiç başarılı olmaması bu kontrolle yakalanmaz (kapsam dışı; karar gerekir).
- `vitest.config.mts` (canlı testlerin seri koşumu) kapsam dışı; ayrı karar bekliyor (kart).

## Sonraki adım

1. crw-gnd incelemesi (DoD: ONAY).
2. Patronun taslak PR onayı; birleştirme patron onayıyla.
3. `pnpm gate` pre-push kancasıyla tam çalışır (taslak PR öncesi).
