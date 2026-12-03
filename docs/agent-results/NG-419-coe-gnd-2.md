---
hüküm: Kısmen — K1 (blokaj), K2-b, K2-c ve crw-gnd M1–M6 kapandı; K2-a (hiç koşmamış iş alarmı) açık karar, kart sahibinde
tip: bug
platform: Linux/WSL Ubuntu-24.04 (Windows ve mac'te koşulmadı)
---

# NG-419 — crw-gnd CHANGES düzeltmeleri (coe-gnd, tur 2)

**Dal:** `task/ng-419` · **PR:** #503 (taslak, base `dev`) · **Commit:** `819c66fe` (kod) + bu rapor commit'i
**Önceki rapor:** `docs/agent-results/NG-419-coe-gnd.md` (commit `2011bc50`, değiştirilmedi; kanıt dosyası kuralı).
**Aynı rapor kopyası:** `D:\agentdesk\docs\agent-results\NG-419-coe-gnd-2.md`

## Ne yapıldı (crw-gnd bulgularına göre)

| Bulgu | Durum | Ne değişti | Kanıt |
|---|---|---|---|
| K1 — Ş/Ğ/Ç/Ö/Ü COLLATE "C" altında katlanmıyor (blokaj) | **Kapandı** | Tek harita `TOPIC_FOLD_FROM/TO` hem SQL `translate()` (parametre olarak) hem JS `topicMatchKey` tarafından kullanılıyor. Canlı test Ş/Ğ/Ç/Ö/Ü/İ için eklendi. | M6 kırmızı; canlı test geçti (aşağıda) |
| K2-a — hiç heartbeat yazmamış iş alarm üretmez | **Açık karar** | Kodda güvenilir "ilk koşu bekleniyordu" sinyali yok: `ScheduledJob.missedTickAlert` tüm satırlarda `true` ama hiçbir yerde okunmuyor. Alarm eklenmedi; mevcut davranış (`no heartbeat row at all`) testle sabitlendi. DoD maddesi "İş hiç koşmazsa alarm" **işaretsiz** kaldı. | `tests/call-changes-stale.live.test.ts` |
| K2-b — birim testi SQL'i doğrulamıyor | **Kapandı** | Birim testi SQL metnini (`lower(translate("topicId" COLLATE "C", ?, ?))`) ve bağlanan değerleri (`TOPIC_FOLD_FROM/TO`) doğruluyor. M3 artık birim testinde de kırmızı. | M3 satırı aşağıda |
| K2-c — DATA_MODEL 03:00 UTC, cron 02:00 | **Kapandı** | `docs/DATA_MODEL.md` ve `call-changes.ts` yorumu 02:00 UTC (`schedule.ts`: `0 2 * * *`). | diff `819c66fe` |
| Süre ölçümü (vitest.config.mts) | **Ölçüldü** | Aşağıdaki tabloya bak. | — |

## Mutant sonuçları (crw-gnd M1–M5 + M6)

Her mutant tek satırda uygulandı; her birinden sonra dosya yedekten geri yüklendi ve `cmp` ile doğrulandı. Koşu: 5 dosya, 73 test, `vitest run` (tek dosya ya da `tests/call-changes*`).

| Mutant | crw-gnd tanımı | Sonuç (ham vitest özeti) |
|---|---|---|
| M1 | `resolveAlerts` çağrısı kaldırıldı (`call-changes.ts` markFanoutOk) | 2 kırmızı / 71 yeşil |
| M2 | `CALL_CHANGE_STALE_HOURS` 36 → 48 | 6 kırmızı / 67 yeşil |
| M3 | SQL'den `İ` translate kaldırıldı (`propagateInTenant`) | 3 kırmızı / 70 yeşil (crw-gnd'de birim yeşil kalmıştı; K2-b ile artık kırmızı) |
| M4 | `alerts-sweep.ts` içinde `alertIfFanoutStale` kaldırıldı | 1 kırmızı / 72 yeşil |
| M5 | `heartbeatInstant` fallback `return resolvedAt;` → `return null;` | 1 kırmızı / 72 yeşil |
| M6 (ek) | SQL'de yalnız `Ş` eşlemesi kaldırıldı | 2 kırmızı / 71 yeşil; `ŞANLIURFA: expected null to be 'crwp-tr-ŞANLIURFA-…'` |

Ham log dosyaları repo dışında: `~/alan/wt/ng-419-mutants.log`, `~/alan/wt/ng-419-mutK1.log`. Önceki raporun `scratchpad/mutants.sh` referansı geçersizdi; mutant betikleri `~/alan/wt/ng-419-mutants.sh` ve `~/alan/wt/ng-419-mutk1.sh`.

K1 canlı kanıt (mutant yokken, `tests/call-changes-turkish-i.live.test.ts`): Ş/Ğ/Ç/Ö/Ü saklı `topicId`'ler için eşleşme geçti. psql ile doğrulama: `ŞANLIURFA→şanliurfa`, `İSTANBUL→istanbul`, noktasız `ı` değişmedi (eski `insensitive` davranışıyla aynı).

## Süre ölçümü — tam `pnpm test`

Tüm koşular bu makinede, sıralı, izole DB ile. Wall-clock: betik başlangıç/bitiş farkı; `Duration`: vitest'in kendi raporu.

| Koşu | Dal / taban | DB | Çıkış | Wall | Dosya (geçen/atlanan/toplam) | Test (geçen/atlanan/toplam) |
|---|---|---|---|---|---|---|
| A | `task/ng-419` (lint/tc öncesi, 1. koşu) | `fabrika_test_ng419` temiz | 0 | 244 s | 681 / 4 / 685 | 9696 / 76 / 9772 |
| B | `task/ng-419` (2. koşu) | `fabrika_test_ng419` **kirli** | 1 | 231 s | 680 / 4 / 685 (1 dosya kırmızı) | 9690 geçti, 6 kırmızı |
| C | `task/ng-419`, DB sıfırlandı | `fabrika_test_ng419` temiz | 0 | 242 s (Duration 240.76 s) | 681 / 4 / 685 | 9696 / 76 / 9772 |
| D | `origin/dev` (`cd429170`), yalıtılmış node_modules | `fabrika_test_ng419d` temiz | 0 | **67 s** (Duration 66.13 s) | 687 / 4 / 691 | 9768 / 76 / 9844 |

**Yorum:**
- Dal (C, A) ile taban (D) arasındaki fark **~175 s (≈3.6×)**. Dal `vitest.config.mts` içinde canlı dosyaları seri çalıştırıyor (`fileParallelism: false` ayrı projede); taban paralel. Tek fark bu config değişikliği olduğu için nedeni büyük olasılıkla o. **Bunu ablasyonla (yalnız config geri alınıp ölçülerek) kanıtlamadım.**
- Taban dalda olmayan 6 test dosyası (691 − 685) içeriyor; yani taban daha büyük ama daha hızlı. Süre farkı test sayısından gelmiyor.
- Koşu B, **ölçüm hatası**: taban ilk denemesi (dev2, `ng-419-devbase`) dalın DB'si `fabrika_test_ng419` ile aynıydı ve GDPR taramasına eski `deletionRequestedAt` satırları bıraktı; koşu C'de DB sıfırlanınca 6 kırmızı kayboldu. Yani bu kırmızılar koda değil, paylaşılan DB'ye bağlı.
- Koşular D'den önceki taban denemeleri geçersiz: `node_modules` dalın symlink'iydi ve DB paylaşılıyordu (`fabrika_test_ng419`); `jobs-enqueue-force.live` DB adı kuralına takıldı (`fabrika_test_ng419dev`). Bu nedenle yalnız D kullanıldı.

**PR açıklaması / kart için tek cümle:** `pnpm test` (tam, sıralı) dalda ~242 s, origin/dev'de ~67 s; canlı dosyaların seri koşması farkın muhtemel nedeni (ablasyon yapılmadı).

## Kanıt (ham çıktı)

**K1 — Ş/Ğ/Ç/Ö/Ü canlı testi (mutant yok):** `tests/call-changes-turkish-i.live.test.ts` — C koşusunun parçası; dosya geçti.

**M3 — birim + canlı (mutant koşusu):**
```
478:      AND lower("topicId" COLLATE "C") IN (${Prisma.join(foldKeys)})`);
     ✓ both the exact İ spelling and the lowercase spelling are flagged 25ms
     × an opportunity stored with the dotted İ is matched by an ASCII change identifier 11ms
AssertionError: expected 'crwp-i-ng417i-0h6gr4kp' to be 'crwp-i-ascii-ng417i-0h6gr4kp' // Object.is equality
[restored: identical to backup]
```

**Koşu C (temiz DB, dal, son kod):**
```
 Test Files  681 passed | 4 skipped (685)
      Tests  9696 passed | 76 skipped (9772)
   Duration  240.76s
BRANCH3 exit=0 seconds=242
```

**Koşu D (temiz DB, origin/dev, yalıtılmış):**
```
 Test Files  687 passed | 4 skipped (691)
      Tests  9768 passed | 76 skipped (9844)
   Duration  66.13s
DEV4 exit=0 seconds=67
```

**Lint + typecheck (dal, commit öncesi çalışma ağacı):** `LINT_RC=0`, `TC_RC=0`. Commit kancası da (`eslint`, `tsc --noEmit`) temiz geçti.

**DB kirliliği kanıtı (koşu B):** `GDPR purge — live` altında 6 test kırmızı, hata `refund write refused`; koşu C'de DB `DROP`/`CREATE` sonrası aynı dosya geçti.

**Push (pre-push kapısı, `pnpm gate` + e2e), `819c66fe`:**
```
753 passed | 22 skipped (25.4m)
açık SystemAlert 21 · öksüz 0 (yaşayan tenant 0, silinmiş tenant 0)
   2011bc50..819c66fe  task/ng-419 -> task/ng-419
PUSH_EXIT=0 seconds=4660 (kilit sırası dahil; gate ~27 dk)
git ls-remote origin task/ng-419 → 819c66fe2928de20dc89aa61e9b60030de611783 = yerel HEAD
```

## Değişen dosyalar

- `src/lib/calls/call-changes.ts` — tek harita, `topicMatchKey`, translate, yorum (02:00 UTC)
- `tests/call-changes.test.ts` — birim: paylaşılan harita, SQL metni
- `tests/call-changes-turkish-i.live.test.ts` — Ş/Ğ/Ç/Ö/Ü canlı testi, translate
- `tests/call-changes-stale.live.test.ts` — K2-a: "bir kez koşup duran" ve "hiç heartbeat yok" davranışları
- `docs/DATA_MODEL.md` — 02:00 UTC; alerts-sweep iddiası K2-a açık sorusuna göre düzeltildi
- `docs/agent-results/NG-419-coe-gnd-2.md` (bu dosya)

## Riskler

- **Süre:** canlı testler seri olduğu için tam `pnpm test` ~3.6× uzadı (242 s vs 67 s). Canlı dosya sayısı arttıkça büyür.
- **Paylaşılan DB:** dal ve taban aynı DB'yi kullanırsa GDPR taraması kirlenir; bu, yanlış kırmızılar üretir. Koşular ayrı DB ile yapılmalı.
- **Açık kalan Latin-dışı harf:** `topicMatchKey` yalnız Türkçe harfleri ve ASCII'yi küçültür; `É` gibi harfler küçülmez (önceki `toLowerCase` davranışından farklı). Türkçe içerik için sorun değil; başka dil için not.
- **K2-a:** "hiç koşmamış iş" alarmı yok. Kullanıcıya bağlı karar.

## Açık sorular

1. K2-a: hiç koşmamış iş için alarm istenip istenmediği; istenirse graphile-worker `known_crontabs.known_since` sinyali mi kullanılsın?
2. `vitest.config.mts` (seri canlı proje) kart kapsamında değildi: PR'da mı kalsın, ayrı kartta mı ele alınsın? Süre maliyeti (~3.6×) göz önünde.

## Sonraki adım

1. Bu rapor commit + push (ikinci pre-push kapısı; kod push'u `819c66fe` geçti).
2. PR #503 açıklaması güncellenir (`gh pr edit 503 --body-file`); taslak kalır, birleştirme yok.
3. Kart TASK-MX5Q7QWXXHQBY: `review`; K2-a işaretsiz.
4. `docker rm -f ng419-pg ng419dev-pg` (iş bitince).
