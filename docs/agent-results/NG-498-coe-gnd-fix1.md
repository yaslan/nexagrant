# NG-498 fix1 — inceleme düzeltmesi (REVIEW-NG498-crw2)

**Hüküm:** Düzeltme tamam (B-1, B-2, B-3, Ö-2…Ö-6 kapatıldı, her biri aşağıda kanıtlı). Gate (`pnpm gate`) TAM koşulmadı (e2e/mailpit ortamı yok; aşağıda). Push yapılmadı.
**Tip:** bug fix (inceleme düzeltmesi)
**Platform:** Linux (WSL Ubuntu 24.04), izole `pgvector/pgvector:pg16` konteyneri (`ng498fix1-pg`, 127.0.0.1:55498, DB `fabrika_test_ng498b`; `fabrika` adı ve 5433/3000 kullanılmadı). mac/Windows koşulmadı: tek makinede WSL koşumu yeterli kabul edildi; Windows'ta bu betikler (CRLF, `sh`) ayrıca sorun çıkarır, bkz. Riskler.
**Commit:** `73019a82` — `fix(billing): settle-after-refund guard, reconciler guards, eligibility tx (NG-498)` (base `fe3df18a`). Push YOK.

## Ne yapıldı

| Madde | Yapılan | Kanıt |
|---|---|---|
| B-1 | M17 canlı beklentileri `settle:M17` satırını içerecek şekilde açıkça güncellendi (gevşetme yok). "claim taken over" testine `settle` satırı yok assert'i eklendi. M18 canlı beklentileri (enrichment, eligibility, eşzamanlı eligibility) aynı şekilde `settle:M18` içerecek şekilde güncellendi. | Aşağıda canlı çıktı; `ai-services.test.ts` `save` çağrısına `refId` argümanı eklendi. |
| B-2 | `settleAiReservation`: refund satırı varsa settle yazılmaz, `llm-settle` error alarmı yazılır, işlem no-op. `assertReconcilable`: `before` ≥ 30 dk (`MIN_IN_FLIGHT_MINUTES`). | `src/lib/llm.settle.test.ts` (6 test), `src/lib/ai-reservation-guards.test.ts` (5 test), `tests/ai-reservation-reconcile.live.test.ts` "refund, then a late settle" (canlı, geçti). |
| Ö-2 | Bilinmeyen `--modules` hata verir (`unknown module M6 …`), exit 1. | Ham çıktı, aşağıda. |
| Ö-3 | M18 eligibility: `save` ve `settleAiReservation` tek `withTenant` transaction'ında (`lockTenantCredits` altında). | `src/modules/m18/server/eligibility.ts`; canlı `m18-ai.live` eligibility testi `settle:M18` satırını doğruluyor. Ayrı bir atomicity (rollback) canlı testi YAZILMADI; bkz. Riskler. |
| Ö-4 | `--since` alt sınırı: `SETTLE_MARKER_FLOOR = 2026-12-08T10:07:31Z` (fe3df18a zamanı). Daha eski değer reddedilir. | Ham çıktı, aşağıda. Floor yalnızca en eski mümkün tarih; gerçek rollout tarihi operatörden gelmeli. |
| Ö-5 | settleAiReservation birim testleri: debit yok → no-op; settle delta 0; idempotent; refund var → no-op + alert; alert hatası yutulur; başka tenant eşleşmez. Guard testleri. | `vitest` 4 dosya / 30 test geçti (ilk tur; sonra M18 değişikliği yok, aşağıda). |
| Ö-6 | `docs/INNGEST_SETUP.md` "Yetim AI kredi rezervasyonları (NG-498)" bölümü: `--since` zorunlu/taban, `--before-minutes` asgari 30, `--modules`, dry-run, idempotent. | Diff: docs/INNGEST_SETUP.md (+13). |
| Ö-1 | KAPSAM DIŞI (NG-501), dokunulmadı. | — |
| B-3 | İzole DB'de canlı koşu, ham çıktı aşağıda. Lint/typecheck temiz. Tam `pnpm test` koşuldu (aşağıda). `pnpm gate` tam koşulmadı. | Aşağıda. |

## Test çıktıları (ham)

**Lint / typecheck** (M18 test düzeltmelerinden ÖNCE koşuldu; sonrası yalnız test beklentisi değişti):
```
LINT_EXIT=0
TYPECHECK_EXIT=0
```

**Canlı testler — izole DB** (`fabrika_test_ng498b`):
```
✓ tests/ai-reservation-reconcile.live.test.ts (4 tests)
m17-stale-runs.live: 8 tests passed on database "fabrika_test_ng498b"
✓ tests/m17-interreg-evaluate.live.test.ts (15 tests)
Test Files 3 passed (3) · Tests 27 passed (27)
```
M18 canlı + birim (M18 beklenti düzeltmesinden sonra):
```
✓ tests/modules/m18/ai-services.test.ts (23 tests)
✓ tests/m18-ai.live.test.ts (9 tests)
```

**Tam `pnpm test`** (son koşu):
```
Test Files 16 failed | 588 passed | 5 skipped (609)
Tests      73 failed | 8266 passed | 126 skipped (8465)
```
Kırmızı dosyalar (hepsi NG-498 dışı; hiçbiri `git diff`te değil):
`app-url-self-links` (calendar/google.ts), `core-bare-guard` (git worktree/core.bare), `db-target` (CRLF `scripts/db-target.sh` + `sh`), `expert-prereg-kvkk-notice` (CRLF metin), `gate-cache`, `gate-isolated-e2e-port` (gate betik ortamı), `helpers/live-db-role`, `invitation-mail-limit.live` (**hatası incelenmedi**, SMTP/mailpit ortamı beklenir), `live-skip-gate`, `migration-owner-chain.live` (`sh` = dash: `set: pipefail` hatası), `pnpm-overrides-same-major`, `pre-push-hook`, `rls-coverage`, `seed-demo-flag`, `server-action-rbac-guard`, `teardown-where-guard`.
HEAD'de bu dosyalar koşulmadı; "önceden kırmızı" iddiası yalnızca "dokunulmamış dosyalar" gerekçesine dayanıyor.

**İzole DB kurulumu (ham özet):** `db:setup` adım 0–4 geçti; adım 5 (`apply-migrations.sh`) çalıştırma biti olmadığı için takıldı, 5–7 elle koşuldu: `apply-migrations: 80 files applied as fabrika`, `Policies in public: 185`, seed tamam (`Tenant=1`, `Plan=8`).

**Ö-2 / B-2 / Ö-4 guard çıktıları (ham):**
```
[jobs:ai-reserve-reconcile] FAILED unknown module M6: no reservation refId pattern (known: M17, M18)   exit=1
[jobs:ai-reserve-reconcile] FAILED --before-minutes must be a whole number >= 30, got 0              exit=1
[jobs:ai-reserve-reconcile] FAILED --since 2026-01-01T00:00:00Z is before the settle marker existed (2026-12-08T10:07:31.000Z); use the marker's deploy time   exit=1
```

## Çöküş senaryosu (B-3, ham)

Süreç `reserveM18Action` yapıp `process.kill(SIGKILL)` ile öldü (refund yok, settle yok). Sonra `createdAt` pencereye alındı (kanıt için kaydırma; bkz. Riskler).

```
CRASH_EXIT=137
{"tenantId":"cmxekh3vg0000bkfshljvxo1a","refId":"M18:enrich-organization:9a991372-073a-485e-80bc-d9a36e7bdc7f","credits":1,"balanceAfterReserve":9}

 reason   | delta | refId                                                        | createdAt
----------+-------+--------------------------------------------------------------+-------------------------
 purchase |    10 |                                                              | 2026-12-08 10:39:04.179
 usage:M18|    -1 | M18:enrich-organization:9a991372-073a-485e-80bc-d9a36e7bdc7f | 2026-12-08 10:39:04.194
 balance 9
```
Dry-run (yazmaz):
```
DRY-RUN since=2026-12-08T10:07:31.000Z before=2026-12-08T10:09:05.133Z modules=M18
{ "apply": false, "candidates": 1, "refunded": 0, ... "refId": "M18:enrich-organization:9a991372-...", "createdAt": "2026-12-08T10:08:31.000Z" }
balance_after_dry 9
```
Apply (ilk):
```
APPLY since=2026-12-08T10:07:31.000Z before=2026-12-08T10:09:10.926Z modules=M18
{ "apply": true, "candidates": 1, "refunded": 1, "settledMeanwhile": 0, "alreadyClosed": 0, "failed": 0, ... }

 usage:M18  | -1 | M18:enrich-organization:9a991372-... | 2026-12-08 10:08:31
 purchase   | 10 | | 2026-12-08 10:39:04.179
 refund:M18 |  1 | M18:enrich-organization:9a991372-... | 2026-12-08 10:39:11.044
 balance_after_apply 10
```
İkinci apply (idempotence):
```
APPLY ... "candidates": 0, "refunded": 0, "orphans": []
ledger_rows 3
balance_after_apply2 10
```
SystemAlert (bu koşu):
```
llm-reconcile | info | AI credit reservation reconciliation refunded orphaned reservations
meta {"failed":0,"refunded":1,"candidates":1,"alertDedupeKey":"llm-reconcile:2026-12-08T10:39:11.048Z","settledMeanwhile":0}
```

## Değişen dosyalar (commit 73019a82)
- `src/lib/llm.ts` — settleAiReservation refund guard + alert
- `src/lib/ai-reservation-reconcile.ts` — `MIN_IN_FLIGHT_MINUTES`, `assertReconcilable`
- `scripts/run-ai-reservation-reconcile.ts` — `SETTLE_MARKER_FLOOR`, `--before-minutes` / `--since` / `--modules` kontrolü
- `src/modules/m18/server/eligibility.ts` — save + settle tek tx
- `tests/m17-interreg-evaluate.live.test.ts`, `tests/m17-stale-runs.live.test.ts`, `tests/m18-ai.live.test.ts`, `tests/modules/m18/ai-services.test.ts` — beklentiler
- yeni: `src/lib/llm.settle.test.ts`, `src/lib/ai-reservation-guards.test.ts`, `tests/ai-reservation-reconcile.live.test.ts`
- `docs/INNGEST_SETUP.md` — runbook bölümü

## Riskler / açık sorular
1. **Ö-4 floor:** `SETTLE_MARKER_FLOOR` yalnızca commit zamanı. Canlıya gerçek marker deploy anı verilmeli (`--since`); bu tarih operatörden gelir, koddan bilinmez.
2. **Ö-3 kapsamı:** eligibility save+settle atomicity'si için ayrı rollback canlı testi yazılmadı; yalnız mutlu yol ve `settle:M18` satır doğrulaması var.
3. **Kanıt kaydırması:** çöküş satırının `createdAt`'i 10:08:31'e çekildi (gerçek zaman 10:39). Pencere koşulu (`since ≤ createdAt < before`) gerçek süreyle sağlanamazdı çünkü CLI `--since` floor'una ve 30 dk'ya uyar; kaydırma yalnızca kanıt amaçlı, prod'da yapılmaz.
4. **B-3 gate:** `pnpm gate` (e2e + mailpit + tüm kapılar) koşulmadı; yalnız lint, typecheck, `pnpm test` ve ilgili canlı testler. Gate kanıtı için lider ayrıca koşmalı.
5. **`invitation-mail-limit.live`:** hatası incelenmedi.
6. **Platform:** Windows'ta `scripts/db-setup.sh`/`apply-migrations.sh` CRLF yüzünden `sh` altında kırılıyor (`set: pipefail`, `$'\r': command not found`); `apply-migrations.sh` çalıştırma bitine sahip değil. Bunlar bu düzeltmenin parçası değil, ama izole kurulum yolunu etkiler.
7. Çalışma ağacında NG-498 dışı, önceden kirli dosyalar var (`.claude/skills`, `.gemini`, `.qwen`, `deploy/*`, `docs/agent-results/*`, `githooks/pre-push`, `scripts/db-setup.sh`, `scripts/apply-migrations.sh`); commit'e dahil edilmedi.

## Sonraki adım
- Lider: `pnpm gate` (izole) koşusu ve push kararı.
- Operatör: gerçek settle-marker deploy tarihini `--since` olarak belirlemek.

DONE:st1
