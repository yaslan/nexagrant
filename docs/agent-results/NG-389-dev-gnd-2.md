---
sözleşme: 3
görev: TASK-MWZ3HU2B6NY91
kod: NG-389
ajan: dev-gnd
motor: claude
tip: düzeltme
okur: ekip
hüküm: DÜZELTİLDİ — crw-gnd K2-1 ve K2-2 bulguları kapatıldı; K3-1 belgesi düzeltildi; mutant kanıtı alındı; isolated gate sonucu aşağıda.
platform: Linux (WSL Ubuntu-24.04). Kod sunucu tarafı, platformdan bağımsız. Windows host'ta yalnız git işlemleri yapıldı.
sürüm: 2
---

# NG-389 — PR #470 crw-gnd düzeltmesi (dev-gnd, 2. tur)

**PR:** yaslan/nexagrant #470 (draft, base `dev`, head `task/ng-389`).
**Kart:** TASK-MWZ3HU2B6NY91. İnceleme: `docs/agent-results/NG-389-crw-gnd.md` (hüküm: DEĞİŞİKLİK İSTE).

## Ne yapıldı

### 1. Dev birleştirildi (rebase/force yok)
- `origin/dev` `task/ng-389`'e `merge` ile alındı: merge commit `8e7c9c07`. Dev, PR'ın tabanına göre 9 commit ilerideydi.

### 2. K2-1 — bozuk tick'te "retry" dürüst hale getirildi
**Seçim: retry yerine dürüst başarısızlık (ADR-0008 §6.3).** Gerekçe: `_cron.ts` payload'a yazılır ve her retry aynı payload ile çalışır. Bozuk tick kalıcı bir girdi hatasıdır; retry onu düzeltemez. Bu yüzden "the run is retried" vaadi yanlıştı.

Değişiklik (`src/lib/jobs/define.ts`):
- `tickRequired` + bozuk tick: gövde çağrılmadan run `reason=unreadable-cron-tick` ile loglanıp **throw etmeden** biter. Queue retry yapmaz, `exhausted` alert yazılmaz.
- Bad-tick SystemAlert yazılmaya devam eder; metni artık şunu söyler: `… is not retried; enqueue it again with its period in the payload`.
- Manuel yol mevcut: agency `payload.period`, credits `payload.period`, k2 `payload.month`.

### 3. K2-2 — tick-required testleri guard'ı ayırt ediyor
- `tick-required-jobs.test.ts`: üç iş için testler artık `resolves` + `bodyGuard.calls === 0` bekliyor. Guard kalkarsa gövde Proxy/withTenant mock'una çarpar, run reject eder ve test kırmızıya döner.
- `define.test.ts`: "bad tick fails before the body" testi "not retried" davranışına çevrildi; mesajda `the run is retried` olmadığı da assert ediliyor.

### 4. K3-1 — JobOptions belgesi
- `JobOptions.tickRequired` açıklaması güncellendi: payload'da period yoksa body şimdiki ayı kullanır (eski belge yanlıştı).
- credits ve k2 görev açıklamaları yeni davranışa göre düzeltildi.

### 5. K3-2 — mutant sayısı gerçek koşumla
Guard (`if (tickUnreadable && options.tickRequired)`) `if (false && …)` ile devre dışı bırakılıp `npx vitest run src/lib/jobs/__tests__` koşuldu:

```
× a bad tick is not retried … (define.test.ts)
× a bad tick on the last attempt writes only the bad-tick alert … (define.test.ts)
× agency-monthly-report ends without a throw … (tick-required-jobs.test.ts)
× credits-monthly-grant ends without a throw … (tick-required-jobs.test.ts)
× k2-monthly-cordis ends without a throw … (tick-required-jobs.test.ts)
× agency-monthly-report with an empty tick on the last attempt … (tick-required-jobs.test.ts)
× credits-monthly-grant with an empty tick on the last attempt … (tick-required-jobs.test.ts)
× k2-monthly-cordis with an empty tick on the last attempt … (tick-required-jobs.test.ts)
Tests 8 failed | 11 passed (19)
```
Mutant geri alındı (dosya yedekle karşılaştırıldı, `cmp` ile aynı). Önceki "7 kırmızı" iddiası bu koşumla **8** olarak düzeltildi.

## Kanıt (gerçek koşum, WSL)

- `pnpm db:generate` → Prisma client üretildi (ilk koşuda eksikti).
- `npx vitest run src/lib/jobs` → **16 dosya geçti, 1 atlandı; 117 test geçti, 16 atlandı** (atlananlar DB/`DATABASE_URL_RLS_TEST` gerektiren canlı testler).
- `pnpm lint` → çıkış 0.
- `pnpm typecheck` → çıkış 0.
- Commit: `e52010d8` (5 dosya, +39 / −28), üstünde `8e7c9c07` merge.

## Gate (isolated) — GEÇTİ
`pnpm gate:isolated` (WSL, izole pgvector konteyneri, `GATE_EXIT=0`, log: scratchpad `gate-ng389-3.log`):
- `db:setup` (generate → ensure_rls → db push → rls-role → rls → apply-migrations → rls → seed) tamam.
- vitest: **Test Files 650 passed | 2 skipped (652); Tests 9269 passed | 68 skipped (9337)**.
- `i18n-check`: "i18n check passed".
- `rls:verify --require-db`, `alerts:check`, `gate:core` geçti.
- Playwright e2e: **748 passed (28.0m)**.

Gate'in üç koşumu (kayıt için): 1) 131 kırmızı, sebep `scripts/apply-migrations.sh` çalıştırma izni (Windows checkout) ve CRLF satır sonları (worktree'de); 2) 23 kırmızı (8 dosya), sebep CRLF'li kaynakları LF bekleyen testler ve `GIT_DIR` ortam değişkeninin `pre-push-hook` testine sızması; 3) temiz, `GATE_EXIT=0`. Üçüncü koşumda worktree'deki tüm metin dosyaları index'teki gibi LF'e çevrildi (içerik değişmedi, commit'e girmedi). Hiçbir kırmızı `src/lib/jobs/` altındaki testlerden gelmedi.

Not: dev'deki NG-400 kırmızısı (`public-intake-append-only.live.test.ts`) bu dalda geçti; dal dev'in son hâlini (`8e7c9c07`) içeriyor.

## Değişen dosyalar
- `src/lib/jobs/define.ts`
- `src/lib/jobs/__tests__/define.test.ts`
- `src/lib/jobs/__tests__/tick-required-jobs.test.ts`
- `src/lib/jobs/tasks/k2-monthly-cordis.ts` (yorum)
- `src/lib/jobs/tasks/credits-monthly-grant.ts` (yorum)
- `docs/agent-results/NG-389-dev-gnd-2.md` (bu dosya)

Kapsam dışı bırakıldı: `public-lead-cleanup` / `expert-prereg-cleanup` / `cookie-consent-cleanup` davranışı değişmedi (`define.test.ts` "without the option" testi bunu kilitliyor). K3-3 (k2 biçim farkı) dokunulmadı.

## Riskler
- Bozuk tick artık kendiliğinden retry edilmez: operatörün alert'e bakıp manuel yeniden kuyruğa alması gerekir. Bu, yanlış dönem yazımını engellemenin bedelidir.
- Windows checkout'ta worktree dosyaları CRLF; bash betikleri bu yüzden çalışmadı. Çalışma kopyasında `*.sh` ve `githooks` LF'e çevrildi (commit içeriği zaten LF: `i/lf`). Commit'e girmedi.

## Açık sorular
- Yok (K2-1 seçimi yukarıda gerekçelendi; değiştirilmesi istenirse tek satırlık geri dönüş var).

## Sonraki adım
- crw-gnd yeniden incelemesi; PR draft kalır, merge yok.
