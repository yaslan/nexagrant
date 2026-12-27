# NG-641 — N2/B1/B2/I1–I4/N3 bulgularının kapatılması (be-gnd, 2. tur)

**Platform:** WSL Ubuntu-24.04 (worktree `/home/aslan/alan/FONBRIDGE-worktrees/ng-641`, dal `task/ng-641`, önceki commit `7e09ad8d`)
**Hüküm:** Kod bulguları kapatıldı ve yerelde doğrulandı. Canlı kanıt bu turda **çalıştırılmadı**; NG-641 review'a hazır DEĞİL.

## Bulgu durumu

| Bulgu | Durum | Kanıt |
|---|---|---|
| B1 — tam liste 20 sn bütçesine sığsın | kapandı (birim testi); canlı ölçüm YOK | `tests/sedia-walk-parallel.test.ts`: 11 sayfa × 2,5 sn, 1065 satır, sıralı, bütçe içinde; `maxInFlight 4`. K1 yolu (`concurrency` ≤ 1) sıralı kaldı. |
| B2 — kısmi liste için ayrı tr+en mesajı | kapandı | `calls/page.tsx`: `data.partial` → `listPartial`; `calls-partial-note` + `resultsCountPartial`; `listPartialNote` tr+en eklendi. CLOSED yolu `resultsCountUpTo` aynen. `pnpm i18n:check` geçti. |
| I1 — zarf bozuk / schemaDrift ⇒ partial | kapandı | `tests/api/cagrilar-walk.test.ts` (envelope drift partial, cache'lenmez). |
| I2 — tek karar: partial + cache | kapandı | `sediaReadIsWhole` (`src/lib/calls-full-list.ts`); `searchSediaAndRemember` yalnız tam okumayı cache'ler. `tests/calls-whole-read.test.ts` 8/8. |
| I3 — süreç geneli eşzamanlı SEDIA sınırı | kapandı | `src/lib/sedia-walk-gate.ts` (limit 2); bekleme bütçeden sayılır. `tests/sedia-walk-gate.test.ts` 5/5. |
| I4 — normalize tam walk bellek ölçümü | **YAPILMADI** | Canlı 1065 satır ölçümü yok; önbellek boyutu kararı verilmedi. |
| N2 — kısmi walk cache'lenmez | kapandı | `tests/api/cagrilar-walk.test.ts` short walk not remembered. |
| N3 — kısmi K1 koşusu uyarıyı açık tutar, tam koşu kapatır | kapandı | `tests/k1-sedia-partial-alert.test.ts` 2/2 (gerçek `SediaAdapter` + `syncK1Topics`, `recordAlert`/`resolveAlerts` kayıt altında). |

## Canlı kanıt (kabul kriteri) — ÇALIŞTIRILMADI

Yapılmadı: yerel sunucu başlatma, oturum ve plan uygun kiracı kurulumu, `/api/cagrilar` tüm sayfa yürüyüşü (status, boş sayfa, duplicate, satır = totalResults, soğuk ilk istek süresi), Playwright headless ekran görüntüleri (tam liste ve kısmi not).
Hazır olan: `ng641-pg` container'ı `127.0.0.1:5641`'de ayakta, `.env` bu veritabanını gösteriyor.
Eksik olan: sunucu + oturum/kiracı kurulumu ve SEDIA'ya dış ağ erişiminin bu ortamda doğrulanması.

## Doğrulama çıktısı

```
pnpm typecheck  → exit 0 (tsc temiz)
pnpm lint       → exit 0 (0 error, 9 warning; hepsi önceden var olan dosyalarda)
pnpm i18n:check → ✅ i18n check passed: both catalogs agree ...
npx vitest run (11 dosya) →
  Test Files  11 passed (11)
  Tests  109 passed (109)
```

Önceki tur hatası: `tests/k1-sedia-partial-alert.test.ts` tip hatası verdi (`typeOfAction` null/undefined); test tipi `syncK1Topics` parametresinden alınarak düzeltildi, testin mantığı değişmedi.

## Değişen dosyalar (bu tur)

- `src/app/[locale]/(app)/[workspace]/calls/page.tsx` (B2)
- `messages/tr.json`, `messages/en.json` (`resultsCountPartial`, `listPartialNote`)
- `tests/k1-sedia-partial-alert.test.ts` (N3, yeni)
- `docs/agent-results/NG-641-be-gnd-2.md` (bu rapor)

Önceki turda değişenler (`sedia.ts`, `route.ts`, `calls-full-list.ts`, `sedia-walk-gate.ts`, testler) aynı commit'e dahildir.

## Riskler

- CLOSED yolunda kısmi anlamı `errors > 0`'dan `sediaReadIsWhole`'a değişti; CLOSED'da da kısmi bayrağı artık schemaDrift'e de bakar.
- Gerçek SEDIA satırlarında kalıcı schemaDrift varsa tam liste sürekli kısmi görünür. Canlı koşu bunu doğrulamadan kesin bir şey söylenemez.
- B1 süresi yalnız sahte SEDIA ile ölçüldü (2,5 sn/sayfa varsayımı).
- Önbellek boyutu (20 giriş) bellek ölçümü olmadan doğrulanmadı (I4).

## Açık sorular

- Canlı koşu için sunucu/oturum/plan kiracısı kurulumu bu ortamda yapılsın mı, yoksa ayrı bir turda mı?

## Sonraki adım

1. I4 bellek ölçümü (1065 satırlık normalize walk, `process.memoryUsage`).
2. Canlı kanıt: sunucu + oturum + sayfa yürüyüşü + Playwright ekran görüntüleri.
3. Sonra push/PR (bu turda yok).

Sonuç: **FAIL** — kod bulguları kapalı, ama canlı kanıt ve I4 ölçümü eksik.
