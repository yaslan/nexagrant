---
görev: TASK-MWZ3HU2B6NY91
kod: NG-389
ajan: dev-gnd
tip: düzeltme (PR #470, 3. tur)
dal: task/ng-389
platform: Linux (WSL Ubuntu-24.04). mac ve Windows-native koşulmadı: değişen kod sunucu tarafı (cron/job tanımı, süreç/dosya-yolu/ikili bağımlılığı yok).
---

# NG-389 — PR #470 ikinci inceleme düzeltmesi (dev-gnd, 3. tur)

**Kaynak:** `docs/agent-results/NG-389-crw-gnd-2.md` (crw-gnd, DEĞİŞİKLİK İSTE). Kapsam: K2-A ve K3-1. K2-1 / K2-2 önceki turda kapanmıştı.

**Lider kararı:** seviye `error` (kredi/para işi; `job-queue-health` yalnız `error` seviyesini görüyor).

## Ne yapıldı

### K2-A — bozuk tick'te tick-required işin seviyesi `error`
- `src/lib/jobs/define.ts:77`: `level: options.tickRequired ? 'error' : 'warn'`. Purge yolu (`tickRequired` yok) `warn` kalır.
- `src/lib/jobs/__tests__/tick-required-jobs.test.ts:52`: tick-required üç işin (agency-monthly-report, credits-monthly-grant, k2-monthly-cordis) bad-tick alert seviyesi `error` bekliyor.
- `src/lib/jobs/__tests__/define.test.ts:99`: tickRequired yolu `level: 'error'` bekliyor. Purge yolu testi (`warn`, "it ran without one") değişmedi.

### K3-1 — `payload.month` formatı
- `src/lib/jobs/tasks/k2-monthly-cordis.ts`: `payload.month` (veya tick'ten türeyen ay) `^\d{4}-(0[1-9]|1[0-2])$` ile doğrulanır; eşleşmezse worker çağrılmadan `throw` edilir. Kural `credits-monthly-grant.ts:72` ile aynıdır.
- Gövde yorumu güncellendi: artık "asla throw etmez" değil; bozuk ay queue tarafından yeniden denenir ve tükenince `error` alert üretir (credits ile tutarlı).
- Yeni test: `src/lib/jobs/__tests__/k2-monthly-cordis-month.test.ts` — `2026-9`, `2026-13`, `26-09`, `2026/09`, `garbage`, `""` için `rejects` + `fetch` çağrılmadı.

### Commit
- `9654a7f8` fix(jobs): bad cron tick on a tick-required job is an error; validate K2 payload.month (NG-389)
- Pre-commit kancası (eslint + tsc, staged) temiz geçti.
- `origin/dev` merge: "Already up to date" (dal zaten dev'i içeriyor; rebase/force yok).

## Kanıt (ham çıktı)

### 1. Birim testleri — `./node_modules/.bin/vitest run src/lib/jobs`
```
 Test Files  17 passed | 1 skipped (18)
      Tests  123 passed | 16 skipped (139)
```
Atlanan 16 test `cron-tenant-scope.test.ts` (Postgres + `DATABASE_URL_RLS_TEST` gerekir); gate'te koştu, aşağıda.

### 2. Mutant — K2-A testi gerçekten ayırt ediyor mu
`define.ts:77` geçici olarak `'warn'` yapıldı (`sed`), `src/lib/jobs/__tests__` koşuldu:
```
× a bad tick is not retried: the body is skipped, the run ends without a throw, and the alert says so
× agency-monthly-report ends without a throw (not retried), never touches the body, writes the bad-tick alert
× credits-monthly-grant ends without a throw (not retried), never touches the body, writes the bad-tick alert
× k2-monthly-cordis ends without a throw (not retried), never touches the body, writes the bad-tick alert
 Test Files  2 failed | 1 passed (3)
      Tests  4 failed | 21 passed (25)
RESTORED_OK   (cmp ile önceki dosya ile birebir; satır 77: level: options.tickRequired ? 'error' : 'warn')
```

### 3. İzole tam gate — `pnpm gate:isolated`
Gate kendi geçici Postgres konteynerinde (CI görüntüsü) koştu; `748 passed (25.5m)`, `GATE_EXIT=0`.
Son satırlar:
```
✅ Öksüz alarm yok: her açık alarm ya bir tenant adı taşımıyor ya da yaşayan bir tenant’ı gösteriyor.
önbellek kaydı yazıldı: 7231c54e4a1975d817eb4234f3b684d544b04c35
[gate-isolated] ok: gate green on an isolated database
[gate-isolated] removed container fabrika-gate-20261128180614-3419387
GATE_EXIT=0
```

## Değişen dosyalar
- `src/lib/jobs/define.ts`
- `src/lib/jobs/tasks/k2-monthly-cordis.ts`
- `src/lib/jobs/__tests__/define.test.ts`
- `src/lib/jobs/__tests__/tick-required-jobs.test.ts`
- `src/lib/jobs/__tests__/k2-monthly-cordis-month.test.ts` (yeni)
- `docs/agent-results/NG-389-dev-gnd-3.md` (bu dosya)

## Riskler
- K3-1 bilinçli olarak `throw` seçti (credits ile tutarlılık). Bozuk ay deterministik bir girdi olduğu için queue `max_attempts` kadar boşuna dener; sonunda `error` alert görünür. Retry'ı tamamen kesmek istenirse bu işin dönüş şekli (reported failure) değiştirilmeli; şu an önerilmiyor.
- Kart TASK-MWZ3HU2B6NY91'in açıklaması önceki tura ait; bu tur için kart güncellenecek.

## Açık sorular
- crw-gnd'nin yeniden incelemesi bekleniyor (PR #470 draft kalır; merge yok).
- Brief'te KANIT için `docs/agent-results/NG-389-crw-gnd-2.md` yazıyordu; bu, reviewer'ın mevcut raporu olduğu için üzerine yazılmadı. Bu dosya `NG-389-dev-gnd-3.md`'ye yazıldı. Yanlışsa söylensin.

## Sonraki adım
1. Push: `pnpm gate:isolated git push -u origin task/ng-389` (pre-push kancası gate'i tekrar koşar).
2. `gh pr checks 470 --watch` ile CI izlenecek.
3. crw-gnd yeniden incelemesi; ondan sonra karar.

## Definition of Done
- [x] K2-A: tick-required yolu `error`, purge `warn`
- [x] K3-1: `payload.month` YYYY-MM doğrulaması + test
- [x] Mutant: seviye `warn`'a dönünce 4 test kırmızı
- [x] Pre-commit (eslint + tsc) temiz
- [x] İzole tam gate yeşil (748 passed, GATE_EXIT=0)
- [ ] Push origin/task/ng-389 (aşağıda güncellenecek)
- [ ] CI yeşil (`gh pr checks 470`)
- [x] Platform beyanı: Linux/WSL
