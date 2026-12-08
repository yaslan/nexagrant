# NG-498 — YZ kredi rezervasyonu: yetim rezervasyon uzlaştırıcısı

Kart: TASK-MXEFRZ3IOVVSG · İş: st1 · Ajan: coe-gnd · Dal: task/ng-498 (base dev d2db428e)
Platform beyanı: sunucu tarafı, platformdan bağımsız. Doğrulama Windows üzerinde WSL (Ubuntu 24.04) içinde koşuldu; masaüstü/istemci etkisi yok.

## Ne yapıldı

Sorun: `reserveM18Action` krediyi ayrı bir tx'te düşer; model çağrısı ve iade sonra gelir. Süreç bu aralıkta çökerse kredi düşmüş kalır, `refund:M18` yazılmaz ve SystemAlert açılmazdı.

Çözüm iki parçalı:

1. **Başarı işareti (`settle:<module>`, delta=0).** Başarılı sonuçta bakiye değişmez; yalnızca "bu rezervasyon teslim edildi" kaydı yazılır. Böylece uzlaştırıcı teslim edilmiş işi iade etmez.
   - `src/lib/llm.ts`: `settleAiReservation(tx, {tenantId, module, refId})`. Debit yoksa hata; settle zaten varsa idempotent.
   - `src/modules/m18/server/ai-credits.ts`: `keep` dalında `settleOrAlert` (3 deneme, 200ms×n geri çekilme). Hepsi başarısızsa `llm-settle` SystemAlert; sonuç yine döner, asla throw etmez.
   - `src/modules/m17/server/evaluate.ts`: DONE tx'inde, `done.count` kontrolünden sonra aynı tx içinde settle.
2. **Uzlaştırıcı.** `src/lib/ai-reservation-reconcile.ts`
   - Saf bulucu `findOrphanReservations`: `usage:<M>` debit (delta<0), `since ≤ createdAt < before`, refId'nin modül desenine uyması şartıyla, `refund:`/`settle:` markeri olmayanları yetim sayar. M17 ve M18 kapsanır.
   - `scanOrphanReservations`: kiracı başına `withTenant` (CreditLedger FORCE RLS; cross-tenant okunamaz).
   - `refundOrphanReservation`: iade öncesi kilit altında (`lockTenantCredits`) marker yeniden kontrol edilir. Settle sonradan yazıldıysa iade YOK (`settled_meanwhile`).
   - `reconcileAiReservations`: varsayılan dry-run; `apply` ile yazar. İade hatası `llm-refund` alert (dedupe `llm-refund:<refId>`), yazım varsa `llm-reconcile` özet alert.
3. **CLI ve komut.** `scripts/run-ai-reservation-reconcile.ts`, `package.json`: `jobs:ai-reserve-reconcile`.
   - `--since <ISO>` zorunlu (settle rollout tarihi); `--before-minutes` (varsayılan 30); `--modules` (varsayılan M18); `--apply` yoksa dry-run.
   - `failed > 0` → çıkış kodu 1.

Kapsam kararları (kendim seçtim, değiştirilebilir):
- Varsayılan modül yalnız M18. M17 için FO-317 stale-runs sweeper zaten var; M17 `--modules M17,M18` ile opt-in. M17 aday listesi canlıda ALIŞMADAN M17 eklenmemeli.
- Gerçek sağlayıcı çağrısı yok; testler mock tabanlı.

## Kanıt (ham çıktı)

Kurulum (WSL, `pnpm install --frozen-lockfile`):
```
Done in 2.2s using pnpm v11.25.0
INSTALL_EXIT:0
```
Not: Windows pnpm ile önceki denemede `PNPM_EXIT:127` (non-unwinding panic) çıktı; kurulum ve test WSL içinde koşuldu.

Prisma client: `pnpm db:generate` → `GEN_EXIT:0`

Typecheck / lint:
```
TYPECHECK_EXIT:0
LINT_EXIT:0
```

Hedefli testler (ilk koşuda 1 hata: testin `before` sınırı 10:00 iken `young` debit 09:55 — test verisi hatası, `before` 09:30'a çekildi; kod doğruydu):
```
✓ src/lib/llm.refund.test.ts (6 tests)
✓ src/lib/ai-reservation-reconcile.test.ts
✓ src/modules/m18/server/ai-credits.test.ts
✓ src/lib/llm.stop-reason.test.ts
✓ src/lib/llm.generate.test.ts
```
Düzeltmeden sonra bu 5 dosya tam `pnpm test` koşusunda FAIL listesinde yer almadı (14 başarısız dosyanın hiçbiri NG-498 dosyası değil).

Tam paket `pnpm test` (WSL):
```
 Test Files  14 failed | 505 passed | 87 skipped (606)
      Tests  42 failed | 7092 passed | 1313 skipped (8450)
TEST_EXIT:1
```
Başarısız dosyalar ortam kaynaklı görünüyor, NG-498 kodunu içermiyor: `tests/db-target`, `tests/core-bare-guard`, `tests/gate-cache`, `tests/gate-isolated-e2e-port`, `tests/pre-push-hook`, `tests/live-skip-gate`, `tests/pnpm-overrides-same-major`, `tests/rls-coverage`, `tests/seed-demo-flag`, `tests/server-action-rbac-guard`, `tests/helpers/live-db-role`, `tests/app-url-self-links`, `tests/expert-prereg-kvkk-notice`, `src/modules/m8/server/schema-contract` (`git ls-files answered nothing` — WSL worktree git yanıtı). **Bu hataların NG-498 öncesi (dev) baseline'da da kırık olduğu KANITLANMADI**; açık sorular bölümüne bakın.

Worktree onarımı: `.git` dosyası UNC yolu (`//wsl.localhost/...`) gösteriyordu, WSL'de git çalışmıyordu. Yalnız bu worktree'nin `.git` dosyası Linux yoluna çevrildi (`gitdir: /home/aslan/alan/FONBRIDGE/.git/worktrees/FONBRIDGE-ng498`). Diğer worktree'lere dokunulmadı.

Yapılmadı:
- Canlı Postgres çöküş simülasyonu ve `--apply` iki kez koşusu: izole DB (docker, 127.0.0.1:<boş port>) kurulmadı → idempotency **kanıtlanmadı**; birim düzeyinde idempotency testi var (`is idempotent: after the refund row is written, a second scan finds nothing`).
- `pnpm gate` (tam kapı): push kancasında koşar, push yapılmadı → koşulmadı. Yalnız lint/typecheck/test koşuldu.
- E2E: yok.

## Değişen dosyalar

- `src/lib/llm.ts` (+26): `settleAiReservation`
- `src/modules/m17/server/evaluate.ts` (+4): DONE tx'inde settle
- `src/modules/m18/server/ai-credits.ts` (+52/-2): settle dalı, `settleOrAlert`
- `package.json` (+1): `jobs:ai-reserve-reconcile`
- `src/lib/ai-reservation-reconcile.ts` (yeni)
- `src/lib/ai-reservation-reconcile.test.ts` (yeni)
- `src/modules/m18/server/ai-credits.test.ts` (yeni)
- `scripts/run-ai-reservation-reconcile.ts` (yeni)
- `docs/agent-results/NG-498-coe-gnd.md` (bu dosya)

Commit'e alınmadı (WSL checkout'undan gelen yalnız CRLF/mod farkları, içerik farkı yok): `tests/__snapshots__/prompt-snapshots.test.ts.snap`, `.claude/skills/*`, `.gemini/skills/*`, `.qwen/skills/*`, çeşitli `*.sh` ve `docs/agent-results/*` dosyaları.

## Riskler

1. **Save ↔ settle arası çökme (açık risk).** M18 `keep` sonrası settle, rapor save commit'inden SONRA ayrı tx'te yazılır. Bu aralıkta çökerse rezervasyon işaretsiz kalır; `--since` sonrası uzlaştırıcı teslim edilmiş raporu iade edebilir. Yalnız settle 3 denemede de başarısızsa `llm-settle` alert çıkar; çökme durumunda alert yoktur. **Önerilen düzeltme:** save ile settle'ı aynı tx'e almak. Bu M18 save bağımlılık değişikliği gerektirdiği için bu işte YAPILMADI.
2. **Geriye dönük iade riski.** Settle markerı rollout öncesi yoktur. `--since` zorunlu ve dry-run varsayılan; yanlış since ile `--apply` tehlikeli.
3. **M17 canlı koşu.** M17 varsayılan kapsamda değil. Canlı ANALYZING koşusu için tek güvence `--before-minutes` penceresi.

## Açık sorular

- Yukarıdaki 14 dosyalık `pnpm test` kırmızısının NG-498 öncesi dev'de de kırık olup olmadığı. Doğrulamak için dev baseline'ında aynı paketin koşulması gerekir (bu worktree'den bağımsız). Lider onaylarsa koşulabilir.
- Canlı DB'de idempotency ve çöküş simülasyonu için izole Postgres ayağa kaldırma onayı.
- Kart ile brief arasında sonuç dosyası yolu çelişkisi: brief `docs/agent-results/NG-498-coe-gnd.md` dedi, bu yol kullanıldı.

## Sonraki adım

1. Lider onayı: baseline testi (dev) ve izole DB simülasyonu.
2. Save ↔ settle aynı-tx düzeltmesi (ayrı iş olarak açılmalı).
3. Push: lider sıraya koyar (bu işte push YAPILMADI).

Commit SHA: (aşağıda, commit sonrası eklenir)
