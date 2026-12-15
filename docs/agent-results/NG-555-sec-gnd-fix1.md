---
görev: TASK-MXKC0JRA3I1K4 (NG-555)
kod: NG-555
ajan: sec-gnd
hüküm: DÜZELTME TAMAM — Ö-1, Ö-2, Ö-3, Ö-4, Ö-7 uygulandı; lint, typecheck, i18n ve tam test paketi yeşil; her kapı mutasyonu kırmızı. Ö-5 ve Ö-6 bilerek dokunulmadı.
tip: fix (PR #614, dal task/ng-555, düzeltme turu fix1; önceki head 7980ac23, inceleme REVIEW-NG555-crw5)
platform: Windows 11 Pro ana makine (düzenleme, git). Testler, lint, typecheck ve i18n WSL Ubuntu-24.04 (Linux) içinde koştu. Dokunulan kod platforma bağlı değil (HTTP route, server action, React bileşeni, JSON i18n). mac koşulamadı: bu makinede mac yok; yol ve süreç mantığı değişmedi.
---

# NG-555 fix1 — REVIEW-NG555-crw5 düzeltme turu

## Hüküm

İncelemenin istediği düzeltmeler (Ö-1, Ö-2, Ö-3, Ö-4, Ö-7) uygulandı ve doğrulandı. Ö-5 (yedi canlı dosyada kapı stub'ı) ve Ö-6 (`getConflicts` okuma kapısı) brife göre ayrı kartlar olacak; bu turda değiştirilmedi.

## Ne yapıldı

**Ö-1 — sarmalayıcı kapıları testle korunuyor.** `tests/modules/m8-write-gate.test.ts`:
- `vi.mock('@/modules/m8/server/actions')` ile dört iç M8 fonksiyonu (`confirmSeatAssignment`, `declineSeatInvitation`, `recordSeatNdaAction`, `withdrawSeatMemberAction`) `vi.fn(real.…)` sarmalayıcısına alındı. Doğrudan vakalar gerçek kapıyı kullanmaya devam eder.
- Dört yeni vaka: `consortium.confirmSeat/declineSeat/recordNdaForSeat/withdrawMemberFromSeat` M8 OFF iken `ModuleAccessError` (`MODULE_OFF`) fırlatır, iç fonksiyon hiç çağrılmaz, `prisma`/`tx` dokunulmaz.

**Ö-2 — M1 refusal'ı kullanıcıya doğru anlatılıyor.** `src/modules/m1/ui/FirstMessageSender.tsx` `errorKey()`:
- `MODULE_OFF` ve `PLAN_UPGRADE_REQUIRED` → `moduleOff`; `READ_ONLY_PLAN` → `readOnlyPlan`; diğerleri `generic` kalır.
- `messages/tr.json` ve `messages/en.json`, `Consortium.outreach.send.error` altına iki anahtar (iki dilde). Metinler "yeniden deneyin" demez: modülün kapalı ya da planın kapsamı dışında olduğunu, ya da planın yalnız okuma izni verdiğini söyler.
- Yeni bileşen testi: `tests/first-message-sender-errors.test.tsx` (5 vaka, RTL + jsdom, `fetch` taklidi, metnin tam anahtar değeriyle eşleşmesi).

**Ö-3 — yanlış "aynı biçim" iddiası düzeltildi.** `docs/agent-results/NG-555-sec-gnd-m1.md` artık route'un kendi deseni `{ success:false, reason }` olduğunu ve `call-detail-api.ts:147`'nin `{ error, code, module }` döndürdüğünü, yani aynı biçim olmadığını yazıyor. Route'taki aynı yanlış yorum (`src/app/api/outreach/first-message/route.ts`) da düzeltildi.

**Ö-4 — computeSeatCandidatesForm modül refusal'ını ayrı kod olarak döndürüyor.**
- `src/modules/m8/server/errors.ts`: `MODULE_OFF_CODE = 'moduleOff'`, `READ_ONLY_PLAN_CODE = 'readOnlyPlan'`; `SeatCandidateErrorCode` birliğine eklendi.
- `src/modules/m8/server/actions.ts` `computeSeatCandidatesForm` catch'i: `ModuleAccessError` → `READ_ONLY_PLAN` ise `readOnlyPlan`, değilse `moduleOff`. `console.error` çağrılmaz.
- `src/modules/m8/components/find-candidates-button.tsx`: bu iki kodu `Consortium.moduleOff` / `Consortium.readOnlyPlan` metinleriyle gösterir (tr + en).
- `tests/m8-seat-candidates-form-errors.test.ts`: `@/lib/modules/access` taklidine `ModuleAccessError` eklendi ve iki vaka yazıldı. Not: taklit `importOriginal` ile değil elle yazıldı, çünkü gerçek modül `auth` → `db` zincirini çekip bu test dosyasını kırıyordu. Bu dosya, Ö-4 değişikliği yapılana kadar yeşildi; değişiklik onu kırdı, düzeltildi.

**Ö-7 — karar kaydı.** `docs/ROADMAP.md` `## Açık kararlar` bölümüne `### NG-555 karar kaydı (2026-12-12, sec-gnd fix1)` altında K-0016 ve K-0022 satırları eklendi. K-0022'nin uygulama durumu açıkça yazıldı: zamanlanmış `m8-outreach-steps` işinin ModuleState'e bakıp bakmadığı bu turda doğrulanmadı (Ö-6).

**Ö-5 ve Ö-6:** dokunulmadı (brif madde 6).

## Kanıt (ham çıktı)

### Kalite kapıları
```
pnpm lint        → LINT_EXIT=0
pnpm typecheck   → TYPECHECK_EXIT=0
pnpm i18n:check  → ✅ i18n check passed: both catalogs agree, every key used in src/ resolves, and no file gained hard-coded text.
```

### Tam test paketi (`pnpm test`, WSL)
```
 Test Files  797 passed | 4 skipped (801)
      Tests  11083 passed | 76 skipped (11159)
TEST_EXIT=0
```
Log: `~/ng555-fix1-test.log` (WSL).

### Yeni ve değişen vakalar
```
tests/modules/m8-write-gate.test.ts          34 passed (34)   [Ö-1: +4 sarmalayıcı vakası]
tests/m8-seat-candidates-form-errors.test.ts  9 passed (9)    [Ö-4: +2 vaka]
tests/first-message-sender-errors.test.tsx    5 passed (5)    [Ö-2: yeni dosya]
```

### Mutasyon tablosu (her kapı tek tek kaldırıldı; sonra dosya HEAD'den geri yüklendi)

| # | Kaldırılan / bozulan | Kırmızı olan vaka | Sonuç |
|---|---|---|---|
| Ö-1a | `consortium/actions.ts` `confirmSeat` içindeki `assertModuleWrite('M8')` | `consortium.confirmSeat → m8.confirmSeatAssignment` | `Tests 1 failed \| 33 passed (34)`; gate satırı 8 → 7 |
| Ö-1b | `declineSeat` | `consortium.declineSeat → m8.declineSeatInvitation` | `Tests 1 failed \| 33 passed (34)` |
| Ö-1c | `recordNdaForSeat` | `consortium.recordNdaForSeat → m8.recordSeatNdaAction` | `Tests 1 failed \| 33 passed (34)` |
| Ö-1d | `withdrawMemberFromSeat` | `consortium.withdrawMemberFromSeat → m8.withdrawSeatMemberAction` | `Tests 1 failed \| 33 passed (34)` |
| Ö-2 | `FirstMessageSender` `errorKey`: `case 'MODULE_OFF'` bozuldu | `MODULE_OFF → …moduleOff` (tr), `MODULE_OFF in English` | `Tests 2 failed \| 3 passed (5)` |
| Ö-4 | `computeSeatCandidatesForm`: `if (e instanceof ModuleAccessError)` dalı devre dışı | `M8 off … → MODULE_OFF → moduleOff`, `read-only plan … → readOnlyPlan` | `Tests 2 failed \| 7 passed (9)` |
| Ö-5 (inceleme) | `first-message/route.ts` M1 kapısı | incelemede koşuldu (`first-message-route.test.ts`, 2 kırmızı); bu turda route'un kapısına dokunulmadı, yalnız yorum düzeltildi | — |

Ö-1 notu: dört sarmalayıcı mutasyonunda doğrudan (wrapper'sız) `WRITE_PATHS` vakaları yeşil kaldı. Beklenen: iç M8 kapısı hâlâ reddediyor (savunma derinliği). Yakalayan yeni sarmalayıcı vakalarıdır; dört mutasyonda da tam bir vaka kırmızı oldu.

Mutasyon sonrası dosya durumu: `consortium/actions.ts` için `M8 gate lines 8 (HEAD: 8)`, `git status` o dosyayı göstermiyor. Ö-2 ve Ö-4 sonrası `grep` ile gerçek kod satırları yeniden doğrulandı (`case 'MODULE_OFF'`: 1, `XMODULE_OFF`: 0; `ModuleAccessError && false`: 0).

## Değişen dosyalar

Kod ve test (11 değişen + 1 yeni):
- `src/modules/m8/server/errors.ts` — `MODULE_OFF_CODE`, `READ_ONLY_PLAN_CODE`
- `src/modules/m8/server/actions.ts` — `computeSeatCandidatesForm` catch (ModuleAccessError dalı, console.error yok)
- `src/modules/m8/components/find-candidates-button.tsx` — iki yeni kodun metni
- `src/modules/m1/ui/FirstMessageSender.tsx` — `errorKey` ayrımı
- `src/app/api/outreach/first-message/route.ts` — yalnız yorum (Ö-3)
- `messages/tr.json`, `messages/en.json` — 4 yeni anahtar × 2 dil: `Consortium.outreach.send.error.moduleOff`, `Consortium.outreach.send.error.readOnlyPlan`, `Consortium.moduleOff`, `Consortium.readOnlyPlan`
- `tests/modules/m8-write-gate.test.ts` — Ö-1
- `tests/m8-seat-candidates-form-errors.test.ts` — Ö-4 (+ access taklidi)
- `tests/first-message-sender-errors.test.tsx` — Ö-2 (yeni)
- `docs/ROADMAP.md` — Ö-7
- `docs/agent-results/NG-555-sec-gnd-m1.md` — Ö-3

## Riskler

- **Ö-5 ve Ö-6 açık.** Yedi canlı dosyada kapı stub'lu; `getConflicts` ve zamanlanmış job'un kapısı doğrulanmadı. Brife göre ayrı kartlar.
- **Ö-4 metin kapsamı.** `ModuleAccessError`'ın `reason`'ı `MODULE_OFF`/`READ_ONLY_PLAN` dışında (`COMING_SOON`, `PILOT_MANAGERS_ONLY` vb.) gelirse `moduleOff` metni gösterilir. Metin "kapalı ya da planın kapsamı dışında" olduğu için yanlış değil, ama bu iki neden için ayrı metin isterseniz karar gerekir.
- **Gate tam değil.** `pnpm test` koştu (live DB dosyaları dahil, bunlar WSL'de DB'ye bağlı). Tam `pnpm gate` (e2e, `rls:verify`, `alerts:check`) bu turda koşulmadı; pre-push kancası onu push sırasında koşturacak.
- **K-0016/K-0022 raporlarda geçiyordu, docs'ta kayıt yoktu.** ROADMAP satırları brifteki karar metninden yazıldı; patron onayı gerekir.

## Açık sorular

1. ROADMAP K-0016 ve K-0022 satırları yazıldı. Patron bunları onaylıyor mu? (Varsayılan: kabul; geri alınabilir.)
2. Ö-5/Ö-6 ayrı kart mı açılacak? Brif "ayrı kartlar olacak" diyor; kart oluşturulmadı.

## Push

- Dal: `task/ng-555` → `origin`. Merge yok; PR #614 açık kalır.
- Betik: `~/ng555-push3.sh` (`PUSH_EXIT=$?` yazar). Başlatma: `setsid nohup bash ~/ng555-push3.sh > ~/ng555-push3.log 2>&1 < /dev/null & disown`.
- Push sonucu (`PUSH_EXIT` ve `pgrep -af "origin task/ng-555"` çıktısı) bu dosyanın commit'ine girmez: push, rapor commit'inden sonra başlar. Sonuç `~/ng555-push3.log` içinde; sohbet mesajında ayrıca verilir.

## Sonraki adım

1. Push'un pre-push gate'i (tam `pnpm gate`) geçmesi beklenir; kanca kilit kuyruğunda bekleyebilir.
2. PR #614 yeniden incelemeye.
3. Ö-5 ve Ö-6 için iki ayrı kart.
