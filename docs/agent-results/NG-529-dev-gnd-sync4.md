---
görev: NG-529 — sync4: PR #595 (feat/ng-529-identity-write-guard) için crw5 REVIEW-NG529#sync3 düzeltmeleri + origin/dev ile yeniden senkron
kod: NG-529
ajan: dev-gnd (DevOps Mühendisi)
hüküm/durum: TAMAM — yerel doğrulama yeşil (lint 0 hata, typecheck temiz, db:setup 0, 10 dosya / 217 test geçti). Push BAŞLATILDI, sonucu beklenmedi (pid ve log aşağıda).
tip: fix (test-only) + merge
platform: Linux (WSL Ubuntu-24.04 üzerinde koşuldu; ana makine Windows 11 Pro). macOS koşulamadı (bu makinede yok). Değişen kod yalnız test katmanında (DB rolü/mock), platforma bağlı yol içermiyor.
tarih: 2026-12-12
---

# NG-529 sync4 — merge, test düzeltmeleri, yerel doğrulama

## Özet
- `origin/dev` (8615fd6c) feat dalına merge edildi (K-0005 = A, merge). **Çakışma yok**, `git merge` temiz bitti.
- crw5 sync3 incelemesinin merge engeli **Ö-1** (`resubscribe-rate-limit.live.test.ts` 500/429) test-only yamayla kapatıldı; 7/7 yeşil.
- **Ö-3** (`email-resubscribe-b1.live.test.ts` afterAll `state.sys` kapatmıyordu) kapatıldı.
- **Ö-2** (`withSystemScopeIn` kaldırılması): bilinçli karar, aşağıda kanıtlı; kod değişikliği gerekmedi.
- Yeni dal head: **`4729de05`** (test commit'i), onun altında merge commit **`25f61649`**.

## Adım 1 — merge
Ham çıktı (`git merge origin/dev --no-edit`, MERGE_EXIT=0):
```
Auto-merging prisma/rls.sql
Merge made by the 'ort' strategy.
 28 files changed, 1026 insertions(+), 76 deletions(-)
 create mode 100644 prisma/migrations/add-rate-limit-window.sql
 create mode 100644 tests/resubscribe-rate-limit.live.test.ts
 ...
MERGE_EXIT=0
--- unmerged ---        (boş: çakışma yok)
```
Çakışma çözümü: **yok** (dosya dosya çözüm gerekmedi).

## Adım 2 — Ö-1 (`tests/resubscribe-rate-limit.live.test.ts`)
- `state` içine `sys` eklendi; `beforeAll`'da `DATABASE_URL_SYSTEM` ile `state.sys = make(sysUrl)` (yoksa b1 ile aynı şekilde skip/fail); `withSystemScope` mock'u `actual.withSystemScopeOn(state.sys!, …)` kullanıyor; `afterAll`'da `state.sys?.$disconnect()`.
- Güvenlik iddiası **gevşetilmedi**: `assertRlsSubjectRole` (app rolü NOBYPASSRLS) hâlâ `state.rls` ve `instanceB` üzerinde koşuyor.

## Adım 3 — Ö-3 (`tests/email-resubscribe-b1.live.test.ts`)
- `afterAll`'a `await state.sys?.$disconnect();` eklendi.

## Adım 4 — Ö-2 (`withSystemScopeIn`)
- Dalda kalıntı yok: `git grep -n withSystemScopeIn -- src tests` çıktısı **boş** (exit 1).
- Kayıt: `docs/adr/ADR-0013-system-scope-role-boundary.md:73` — "Karar: Seçenek B yerine seçenek C uygulandı. Üç kayıt yazımı (credentials kaydı, davet kabulü, kodlu OAuth kaydı) `withSystemScopeIn` yerine `createIdentityUserIn(tx, …)` ile geçer". **Bilinçli karardır**, kod gerekmez.
- **Açık risk (bu iş kapsamında düzeltilmedi):** `docs/DATA_MODEL.md:1506` hâlâ `withSystemScopeIn(tx, …)`'in güncel yol olduğunu yazıyor ve üç yazım noktasını bu yardımcıya bağlıyor. Doküman eski; güncellenmesi ayrı bir docs işi (lider kararı).

## Adım 5 — yerel doğrulama (izole DB `127.0.0.1:55529/fabrika_test_ng529`, konteyner `ng529-pg`)
Koşum betiği: `/home/aslan/ng529-sync4-verify.sh`, loglar `/home/aslan/ng529-verify/`.

`pnpm db:setup` — `EXIT=0`:
```
db-setup: done (127.0.0.1:55529/fabrika_test_ng529)
```

`pnpm typecheck` — `EXIT=0`:
```
$ tsc --noEmit
```

`pnpm lint` — `EXIT=0`:
```
✖ 10 problems (0 errors, 10 warnings)
```
(10 uyarının tamamı bu worktree'de önceden de vardı; crw5 raporundaki sayıyla aynı, 0 hata.)

Live + unit testler — `EXIT=0`:
```
 ✓ tests/rls-coverage.test.ts (47 tests)
 ✓ tests/ng531-signup-invite-only.test.ts (8 tests)
 ✓ tests/oauth-registration.test.ts (28 tests)
 ✓ tests/identity-write-guard.live.test.ts (13 tests)
 ✓ tests/email-resubscribe-b1.live.test.ts (10 tests)
 ✓ tests/system-scope.live.test.ts (27 tests)
 ✓ tests/resubscribe-rate-limit.live.test.ts (7 tests)
 ✓ tests/invitation-accept.live.test.ts (20 tests)
 ✓ tests/email-opt-out.live.test.ts (24 tests)
 ✓ tests/oauth-registration.live.test.ts (33 tests)
 Test Files  10 passed (10)
      Tests  217 passed (217)
```
Log'da görülen `[auth][error] InviteCodeRejectedError` satırları, testlerin kendi negatif senaryolarının (geçersiz davet kodu) logları; ilgili testler geçti.

Not: crw5'in listesindeki `rls-verify-system-scope-policy-set.live` ve `rls-coverage` dosyaları bu koşuda var; `rls-coverage` geçti. `rls-verify-…live` bu koşunun listesinde yoktu, eklenmedi.

## Değişen dosyalar
- `tests/resubscribe-rate-limit.live.test.ts` (+16 / −2) — Ö-1
- `tests/email-resubscribe-b1.live.test.ts` (+1) — Ö-3
- Merge commit `25f61649` (origin/dev birleşimi; çakışma yok, 28 dosya — NG-542/NG-549/NG-543 dahil).

## Commit'ler
- `25f61649` — `Merge origin/dev into feat/ng-529-identity-write-guard (NG-529 sync4)`
- `4729de05` — `test(email): NG-529 sync4 — resubscribe rate-limit suite opens the sealed scope as fabrika_system` (Co-Authored-By satırlı; git kimliği `dev-gnd`).
- Yeni head: **`4729de05`**. Çalışma ağacı temiz.

## Push
- Başlatıldı: `E2E_PORT=3150 git push origin feat/ng-529-identity-write-guard` (`setsid`, arka plan).
- PID: `2515199` (sh sarmalayıcı) / `2515209` (git push).
- Log: `/home/aslan/ng529-push4.log` (`PUSH_EXIT=` ve `git ls-remote` satırları oraya yazılacak).
- Push BEKLENMEDİ; sonucu lider izleyecek. `--no-verify` kullanılmadı.

## Riskler
1. Pre-push tam gate uzun sürebilir; makinede şu an birden çok `pnpm gate` ve e2e koşusu var (diğer ajanlar); gate kilidi yüzünden bekleme olabilir. Bu, bu işin hatası değil.
2. `docs/DATA_MODEL.md:1506` eski (Ö-2 kapsamında, bkz. yukarıda).
3. macOS koşulamadı; kod değişikliği test-only, platforma bağlı yol yok.
4. Repo kopyası (`docs/agent-results/NG-529-dev-gnd-sync4.md`) bu dosya yazılırken **commit edilmedi / worktree'ye eklenmedi** (push sırasında çalışma ağacının kirli görünmemesi için). Lider onayıyla ayrıca eklenebilir.

## Açık sorular
- `DATA_MODEL.md` güncellemesi (Ö-2 kalıntısı) ayrı bir docs işi mi, bu PR'a mı girsin?

## Sonraki adım
1. Push sonucunu `/home/aslan/ng529-push4.log` üzerinden kontrol et (`PUSH_EXIT=0` + `ls-remote` head `4729de05` bekleniyor).
2. Başarısızsa kırılan gate adımını ayrıca raporla; `--no-verify` yok.
3. Repo kopyası ve DATA_MODEL kararı lidere.

DONE:st1 (push sonucu beklenmedi — lider izler)
