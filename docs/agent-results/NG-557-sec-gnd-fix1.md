---
görev: TASK-MXKK2HY2FALWF
kod: NG-557
ajan: sec-gnd
tip: fix (inceleme düzeltmesi, REVIEW-NG557 crw5 "DEĞİŞİKLİK İSTE")
hüküm: TAMAMLANDI — Ö-2 ve Ö-3 kodda kapandı (kırmızı→yeşil kanıtlı, mutasyon kanıtlı). Push+tam gate sonucu bu raporun yazıldığı anda henüz bekleniyor; sonuç aşağıda "Push / gate" bölümünde.
platform: Linux (WSL2 Ubuntu-24.04 üzerinde, worktree /home/aslan/alan/.agentspace/worktrees/nexagrant/sec-gnd-ng557). Dokunulan kod platforma bağlı değil (DB bağlantısı, vitest). Windows/mac'te koşulmadı: koşulamadı — testler canlı Postgres (Docker konteyneri) gerektiriyor; bu makinede Docker yalnız WSL tarafında.
---

# NG-557#fix1 — M8 takip adımları: inceleme düzeltmesi

Kaynak inceleme: `D:\agentdesk\docs\agent-results\REVIEW-NG557-crw5.md` (PR #618, head `7a579ff8`, hüküm DEĞİŞİKLİK İSTE).
Dal: `task/ng-557`. Önceki commit: `7a579ff8` (NG-557 ana düzeltmesi).

## Ne yapıldı

| Bulgu | Önem | Durum | Ne değişti |
|---|---|---|---|
| Ö-2 | ORTA (düzeltme gerekli) | **Kapandı** | `tests/seat-decline.live.test.ts`: iki kiracıya `Subscription` (planId `pro`, ACTIVE) + `ModuleState` M8=`ON`; afterAll'a `moduleState`/`subscription` temizliği; "başka iş koşusu" testine `tenantsSkipped === 0` ve ikinci (açık kalan) koltuğun adımlarının işlendiği assert'i. |
| Ö-3 | DÜŞÜK (test boşluğu) | **Kapandı** | `tests/m8-outreach-module-gate.live.test.ts`: ikinci bir kiracı (M8 ON, pro) ve yeni test: birinci kiracının erişim okuması atınca `tenantsFailed === 1`, `errors = ['gate read failed']`, birinci kiracının adımları değişmez, `send` onun koltuğu için çağrılmaz, ikinci kiracı işlenir. |
| Ö-2 çağıranlar | — | Tarandı | `tests/outreach-schedule.live.test.ts` zaten M8 ON + pro kuruyordu (değişiklik yok). `tests/jobs-schedule.test.ts` yalnız cron satırını sınar (job'u çalıştırmaz). Dört e2e spec (`ng19`, `ng422`, `ng511`, `ng524`) `runOutreachSteps`'i `tenantIds: [TENANT]` ile çağırıyor; `TENANT` seed'in `demo-tenant`ı, seed bu kiracıya abonelik varsa M8'i ON yazıyor (`prisma/seed.ts:460-482`). Kod değişikliği gerekmedi; doğrulama tam gate'in e2e aşamasında. |
| Ö-1 (PILOT) | ORTA — **patron kararı** | Kodda DEĞİŞTİRİLMEDİ | Aşağıda "Açık kararlar". |
| Ö-4 (MISSED iptali) | ORTA — **patron kararı** | Kodda DEĞİŞTİRİLMEDİ | Aşağıda "Açık kararlar". |
| Ö-5, Ö-6 | DÜŞÜK / BİLGİ | Dokunulmadı (öneri düzeyi) | — |

Job kodu (`src/lib/jobs/tasks/m8-outreach-steps.ts`) bu düzeltmede **değiştirilmedi**; mutasyon denemeleri sırasında değiştirildi ve `git checkout` ile geri alındı (`git status` temiz).

## Kanıt

### 1. Kırmızı (Ö-2 sınaması, fikstür düzeltilmeden önce)

`tests/seat-decline.live.test.ts` yeni assert ile, fikstür henüz düzeltilmeden:

```
× the refusal needs no job run: a later run sends nothing and drafts nothing for the seat
AssertionError: expected 2 to be +0 // Object.is equality
 ❯ tests/seat-decline.live.test.ts:178:35
  expect(result.tenantsSkipped).toBe(0);
Tests  1 failed | 7 passed (8)
```

`tenantsSkipped = 2`: iki kiracı da M8 kapısıyla atlanıyordu; job no-op'tu. (Log: `/home/aslan/ng557-fix1-red.log`.)

### 2. Yeşil (fikstür + Ö-3 testi sonrası)

```
✓ tests/m8-outreach-module-gate.live.test.ts (3 tests)
✓ tests/seat-decline.live.test.ts (8 tests)
✓ tests/outreach-schedule.live.test.ts (10 tests)
Test Files  3 passed (3)
Tests  21 passed (21)
EXIT 0
```
(Log: `/home/aslan/ng557-fix1-green2.log`.)

Ö-3 testi düzeltilmiş kodda ilk koşuda yeşil geçti (kod zaten fail-closed); bu yüzden onun "kırmızısı" mutasyonla gösterildi (aşağıda). İlk koşuda testin kendi beklentisi hatalıydı (`send` ikinci kiracının adımı için doğru şekilde çağrılıyor); beklenti "yalnız birinci kiracının koltuğu gönderilmez" olacak şekilde daraltıldı — kontrol zayıflatılmadı, kapsam netleştirildi.

### 3. Mutasyon (DoD: "kapı kaldırılınca test KIRMIZI")

| Mutasyon | Sonuç | Log |
|---|---|---|
| M1 — kapı kaldırıldı: `if (!access.allowed && false)` | `m8-outreach-module-gate` **2 kırmızı** (`M8 OFF …`, `M8 ON again …`). `seat-decline` yeşil: o test kapıyı değil job'un işlediğini sınar, beklenen. | `ng557-fix1-mut1-gate.log` |
| M2 — hata yolu fail-open: `moduleAccess(tenantId).catch(() => ({ allowed: true }))` | Ö-3 testi **kırmızı** (`a gate read that throws …`, `:204`). | `ng557-fix1-mut2-failopen.log` |

Her mutasyon uygulandı (`grep` sayımı 1/1), koşuldu, `git checkout -- src/lib/jobs/tasks/m8-outreach-steps.ts` ile geri alındı; `git status` job dosyası için boş.

### 4. Lint, typecheck, ilgili birim testleri

```
== lint (changed files): LINT EXIT 0   (eslint tests/seat-decline.live.test.ts tests/m8-outreach-module-gate.live.test.ts)
== typecheck: TYPECHECK EXIT 0          (tsc --noEmit, tüm proje)
== unit jobs-schedule: Test Files 1 passed · Tests 17 passed · UNIT EXIT 0
```
(Log: `/home/aslan/ng557-fix1-lint.log`.)

## Değişen dosyalar

- `tests/seat-decline.live.test.ts` — fikstür (subscription + ModuleState M8 ON), temizlik, "başka iş koşusu" testinde `tenantsSkipped === 0` ve ikinci koltuk assert'i.
- `tests/m8-outreach-module-gate.live.test.ts` — ikinci kiracı fikstürü (`invitedSeatWithSteps` yardımcısı, birinci kiracı da bunu kullanıyor), temizlik, yeni "gate okuması patlarsa" testi.
- `docs/agent-results/NG-557-sec-gnd-fix1.md` — bu rapor.

Kaynak kodu (`src/`) değişmedi.

## Açık kararlar (patron — kodda değiştirilmedi)

### Karar 1 — Ö-1: M8 `PILOT` kiracıları job'a dahil mi?

- **Durum:** `m8-outreach-steps` `JOB_VIEWER = { role: 'SYSTEM', isPlatformAdmin: false }` ile kapıdan geçiyor. `PILOT` için `canAccessStatus` yalnız `isPlatformAdmin || isMachine || PILOT_ROLES` kabul ediyor (`src/core/modules/state-machine.ts:208, 231-234`). Job bunların hiçbirine uymuyor → `PILOT` kiracılarda job takip taslağı üretmiyor. Öncesinde üretiyordu.
- **Seçenekler:**
  - A) `PILOT` job'a kapalı kalsın (mevcut hal): pilot kiracının takip taslakları durur. Güvenli, ama önizleme kiracısının otomatik işi sessizce kesilir.
  - B) `PILOT` job'a açık olsun: makine/otomatik aktör için `PILOT`'ta da çalışır (`MachineViewer` ilkesiyle tutarlı; API entegrasyonu pilotta da çalışıyor). Davranışı eski hale getirir.
- **Önerim: B.** Kart "M8 kapalı" diyor, `PILOT` kapalı değil; job bir insan oturumu değil, `MachineViewer` ilkesiyle aynı sınıf. Bu bir ürün kararı olduğu için yine de patron onayı gerekir; onaylanırsa `JOB_VIEWER`'a `isMachine` benzeri bir bayrak eklemek state-machine'de tek yerde yapılır (kopya yok).

### Karar 2 — Ö-4: M8 açılışında gecikmiş adımlar iptal mi edilsin, yoksa geç de olsa mı gönderilsin?

- **Durum:** Kart "bekleyen adımlar iptal edilmez, kaldığı yerden devam eder" diyor. Mevcut `planOutreachSeries` (`src/modules/m8/server/outreach-schedule.ts:99-125`) vadesi geçmiş ilk adımları `MISSED` + `cancel` yapıyor; M8 açıldığı ilk koşuda yalnız en son vadeli adım işleniyor. Test `m8-outreach-module-gate.live.test.ts` (`M8 ON again`) bu davranışı sabitliyor (`byDay[1] === 'CANCELLED'`).
- **Seçenekler:**
  - A) Mevcut kural kalsın: kapalı dönemde biriken adımlar açılışta iptal (`MISSED`) olur. Kart metni güncellenir.
  - B) Kart metni tutulsun: açılışta biriken adımlar geç de olsa işlensin (örn. bir kerelik "geç gönderim" kuralı). Bu, takip kuralının (14 gün) anlamını değiştirir ve geç taslak üretir — dikkat gerektirir.
- **Önerim: A.** Takip mesajı 14 günlük bir pencerede anlam taşıyor; aylar sonra gelen "ilk takip" yanlış zamanda gider. Kart metninin "iptal edilmez" kısmı bu nedenle güncellenmeli. Karar patronun.

## Push / gate

Pre-push kancası tam `pnpm gate` koşar (makine çapı kilit). Push, `setsid -f nohup` ile arka planda, `--no-verify` kullanılmadan, E2E_PORT=3150 ile başlatıldı. Sonuç: `/home/aslan/ng557-push.log` (bu rapor yazılırken: başlatıldı, sonuç bekleniyor). Gate'in e2e aşaması Ö-2 çağıranlarının (dört e2e spec) demo kiracı varsayımını da doğrular.

## Riskler

- Ö-1 ve Ö-4 kararsız: karar gelene kadar `PILOT` kiracılarda takip taslağı durur; geç kalan adımlar açılışta iptal olur. Her ikisi de kart metni ile ürün davranışı arasındaki bilinen farklar.
- Ö-5 (kiracı başına 2 ek sorgu, N+1) ve Ö-6 (kapı ile adım işleme ayrı transaction) açık; kabul edilebilir, izlenecek.
- Gate'in tamamı bu rapor yazılırken koşmadı; yalnız ilgili üç canlı dosya, lint, typecheck ve jobs-schedule birim testi koştu.

## Açık sorular

1. K-0022 = A `PILOT`'u kapsıyor mu? (Karar 1)
2. Açılışta gecikmiş adımlar iptal mi, geç gönderim mi? (Karar 2)

## Sonraki adım

- Patron: Karar 1 ve Karar 2.
- Push+gate sonucu geldiğinde bu raporun "Push / gate" bölümü güncellenir; gate kırmızıysa karar değil kod düzeltmesi açılır.
- Commit: `fix(m8): seat-decline fixture gets M8 + plan; gate-read failure test (NG-557)`.

Co-Authored-By: Claude Haiku 5.5 <noreply@anthropic.com>
