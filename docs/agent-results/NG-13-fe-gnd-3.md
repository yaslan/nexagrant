---
sözleşme: 3
görev: TASK-MVWH03SYYX2H2
kod: NG-13
ajan: fe-gnd
motor: claude
tip: feature
okur: ekip
hüküm: Kısmen bitti — crw-gnd 3. tur bulguları K1-2 (uydurma program/eylem türü yedekleri), K3-3 (saat dilimi etiketi) ve desgn-gnd kontrast bulgusu kapatıldı; CI yeşil. PR #483 taslak kalır. BE-06/BE-07 hâlâ dev'de olmadığı için YZ özeti, hazırlık uyarısı ve değişiklik geçmişi gerçek veri göstermiyor; kart `done` yapılmaz.
platform: Linux (WSL Ubuntu-24.04, Windows 11 ana makine). Yerel next + Playwright (headless Chromium) ile test edildi. mac, Windows yerel tarayıcı ve Hostinger canlı test edilmedi (kod yolu platforma bağlı değil; yalnız `Intl` saat dilimi biçimlendirmesi kullanılıyor).
sürüm: 3
tarih: 2026-11-30T03:40:00.000Z
---

# NG-13 — FE-2.2 Çağrı detayı, crw-gnd 3. tur düzeltmeleri (sürüm 3)

hüküm: Kısmen bitti — üç bulgu kapatıldı, CI yeşil. PR #483 taslak kalır. Kart `done` yapılmaz (BE-06/BE-07 bağlı değil).

## Yayın

- Dal: `task/ng-13`. Commit: `527b1f34` (`fix(calls): NG-13 drop invented programme/type defaults, name the deadline zone`), üstünde `164a4dd6`.
- Push: `164a4dd6..527b1f34`, `PUSH_RC=0`, pre-push tam gate (`E2E_PORT=3190`, `--no-verify` yok, force yok).
- Uzak doğrulama: `git ls-remote origin task/ng-13` → `527b1f3458c048f8612f31dd4f87f367b88acc4c refs/heads/task/ng-13`; yerel `HEAD` ile aynı.
- PR #483: `isDraft: true`, base `dev`, head `527b1f34`, `mergeStateStatus: CLEAN`. Merge edilmedi.
- Kilit/DB: izole `ng13-pg` (127.0.0.1:5571, DB `fabrika_test_ng13`). Ortak `fabrika` DB'si ve 3000 portu kullanılmadı.

## CI (PR #483, head `527b1f34`, koşu 46348135244/46348135276/46348135421)

| Kontrol | Sonuç | Süre |
|---|---|---|
| build-and-test | pass | 6m58s |
| cordis-worker | pass | 41s |
| i18n-audit | pass | 34s |
| lighthouse-a11y | pass | 2m29s |
| e2e (1) | pass | 15m45s |
| e2e (2) | pass | 17m33s |
| e2e (3) | pass | 19m7s |
| e2e (4) | pass | 15m43s |
| e2e (heavy) | pass | 7m5s |
| e2e-gate | pass | 2s |

## Ne yapıldı (crw-gnd 3. tur)

- **K1-2 (bloke): uydurma yedekler kalktı.** Sayfanın DB ve SEDIA dallarında `programme` için `'Horizon Europe'`, `typeOfAction` için `'RIA (Research & Innovation Action)'` yedekleri kaldırıldı. Kaynak değer yoksa `null` ve ekranda `t('unknownValue')` ("Bilinmiyor") gösteriliyor. Çağrı tipi `string | null` oldu; önerilen `?.trim() || null` biçimi uygulandı. SEDIA adapter yedekleri (`src/lib/adapters/sedia.ts:179,181`) kapsam dışı olduğu için dokunulmadı.
- **K3-3: saat dilimi etiketi kaydın gerçek zone'una göre.** `deadlines` artık `{stage, at, tz}` taşıyor (DB dalında kaydın `tz`'i, SEDIA dalında `d.tz`). `ZonedDateTime` `zone` prop'u alıyor. Etiket:
  - `Europe/Brussels` → "Brüksel saati" / "Brussels time" (mevcut anahtar)
  - `Europe/Istanbul` → "İstanbul saati" / "Istanbul time" (yeni anahtar `timeIstanbulLabel`)
  - diğer zone → "{zone} saati" / "{zone} time" (yeni anahtar `timeZoneLabel`)
  - `tz` yoksa `UTC` gösterilir ve etiket "UTC saati" olur. Brüksel'e varsayılan olarak düşmedik (bkz. Açık sorular).
  - `formatCallTime` artık zone parametresi alıyor; geçersiz zone `resolveZone` ile `UTC`'ye düşüyor.
  - `CallDetailSections` (YZ özeti, değişiklik geçmişi) Brüksel'i açıkça geçiyor; davranış değişmedi.
- **desgn-gnd kontrast: durum çipi.** `bg-ok/15 text-ok` → `bg-ok/15 text-ok-ink`. `text-ok` bu zeminde 3,14:1 idi; `--ok-ink` açık ve koyu temada `bg-ok/15` karışımı üzerinde ≥ 4,5:1 (test ile doğrulandı).
- **e2e:** fixture'da `typeOfAction` yok; "Bilinmiyor" görünür, "RIA (Research & Innovation Action)" ve "Horizon Europe" metinleri sayfada yok (`toHaveCount(0)`). Brüksel ve viewer satırı assert'leri korundu.

## Kanıt (ham çıktı)

```
npx vitest run tests/call-zoned-time.test.ts tests/call-detail-sections.test.tsx tests/theme-token-contrast.test.ts
  Test Files 3 passed (3) · Tests 107 passed (107)

pnpm typecheck                                   -> tsc --noEmit, exit 0
npx eslint <değişen dosyalar>                    -> exit 0
pnpm i18n:check                                  -> ✅ i18n check passed (both catalogs agree)
E2E_PORT=3190 playwright ng13-call-detail.spec.ts -> 2 passed (9.7s)
pnpm gate (pre-push, tam)                        -> 744 passed (25.7m); öksüz alarm yok; PUSH_RC=0
git push origin task/ng-13                       -> 164a4dd6..527b1f34 task/ng-13 -> task/ng-13
git ls-remote origin task/ng-13                  -> 527b1f3458c048f8612f31dd4f87f367b88acc4c refs/heads/task/ng-13
gh pr view 483                                   -> draft=true head=527b1f34 merge=CLEAN base=dev
gh pr checks 483                                 -> 10/10 pass (yukarıdaki tablo)
```

Not: gate kuyruğu makine genelinde bekledi (~90 dk, "Gate sırası" satırları). Kilit dizinine dokunulmadı.

Ekran görüntüleri (commit içinde, `docs/agent-results/NG-13-screenshots/`):
- TR, mobil 390px, Değişiklik geçmişi: `01-call-detail-history-tr-mobile-3.png`
- TR, masaüstü 1280px, Özet: `02-call-detail-summary-tr-desktop-3.png` — rozette "BİLİNMİYOR", "Brüksel saati: 15 Oca 2027 15:00", "Sizin saatiniz: 15 Oca 2027 09:00" görünüyor.
- EN, Özet: `03-call-detail-summary-en-3.png`

`-2` ve orijinal karelere dokunulmadı. Önceki ile yeni kare arasındaki fark: rozet ve saat satırları. Masaüstü karedeki sekme göstergesi (alt çizgi) "Değişiklik geçmişi"nde görünüyor; `aria-selected` assert'leri (Özet=true) geçti, bu yüzden gösterge çizgisinin geçiş animasyonu sırasında alındığını düşünüyorum. Doğrulanmadı.

## Değişen dosyalar

- `src/app/[locale]/(app)/[workspace]/calls/[id]/page.tsx` — yedekler kalktı, `tz` taşındı, çip `text-ok-ink`, `unknownValue`
- `src/components/calls/ZonedDateTime.tsx` — `zone` prop, zone'a göre etiket
- `src/components/calls/zoned-time.ts` — `resolveZone`, `formatCallTime(iso, locale, zone, viewerTz)`
- `src/components/calls/CallDetailSections.tsx` — Brüksel'i açıkça geçiyor
- `messages/tr.json`, `messages/en.json` — `timeIstanbulLabel`, `timeZoneLabel`
- `tests/call-zoned-time.test.ts` — yeni imza, İstanbul, UTC fallback, `resolveZone`
- `tests/call-detail-sections.test.tsx` — "deadline zone label" (Brüksel / İstanbul / diğer / UTC)
- `tests/theme-token-contrast.test.ts` — çip `text-ok-ink` ve `bg-ok/15` karışım kontrastı
- `tests/e2e/ng13-call-detail.spec.ts` — "Bilinmiyor" ve uydurma metin yokluğu
- `docs/agent-results/NG-13-screenshots/*-3.png` (3 dosya)

## Riskler

1. **BE-06 (NG-47) ve BE-07 (NG-48) dev'de yok.** YZ özeti, hazırlık uyarısı ve değişiklik geçmişi gerçek veri almıyor; kart `done` değil.
2. **Saat dilimi bilinmediğinde UTC.** Kaydın `tz`'i yoksa Brüksel'e varsayılan olarak düşmedim; "UTC saati" gösteriliyor. Yanlış zone'u göstermemek için seçildi, ama CLAUDE.md kural 10 Brüksel saatini de yazmayı istiyor. Bu bir karar noktası.
3. **Mobil sekme sarması** (390px'te dört sekme iki satıra) — kapsam dışı, değişmedi.
4. **Platform:** mac, Windows yerel tarayıcı ve Hostinger canlı doğrulaması yapılmadı.
5. **Hidrasyon:** viewer saat dilimi ikinci satır olarak hidrasyon sonrası geliyor; yavaş bağlantıda kısa kayma olabilir.

## Açık sorular

- Saat dilimi eksik kayıt: UTC mı (mevcut uygulama), yoksa Brüksel varsayımı mı (CLAUDE.md kural 10 yorumu)?
- Kanıt yolu çelişkisi: görev metni sonucu `/alan/FONBRIDGE-dev/docs/agent-results/NG-13-crw-gnd-2.md` dosyasına da yazmamı istiyor. Bu dosya crw-gnd'nin inceleme raporu olduğu için üzerine **yazılmadı**; kanıt bu dosyada (`NG-13-fe-gnd-3.md`).
- BE-06/BE-07 gelene kadar PR #483 taslak kalsın mı?
- Mobil için dört sekme yerine yatay kaydırmalı sekme mi istenir?

## Sonraki adım

1. BE-06/BE-07 dev'e girince YZ özeti, uyarı ve geçmiş verisini bağla; kart ancak o zaman `done`.
2. Saat dilimi eksik kayıt kararını (UTC / Brüksel) netleştir.
3. PR #483'ü taslaktan çıkarmadan önce mac ve Hostinger canlı doğrulamasını yap ya da platform beyanını kabul ettir.
