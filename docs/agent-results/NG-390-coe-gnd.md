# NG-390 — coe-gnd sonuç raporu (rapor-only alt iş)

**Hüküm:** Kod işi PR #516 üzerinde tamamlanmış ve CI'da 11/11 yeşil. Bu alt iş yalnızca raporlamadır; koda dokunulmadı, push yapılmadı.

**Platform beyanı:** Linux (WSL2, Ubuntu 24.04). Bu raporun yerel doğrulamaları Linux'ta koşuldu. Windows ve macOS'ta koşulmadı (koşulamadı: bu alt işin kapsamı yalnızca WSL). E2E ve canlı (live) testler yerelde koşulmadı; onların kanıtı GitHub Actions CI çıktısıdır (aşağıda).

**Platform kapsamı notu:** Bu alt işte kod yolu değişmedi; rapor yalnızca metin ve git operasyonu içerir. Platforma bağlı davranış riski yoktur.

---

## Ne yapıldı

Kart NG-390 kapsamındaki iş, PR #516 (`task/ng-390` → `dev`, taslak) içinde iki commit olarak yapıldı:

1. `706b71325` — `feat(g1): NDA and withdrawal columns on ConsortiumSeat, tenant G1 rule choices (NG-390, WIP)`
   - `ConsortiumSeat` tablosuna NDA alanları (`ndaSignedAt`, `ndaSignedById`) ve çekilme alanları eklendi; `SeatStatus` enum'una `WITHDRAWN` değeri eklendi. Ek (additive) migration ve geri alma (down) dosyası yazıldı.
   - `src/lib/gates/g1-rules.ts`: kiracının kendi G1 tercihleri kod varsayılanlarının üzerinde çözülüyor. Yeni kiracı oluşturma yolları NDA ve bütçe-payı kurallarıyla başlıyor.
2. `49ccb577c` — `feat(g1): record seat NDA, withdraw a member, G1 NDA rule (NG-390)`
   - **G1 NDA kaydı:** bir koltuğun NDA'sı imzalayan rol tarafından üye üzerinde kaydediliyor; yeni üye NDA'yı temizliyor (`src/modules/m8/server/seat-member-records.ts`, `actions.ts`).
   - **Ortak çekilmesi (WITHDRAWN):** üye çekilebiliyor (gerekçe zorunlu); koltuk yeniden açılıyor ve G1 yeniden koşuyor.
   - **G1 NDA kuralı:** kritik koltukta NDA yoksa ve kiracı kuralı açıksa G1 reddediyor. Kural yalnızca yeni kiracılar için açık; geriye dönük (backfill) yok.
   - UI: `src/app/.../pipeline/[id]/consortium/manager.tsx` ve `actions.ts` güncellendi; `messages/tr.json` ve `messages/en.json` her iki dile anahtar ekledi.
   - Yeni kiracı oluşturma yolları (`scripts/create-superadmin.ts`, `scripts/beta-onboarding.ts`, `src/lib/auth.ts`, `src/lib/oauth-registration.ts`) `withNewTenantGateRules(...)` ile sarıldı; mevcut kiracının güncelleme dalı değişmedi.

## Kanıt (ham çıktı)

### a) Commit listesi (`origin/dev..task/ng-390`)

Not: yerel `dev` ref'i eskiydi ve `dev..task/ng-390` 30'dan fazla sahte commit listeledi. Doğru karşılaştırma için `origin/dev` kullanıldı (merge-base `7e403d4e1`, `origin/dev` = `f92a0b67`).

```
49ccb577c feat(g1): record seat NDA, withdraw a member, G1 NDA rule (NG-390)
706b71325 feat(g1): NDA and withdrawal columns on ConsortiumSeat, tenant G1 rule choices (NG-390, WIP)
```

### b) PR durumu (`gh pr view 516`)

```
{"baseRefName":"dev","headRefName":"task/ng-390","headRefOid":"49ccb577c1794d0b30c996b25926c21a1d929dda","isDraft":true,"mergeStateStatus":"CLEAN","number":516,"state":"OPEN","title":"feat(g1): record seat NDA, withdraw a member, G1 NDA rule (NG-390)"}
```

### c) CI kontrolleri (`gh pr checks 516`, ham çıktı, exit=0)

```
build-and-test	pass	7m25s	https://github.com/yaslan/nexagrant/actions/runs/47436537345/job/145403024858
cordis-worker	pass	36s	https://github.com/yaslan/nexagrant/actions/runs/47436537345/job/145403024470
e2e (1)	pass	11m35s	https://github.com/yaslan/nexagrant/actions/runs/47436537345/job/145406967225
e2e (2)	pass	18m24s	https://github.com/yaslan/nexagrant/actions/runs/47436537345/job/145406967302
e2e (3)	pass	17m36s	https://github.com/yaslan/nexagrant/actions/runs/47436537345/job/145406967326
e2e (4)	pass	17m45s	https://github.com/yaslan/nexagrant/actions/runs/47436537345/job/145406967196
e2e (heavy)	pass	6m34s	https://github.com/yaslan/nexagrant/actions/runs/47436537345/job/145406967288
e2e-gate	pass	5s	https://github.com/yaslan/nexagrant/actions/runs/47436537345/job/145416506304
i18n-audit	pass	33s	https://github.com/yaslan/nexagrant/actions/runs/47436537328/job/145403024138
lighthouse-a11y	pass	2m46s	https://github.com/yaslan/nexagrant/actions/runs/47436537167/job/145403024112
rls-check	pass	32s	https://github.com/yaslan/nexagrant/actions/runs/47436537209/job/145403024123
```

Sayım: 11 kontrol, 11 pass.

### d) Yerel odaklı birim testleri (Linux, WSL, bu oturumda koşuldu)

Komut: `npx vitest run tests/g1-nda-rules.test.ts tests/gates.test.ts tests/consortium-g1-loi-blocker.test.tsx tests/consortium-g1-share-blocker.test.tsx src/modules/m8/server/seat-transitions.test.ts` (süre duvarı: `timeout 900`)

```
 ✓ tests/g1-nda-rules.test.ts (10 tests)
 ✓ tests/gates.test.ts (77 tests)
 ✓ src/modules/m8/server/seat-transitions.test.ts (12 tests)
 ✓ tests/consortium-g1-loi-blocker.test.tsx (2 tests)
 ✓ tests/consortium-g1-share-blocker.test.tsx (8 tests)

 Test Files  5 passed (5)
      Tests  109 passed (109)
exit=0
```

### e) Yerelde KOŞULMAYANLAR (dürüst beyan)

- Tam `pnpm gate` (db:generate, lint, typecheck, i18n:check, rls:check, rls:bypass-check, rls:verify, e2e, alerts:check) bu alt işte yerelde koşulmadı; kapının kanıtı CI çıktısıdır (bkz. c).
- Canlı test `tests/g1-gate.live.test.ts` (130 satır ekleme) yerelde koşulmadı; PR'da CI `build-and-test` içinde geçti.
- Mutant (kasıtlı bozulma) testi koşulmadı.

## Değişen dosyalar (`git diff --stat origin/dev...task/ng-390`)

```
 docs/DATA_MODEL.md                                 |  10 ++
 messages/en.json                                   |  20 +++
 messages/tr.json                                   |  20 +++
 .../add-consortium-seat-nda-withdrawal.down.sql    |  42 +++++++
 .../add-consortium-seat-nda-withdrawal.sql         |  54 +++++++++
 prisma/migrations/apply-order.txt                  |   1 +
 prisma/schema.prisma                               |  23 ++++
 scripts/beta-onboarding.ts                         |   4 +-
 scripts/create-superadmin.ts                       |   3 +
 .../pipeline/[id]/consortium/actions.ts            |  40 +++++-
 .../pipeline/[id]/consortium/manager.tsx           | 135 ++++++++++++++++++++-
 src/lib/auth.ts                                    |   4 +-
 src/lib/gates/evaluate.ts                          |  19 ++-
 src/lib/gates/g1-consortium.ts                     |  36 +++++-
 src/lib/gates/g1-rules.ts                          |  72 +++++++++++
 src/lib/gates/reasons.ts                           |   1 +
 src/lib/hooks/use-gate-reason-text.ts              |   1 +
 src/lib/oauth-registration.ts                      |   4 +-
 src/lib/scoring/defaults.ts                        |   6 +
 src/modules/m8/server/actions.ts                   |  82 +++++++++++++
 src/modules/m8/server/seat-member-records.ts       | 129 ++++++++++++++++++++
 src/modules/m8/server/seat-transitions.test.ts     |   3 +-
 src/modules/m8/server/seat-transitions.ts          |   5 +-
 tests/consortium-g1-loi-blocker.test.tsx           |   5 +
 tests/consortium-g1-share-blocker.test.tsx         |   5 +
 tests/consortium-page-live-demand-m8.test.tsx      |   2 +
 tests/e2e/ng-390-consortium-nda-withdraw.spec.ts   | 133 ++++++++++++++++++++
 tests/g1-gate.live.test.ts                         | 130 +++++++++++++++++++-
 tests/g1-nda-rules.test.ts                         |  86 +++++++++++++
 tests/gates.test.ts                                |   4 +
 tests/helpers/gate-rules.ts                        |   9 ++
 tests/where-guard-src.test.ts                      |   4 +
 32 files changed, 1080 insertions(+), 12 deletions(-)
```

## Riskler

1. **Yeni kiracı varsayılanı:** NDA ve bütçe-payı kuralları yeni kiracılarda açık. Bu, kiracı oluşturma yollarının (`auth.ts`, `oauth-registration.ts`, `beta-onboarding.ts`, `create-superadmin.ts`) hepsinde `withNewTenantGateRules` ile sarıldığı anlamına geliyor. Bir yol atlanırsa yeni kiracı kuralsız başlar. Bu alt işte yollar kod okumasıyla doğrulandı; canlı bir kiracı oluşturma akışı koşulmadı.
2. **Geriye dönük yok:** Mevcut kiracılarda kural açılmıyor (commit gövdesi). Mevcut kiracılar NDA olmadan G1'i geçebilir; bu kasıtlı bir karar ama ürün tarafında görünür bir fark.
3. **Şema değişikliği:** Ek migration + down dosyası var. Canlıya çıkışta `docs/RELEASE_CHECKLIST.md` migration sırası izlenmeli (`prisma/migrations/apply-order.txt` değişti).
4. **WIP commit mesajı:** `706b71325` mesajında "WIP" geçiyor; son commit `49ccb577c` tamamlanmış. Squash edilip edilmeyeceği merge kararına bağlı.
5. **Yerel `dev` ref'i eski:** Bu oturumda yerel `dev` ile fark alındığında sahte commit listesi çıktı. Gözden geçiren kişi `origin/dev` ile karşılaştırmalı.

## Açık sorular

1. Kart metninin tamamı bu alt işe verilmedi; yalnızca özet geldi. Kartta yazanlarla çelişki olup olmadığı, kartın tam metni gelmeden kesin olarak doğrulanamıyor. Bu alt işte bilinen bir çelişki bulunmadı.
2. PR #516 taslaktan çıkarılıp review'a alınacak mı? Hüküm ve onay merge kararına karşılık gelir; burada karar verilmedi.
3. Canlı test (`g1-gate.live`) ve mutant kanıtı PR'a eklenecek mi? Şu anda kanıt CI'da.

## Sonraki adım

- PR #516 için karar: taslaktan çıkarma ve review ataması (sahibi karar verir).
- Gerekirse yerelde `pnpm gate` (izole DB ile, `docs/RELEASE_CHECKLIST.md` ve CLAUDE.md'deki worktree gate talimatı) koşulup canlı test kanıtı eklenebilir.
- Bu rapor `task/ng-390` dalına commit edildi; push yapılmadı (pre-push gate'i bu alt işte gereksiz; kod değişmedi).
