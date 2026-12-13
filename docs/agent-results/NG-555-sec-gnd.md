---
görev: NG-555
kod: NG-555
ajan: sec-gnd
hüküm: KISMEN
tip: bug
platform: Windows 11 Pro 10.0.26300 ana makine; doğrulama WSL Ubuntu-24.04 içinde, worktree ~/alan/FONBRIDGE-ng555 (branch task/ng-555)
---

# NG-555 — M8 modül kapısı: koordinatör koltuk aksiyonları ve /api/outreach/first-message

## Hüküm

**KISMEN.** M8 yazma yolları artık modül kapısından geçiyor (15 yol, kanıtlı). `/api/outreach/first-message` kapısı **yazılmadı**: hangi modüle ait olduğu netleşmedi, lead'in kararını bekliyor (Ö-5). Ö-6 (`m8-outreach-steps` işi) yalnızca raporlandı; ürün kararı.

## Ne yapıldı

1. **Kırmızı kanıt (önce).** Yamasız `origin/dev` üzerinde yeni test `tests/modules/m8-write-gate.test.ts` çalıştırıldı: **14 başarısız / 16 geçti (toplam 30)**. Başarısız yollarda veritabanı, kapıya ulaşmadan çağrılıyordu:
   - `expected Error: tx.opportunity.findFirst to be an instance of ModuleAccessError` (addSeat)
   - `expected Error: tx.consortiumSeat.findFirst ...` (findCandidates)
   - `expected null to be an instance of ModuleAccessError` (m8.confirmSeatAssignment; işlem refusal olmadan dönmüş)
   Yalnızca NG-540'ın `markOutreachStepSentAction` yolu geçiyordu.
2. **Kapı eklendi.** `assertModuleWrite('M8')` (tek kaynak `src/lib/modules/access.ts`, mantık kopyalanmadı), rol kontrolünden sonra ve her yazmadan önce:
   - `src/app/[locale]/(app)/[workspace]/pipeline/[id]/consortium/actions.ts`: 8 çağrı. Ö-4'te istenen `confirmSeat`, `declineSeat`, `addSeat`, `assignSeat`, `recordNdaForSeat`, `withdrawMemberFromSeat`, ayrıca `findCandidates` (SeatCandidate yazar; aynı sınıf, kapsam dışından eklendi).
   - `src/modules/m8/server/actions.ts`: 7 çağrı. `computeSeatCandidates` (SeatCandidate yazar; kapsam dışından eklendi), `inviteCandidateToSeat`, `confirmSeatAssignment`, `declineSeatInvitation`, `setSeatMemberStage`, `recordSeatNdaAction`, `withdrawSeatMemberAction`.
   - `markOutreachStepSentAction` NG-540'tan beri kapılıydı; değişmedi.
3. **Yeşil.** `m8-write-gate.test.ts`: **30/30 geçti**. `pnpm lint` çıkış 0, `pnpm typecheck` çıkış 0.

## Mutasyon kanıtı (her kapı tek tek kaldırıldı, dosya her seferinde geri yüklenip sayımla doğrulandı: 7 m8 / 8 consortium)

| Kaldırılan kapı | Sonuç |
|---|---|
| m8 `computeSeatCandidates` | KIRMIZI (1 başarısız) |
| m8 `inviteCandidateToSeat` | KIRMIZI |
| m8 `confirmSeatAssignment` | KIRMIZI |
| m8 `declineSeatInvitation` | KIRMIZI |
| m8 `setSeatMemberStage` | KIRMIZI |
| m8 `recordSeatNdaAction` | KIRMIZI |
| m8 `withdrawSeatMemberAction` | KIRMIZI |
| consortium `markOutreachStepSentAction` | KIRMIZI |
| consortium `addSeat` | KIRMIZI |
| consortium `findCandidates` | KIRMIZI |
| consortium `assignSeat` | KIRMIZI |
| consortium `confirmSeat` | 30 geçti (yedek) |
| consortium `declineSeat` | 30 geçti (yedek) |
| consortium `recordNdaForSeat` | 30 geçti (yedek) |
| consortium `withdrawMemberFromSeat` | 30 geçti (yedek) |

**Yorum.** Dört consortium sarmalayıcısının kapısı tek başına kaldırılınca test kırılmıyor, çünkü onları çağıran M8 aksiyonunun kendi kapısı hâlâ reddediyor (savunma derinliği). Dört sarmalayıcının **hem** consortium hem M8 katmanı birlikte kaldırıldığında 8 test kırıldı (4 consortium + 4 m8). Yani her yol iki katmanla korunuyor; tek katman kaldırılınca bile test uyarmaz. Bu bilinçli bir boşluk; gerekirse testi sarmalayıcı düzeyinde de sıkılaştırabilirim.

## Ö-5 — `/api/outreach/first-message`: lead'e SORU

**Durum.** Route (`src/app/api/outreach/first-message/route.ts`) yalnızca `requireTenantApi({write:true})` ve `can(asRole(role),'send_first_message')` kullanıyor; `ModuleState` / `assertModule*` çağrısı yok. SMTP ile e-posta gönderiyor.

**Kanıt (kapsam kararı).** UI çağrıcıları iki modülde:
- M1 partner sayfası: `src/app/[locale]/(app)/[workspace]/partners/[pic]/page.tsx` → `PartnerOutreach` → `FirstMessageDelivery` → `FirstMessageSender` (`src/modules/m1/ui/FirstMessageSender.tsx:84` fetch).
- M8 koordinatör yöneticisi: `src/app/[locale]/(app)/[workspace]/pipeline/[id]/consortium/manager.tsx:986` → `FirstMessageDelivery` → aynı `FirstMessageSender`.

Route ve UI M1 partner-intel kodu; ama M8 konsorsiyum ekranı da aynı gönderimi kullanıyor. **Sahiplik belirsiz**, bu yüzden kapı eklenmedi.

**Canlı kanıt (ölçüm, geçici test silindi).** M8 KAPALI kiracıda `POST /api/outreach/first-message`: HTTP 200, gövde `{"success":true,"messageId":"msg-1"}`, `sendFirstMessage` 1 kez çağrıldı, `ModuleState` okuması 0. Yani M8 kapalıyken uç nokta mesaj gönderiyor.

**Soru:** Bu uç nokta hangi modülün kapısında olmalı?
- (a) M1 (partner outreach) — M8 ekranındaki kullanım M1 kapısına bağlı kalır; M8 kapalıyken M8 ekranından gönderim çalışmaya devam eder ve bu kabul edilir mi?
- (b) M8 — M8 kapalıyken her iki modülden gönderim reddedilir; M1 kullanıcıları için bu bir davranış değişikliğidir.
- (c) İkisi birden (M1 veya M8 açık olmalı) — kapı mantığı için yeni karar gerekir (`src/core/modules/state-machine.ts` sahibinden onay).

Karar gelene kadar bu route değiştirilmedi.

## Ö-6 — `src/lib/jobs/tasks/m8-outreach-steps.ts` (YALNIZCA RAPOR, kod değişmedi)

`runOutreachSteps` tüm canlı kiracıları (`prisma.tenant.findMany`) dolaşıp her biri için `runTenantOutreachSteps` çağırıyor. Her iki dosyada (`m8-outreach-steps.ts`, `src/modules/m8/server/outreach-schedule.ts`) `moduleState|ModuleState|assertModule|checkModuleAccess|canAccess` aramasının sonucu: **eşleşme yok**. Yani iş, kiracının M8 `ModuleState` değerini okumuyor; M8 kapalı bir kiracı için takvim adımları (taslak/gönderim) çalışmaya devam edebilir. Bu bir ürün kararı (işin kapalı modülde durması mı, yoksa takvimin tamamlanması mı istenir); kod değiştirilmedi.

## Değişen dosyalar

- `src/app/[locale]/(app)/[workspace]/pipeline/[id]/consortium/actions.ts` (commit 37c10aa6)
- `src/modules/m8/server/actions.ts` (commit 37c10aa6)
- `tests/modules/m8-write-gate.test.ts` — yeni (commit 37c10aa6)
- `tests/consortium-aday-bul-m8-rule.test.ts`, `tests/consortium-find-candidates-reason.test.ts`, `tests/m8-seat-candidates-form-errors.test.ts`, `tests/server-action-missing-id.test.ts` — kapı bağımlılığı için `assertModuleWrite` stub'ı (commit 37c10aa6)
- `tests/action-missing-id.live.test.ts`, `tests/consortium-find-candidates-pilot.live.test.ts`, `tests/g1-gate.live.test.ts`, `tests/member-stage.live.test.ts`, `tests/outreach-schedule.live.test.ts`, `tests/seat-assignment-authz.live.test.ts`, `tests/seat-decline.live.test.ts` — aynı stub (bu commit)
- `docs/agent-results/NG-555-sec-gnd.md` (bu rapor)

## Birim test paketi (tam koşu, veritabanı kurulu, izole DB)

- İlk koşu (DB yok): 9 dosya başarısız; nedenleri: `DATABASE_URL is not set` (5 canlı dosya, ortam) ve benim kapıma bağlı mock eksikliği (4 dosya, `tenantScopeOf`/`prisma`/`headers` yok). Mock'lar düzeltildi.
- İkinci koşu (DB kurulu): 7 canlı dosya başarısız; nedenler: `headers was called outside a request scope` (kapı `auth()` çağırıyor, oturum mock'lanmamış) ve kiracıda M8 kapalı (`ModuleAccessError`). Yedi dosyaya aynı stub eklendi.
- **Son koşu: `Test Files 796 passed | 4 skipped (800)`, `Tests 11069 passed | 76 skipped (11145)`, 0 başarısız.** `UNIT_EXIT=0`.

**Açık not (sınırlama).** Yedi canlı dosyaya eklenen stub nedeniyle bu dosyalar kapıyı **test etmiyor**; kapının kanıtı yalnızca `m8-write-gate.test.ts` (veritabanına değmeden M8 KAPALI reddi) ve mutasyon koşusudur. Canlı, gerçek kapılı bir M8-kapalı testi eklemek ayrı bir iş olarak önerilir.

## Riskler

- Ö-5 açık: `/api/outreach/first-message` M8 kapalıyken mesaj gönderiyor (ölçüldü). Sahiplik kararına kadar bu bir boşluk.
- Ö-6 açık: M8 kapalı kiracılarda takvim adımları çalışmaya devam edebilir (kod okundu, ürün kararı bekliyor).
- NG-539 (PR #606) da `consortium/actions.ts` dosyasına dokunuyor; birleşme çakışması olabilir. Birleştirme sırası lead'in kararı.
- Pre-push kancası tam `pnpm gate` (e2e dahil) koşar; bu rapor yazılırken henüz çalışmadı. Sonucu `git ls-remote` ile doğrulanacak (aşağıda).

## Açık sorular

1. Ö-5: `/api/outreach/first-message` hangi modülün kapısında olmalı — (a) M1, (b) M8, (c) ikisi birden? (Yukarıdaki seçenekler.)
2. Ö-6: `m8-outreach-steps` işi M8 kapalı kiracılarda durmalı mı?

## Sonraki adım

- Lead Ö-5 kararını verince aynı kapı desenini (`assertModuleWrite('M8')` veya uygun modül) route'a ekleyip `m8-write-gate.test.ts` içine bir uç nokta durumu ekleyeceğim; kırmızı/yeşil ve mutasyon kanıtı tekrarlanacak.
- Push: `task/ng-555` tam gate ile itilecek, sonuç `git ls-remote` ile doğrulanacak; yeşilse `dev`'e TASLAK PR açılacak. Birleştirilmeyecek.

## Ham kanıt özeti

- `m8-write-gate.test.ts` yamasız origin/dev: 14 failed / 16 passed (30)
- `m8-write-gate.test.ts` yeşil: 30 passed
- Tam birim: `Test Files 796 passed | 4 skipped (800)`, `Tests 11069 passed | 76 skipped (11145)`, `UNIT_EXIT=0`
- Yedi canlı dosya (kapı stub'lı): 7 passed, 130 tests passed
- `pnpm lint`: çıkış 0; `pnpm typecheck`: çıkış 0
- Ö-5 ölçümü (geçici test, silindi): M8 kapalı, POST → 200, `sendFirstMessage` 1 çağrı, ModuleState okuma 0
