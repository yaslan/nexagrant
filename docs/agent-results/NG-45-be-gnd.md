# NG-45 — Çağrı görünümü: süresi geçmiş durum ve bilinmeyen bütçe

**Kart:** TASK-MW2STA9K7N5C2 · **Ajan:** be-gnd · **Tip:** bug · **Platform:** Windows 11 ana makine + WSL2 Ubuntu 24.04 (mac yok)
**Branch:** `task/ng-45-status` · **Head:** `4d3688cd` · **PR:** https://github.com/yaslan/nexagrant/pull/481 (base dev)

## Hüküm

**Kabul kriterleri karşılandı (izole DB ve dev sunucu üzerinde).** Süresi geçmiş topic'ler artık OPEN/FORTHCOMING olarak görünmüyor; bütçesi boş çağrılar "0 EUR" yerine "Bütçe bilinmiyor" / "Bütçe bilinmiyor" (TR/EN) gösteriyor. Canlı DB'ye yazma yapılmadı.

**Kapsam dışı bırakılan risk:** App içi çağrı listesi (`src/app/[locale]/(app)/[workspace]/calls/page.tsx`) canlı SEDIA yanıtından durum okuyor ve geçmiş deadline türetmiyor. Bu PR ona dokunmadı; ayrı iş olarak açılmalı.

## Kart ile lider metni arasındaki fark

Kart açıklamasında DV-06 canlı veri yükleme ve assignee de-gnd yazıyordu. Lider metni ise canlı yüklemenin beklemesini, önce bulguların düzeltilmesini ve assignee'nin be-gnd olmasını söylüyordu. Lider metni uygulandı; canlı yükleme yapılmadı.

## Ne yapıldı

1. **Süresi geçmiş durum.** `src/lib/call-display.ts` içinde `effectiveTopicStatus` UTC `nextDeadlineAt` şimdiye göre geçmişse durumu `CLOSED` yapar. `notPastDeadlineWhere` public `/calls` sorgusunda geçmiş deadline'lı topic'leri dışarıda bırakır.
2. **Bütçe.** `budgetDisplay` `null` ve `<= 0` değerlerini bilinmiyor sayar; tutar `money.ts` `formatMinorWhole` ile biçimlenir. `/calls/turkey` sıfır bütçeyi "kaydedilmemiş" olarak gösterir (önceden "€0" basıyordu).
3. **i18n.** `callsIndex.budgetUnknown`: TR "Bütçe bilinmiyor", EN "Budget unknown".

## Kanıt

**Tip ve lint**
```
pnpm typecheck  → 0 hata
eslint (değişen dosyalar) → RC 0
pnpm i18n:check → passed
```

**Birim testleri**
```
src/lib/call-display.test.ts → 13 test geçti (effectiveTopicStatus 7, notPastDeadlineWhere 1, budgetDisplay 5)
call-display + money testleri → 45/45 geçti
```

**Tam test** (`pnpm test`, log `/home/aslan/ng45-test.log`)
```
Test Files 1 failed | 650 passed | 4 skipped (655)
Tests      9312 passed | 81 skipped (9393)
```
Başarısız dosya: `tests/jobs-enqueue-force.live.test.ts`. Sebep: DB koruması. Test, DB adının `fabrika_test` veya `fabrika_test_ng<no>` olmasını ister; ilk koşuda adım `ng45` idi.
Düzeltme: izole DB `fabrika_test_ng45` olarak yeniden kuruldu (`pnpm db:setup` SETUP_RC=0, log `/home/aslan/ng45-dbsetup2.log`); aynı dosya **5/5 geçti** (`/home/aslan/ng45-enqueue.log`, ENQUEUE_RC=0). Yani bu hata kod regresyonu değil, ortam adlandırması.

**Gerçek istek** (izole DB, dev sunucu :3107)
- `/en/calls` ve `/tr/calls` → 200.
- Geçmiş deadline'lı 13 topic sayfada yok; 7 gelecek deadline'lı kart görünüyor (önce: 20 OPEN, 13'ü geçmiş).
- Bütçesiz kart "Budget unknown" / "Bütçe bilinmiyor" gösteriyor; sayfada `0 EUR` yok.
- `/calls/turkey`: `€0` yok; sıfır bütçe "Not recorded".

## Değişen dosyalar

- `src/lib/call-display.ts` (yeni)
- `src/lib/call-display.test.ts` (yeni)
- `src/app/[locale]/(public)/calls/page.tsx`
- `src/app/[locale]/(public)/calls/turkey/page.tsx`
- `messages/en.json`, `messages/tr.json`

Test verisi değişikliği (yalnız izole DB `fabrika_test_ng45`): 3 çağrıya `budgetCents=NULL`, 2 çağrıya `budgetCents=0`. Canlı DB'ye dokunulmadı.

## Riskler

- **App calls SEDIA statüsü:** geçmiş deadline'lı kayıtlar orada `OPEN` görünebilir. Kapsam dışı; ayrı iş.
- **Test DB adı:** `tests/jobs-enqueue-force.live.test.ts` `ng45` gibi isimleri reddediyor. Worktree kurulumu adını `fabrika_test_ng<no>` seçmeli; bu bir ortam notu.
- **HTML'de DB'de olmayan identifier metinleri** (ör. `HORIZON-CL5-2025-D3-01`) görüldü; statik içerik olabilir. İncelenmedi.

## Açık sorular

- App calls sayfasında da süresi geçmiş durumu türetilsin mi? (Lider kararı.)

## Sonraki adım

1. Lider onayı sonrası PR'ı incele ve birleştir.
2. App calls (`(app)/[workspace]/calls`) için ayrı iş aç.
3. Canlı yükleme (DV-06) patron kararıyla beklemeye devam ediyor.

## Doğrulama ortamı temizliği

Kendi dev sunucum (PID 3580111, :3107) durduruldu; kendi docker konteynerim `ng45-status-pg` kaldırıldı (`docker rm -f`, doğrulandı). Başkalarının konteynerleri (ng45-pg, ng46-pg, ng10-pg) dokunulmadı.
