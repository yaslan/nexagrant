---
görev: NG-538 (TASK-MXJ76VZ5IPHNY)
kod: NG-538
ajan: fe-gnd
motor: claude-haiku-5-5
tip: fix
okur: lider
hüküm: BİTTİ — yerelde doğrulandı; push ve PR yapılmadı (lider #592 birleşince dalı taşıyacak)
platform: Linux (WSL2 Ubuntu-24.04); iş platformdan bağımsız web kodu, mac/Windows koşulmadı
sürüm: task/ng-538 @ 860189d8 (base task/ng-19 @ c7faa23f)
tarih: 2026-12-11
---

# NG-538 — Kapanmış outreach serisinde "Gönderdim" engellendi

## Ne yapıldı

- Bir serinin kapanmış sayılma kuralı tek yerde tanımlandı: `closedSeriesIds` (`src/modules/m8/server/outreach-drafts.ts`). Seri, koltuk tarafından yanıtlandığında (`ACCEPTED`, `DECLINED`, `SUPERSEDED` iptali) veya kapanış adımı bittiğinde (`DONE`, `NO_RESPONSE`) kapanmış sayılır. `MISSED` iptali seriyi kapatmaz (en son vadesi gelen hatırlatma hâlâ taslaktır; `planOutreachSeries` bunu böyle üretir).
- `visibleDraftedSteps` üçüncü parametre olarak kapanmış seri kümesini alır ve kapanmış serinin adımını gizler. Bu kural üç yerde kullanılır: `markOutreachStepSent` (yazım), `buildOutreachCalendars` (takvim `markable`), `page.tsx` (taslak listesi). UI kendi kopyasını taşımaz; düğme yalnız sunucudaki `markable` bayrağına bakar.
- Yeniden davet yakalaması: koltuk aynı kuruma yeniden `INVITED` yapılınca eski seri aktif görünüyordu; koltuk kontrolü tek başına bunu yakalayamaz. Seri kontrolü bu durumu kapatır.
- `markOutreachStepSent`: seri satırları okunur (`findMany`, aynı `tenantId` + `seriesId`); kapanmış seride sonuç `not_markable`, `updateMany` çağrılmaz, satır değişmez.
- Mevcut `updateMany` koşulu (`status: 'DRAFTED'`) aynen kalır. Seri kontrolü yazmadan önce bir okumadır; bu, koltuk kontrolüyle aynı desendir. Okuma ile yazma arasında eşzamanlı bir iptal teorik olarak kaçabilir (bkz. Riskler).
- `seat-drafts.test.ts` içindeki yardımcı nesne `seriesId` alanıyla güncellendi (tip hatası düzeltmesi).

## Commit

- `860189d8` fix(m8): closed outreach series is not markable (NG-538) — 10 dosya (8 değişen, 1 yeni e2e spec, 1 ekran görüntüsü).
- Pre-commit kancası (eslint + tsc, staged kapsam) temiz geçti.

## Değişen dosyalar

- `src/modules/m8/server/outreach-drafts.ts`
- `src/modules/m8/server/outreach-drafts.test.ts`
- `src/modules/m8/server/outreach-sent.ts`
- `src/modules/m8/server/outreach-sent.test.ts`
- `src/modules/m8/server/outreach-calendar.ts`
- `src/modules/m8/server/outreach-calendar.test.ts`
- `src/app/[locale]/(app)/[workspace]/pipeline/[id]/consortium/page.tsx`
- `src/app/[locale]/(app)/[workspace]/pipeline/[id]/consortium/seat-drafts.test.ts`
- `tests/e2e/ng538-closed-series.spec.ts` (yeni)
- `docs/agent-results/NG-538-screenshots/NG-538-kapanmis-seri-tr.png` (yeni)

## Kanıt (ham çıktı)

### Statik kontrol

```
pnpm typecheck  → tsc --noEmit        (TC_RC=0, hata yok)
pnpm lint       → eslint              (LINT_RC=0)
pnpm i18n:check → i18n check passed: both catalogs agree, every key used in src/ resolves,
                  and no file gained hard-coded text.   (I18N_RC=0)
```

Typecheck ilk koşuda `seat-drafts.test.ts` içinde `seriesId` eksikliği yüzünden kırmızıydı; düzeltildi, yeniden koşuldu.

### Birim testleri

```
pnpm exec vitest run src/modules/m8 consortium
 ✓ src/modules/m8/server/outreach-sent.test.ts (13 tests)
 ✓ src/modules/m8/server/outreach-drafts.test.ts (21 tests)
 ✓ src/modules/m8/server/outreach-calendar.test.ts (9 tests)
 ✓ src/app/.../consortium/seat-drafts.test.ts (9 tests)
 ... (26 dosya)
 Test Files  26 passed (26)
      Tests  366 passed (366)
```

Canlı tenant izolasyonu (NG-19 spec'i, izole DB):

```
pnpm exec vitest run tests/m8-outreach-sent-tenant.live.test.ts
 ✓ tests/m8-outreach-sent-tenant.live.test.ts (2 tests)
 Tests  2 passed (2)
```

### E2E

```
E2E_PORT=3581 pnpm test:e2e tests/e2e/ng19-outreach-calendar.spec.ts tests/e2e/ng538-closed-series.spec.ts
 ✓ 1 ng19 › the calendar shows day 1 ready; "Gönderdim" marks it SENT and the line changes
 ✓ 2 ng19 › (EN) the same calendar in English
 ✓ 3 ng19 › (mobile 390px) the calendar stays readable and the mark is reachable
 ✓ 4 ng19 › B-1: a PIPELINE_MANAGER sees the calendar but no "Gönderdim" button
 ✓ 5 ng538 › the closed series shows no "Gönderdim"; the open series of another seat keeps it
 5 passed (18.2s)
 E2E_RC=0
```

Kapanmış seri e2e'si: koltuk `INVITED`, kurum aynı, gün 1 `DRAFTED` ama hiç işaretlenmemiş, seri `NO_RESPONSE` ile kapanmış. Takvimde gün 1 `DRAFT_READY` görünür (okunabilir kalır), düğme yoktur; taslak listesi bu koltuk için yoktur; satır `DRAFTED` kalır. Açık serisi olan ikinci koltukta düğme görünür.

### Mutasyon (seri koşulu kaldırıldı)

Geçici değişiklik: `outreach-drafts.ts` içinden `if (closedSeries.has(step.seriesId)) return false;` satırı silindi; birim testler koşuldu; dosya yedekten geri yüklenip `cmp` ile birebir doğrulandı (`RESTORED_IDENTICAL`).

```
 × NG-538: drops the draft of a closed series even when the seat is INVITED to the same organisation (re-invitation)
 × a series that was ACCEPTED (the reminders cancelled as ACCEPTED) → not_markable, the row is not written
 × a series that was DECLINED (the reminders cancelled as DECLINED) → not_markable, the row is not written
 × a series that was SUPERSEDED (another series took the seat) → not_markable, the row is not written
 × a series that ended with NO_RESPONSE (the close step is DONE) → not_markable, the row is not written
 × a declined series whose seat was invited again to the same organisation → not_markable (the old draft)
 × NG-538: a draft of a closed series (its reminder cancelled as DECLINED) is not markable on an INVITED seat
 × NG-538: a series closed by its close step (DONE, NO_RESPONSE) is not markable
 Test Files  3 failed (3)
      Tests  8 failed | 35 passed (43)
```

Mutasyon sonrası dosya: `grep -c` ile `closedSeries.has(step.seriesId)` satırının varlığı yeniden kontrol edildi (`1`).

### Ekran görüntüsü

`docs/agent-results/NG-538-screenshots/NG-538-kapanmis-seri-tr.png` — kapanmış seri (`research`) ve açık seri (`dissemination`) aynı sayfada. **Sonra** kanıtıdır. "Önce" ekran görüntüsü alınmadı: düzeltmeden önceki davranış (kapanmış seride düğmenin görünmesi) yalnızca kod okumasıyla çıkarıldı, ölçülmedi.

### Sayfa / tarayıcı

Tarayıcı açılmadı; sonuç bir web sayfası olduğu için `sohbete_yaz tarayici` yerine e2e ekran görüntüsü ve test çıktısı kanıt olarak kullanıldı.

## Ortam

- Worktree: `~/alan/FONBRIDGE-ng538` (dal `task/ng-538`, `task/ng-19` head `c7faa23f`'ten açıldı). `~/alan/FONBRIDGE-ng19-b1`'e dokunulmadı.
- İzole DB: `ng538-pg` konteyneri, `127.0.0.1:5581`, DB `fabrika_ng538`, `max_connections=300`. `db:setup` tamam. İş bitince konteyner kaldırılacak (`docker rm -f ng538-pg`).
- `.env` (git'e girmez) `.env.example`'dan kopyalandı; DB URL'si izole DB'ye yönlendirildi.
- `pnpm gate` **koşulmadı** (talimat gereği). Tam gate'in yeşil olduğu iddia edilmiyor; kapsanan koşular yukarıda.

## Riskler

- **Okuma-yazma yarışı:** Seri kontrolü `updateMany`'nin içinde değil, öncesinde okunuyor. Okuma ile yazma arasında bir iptal (koltuk yanıtı) olursa işaret yazılabilir. Mevcut koltuk kontrolü de aynı desendedir; kökten çözüm (satır kilidi veya seri kontrolünü yazma `where`'ine taşıma) ayrı bir iş olarak önerilir.
- **Bu kart NG-19 dosyalarına dokunuyor:** `#592` dev'e birleşmeden push edilmemeli; lider dalı birleştirirken `task/ng-538`, `task/ng-19`'un üstüne oturur.
- **Gate kanıtı yok:** Tam gate (`pnpm gate`) koşulmadı. PR açılmadan önce lider ya da CI tarafından koşulmalı.

## Açık sorular

- Yok. Kural seçimi (MISSED kapatmaz; yalnız yanıt iptali ve DONE kapatır) `planOutreachSeries` davranışından türetildi; farklı bir ürün kararı istenirse tek yerden değiştirilebilir.

## Sonraki adım

1. Lider `#592` birleşince `task/ng-538`'i dev'e taşıtıp push eder ve PR'ı açar.
2. Tam `pnpm gate` (push kancası) bu aşamada koşulur.
3. Konteyner temizliği: `docker rm -f ng538-pg`.
