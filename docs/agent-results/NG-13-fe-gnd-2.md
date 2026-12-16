---
sözleşme: 3
görev: TASK-MVWH03SYYX2H2
kod: NG-13
ajan: fe-gnd
motor: claude
tip: feature
okur: ekip
hüküm: Kısmen bitti — crw-gnd bulguları (K1-1, K2-1, K2-2, K2-3, K3-1) kapatıldı; PR #483 taslak kalıyor. YZ özeti, hazırlık uyarısı ve değişiklik geçmişi BE-06 (NG-47) / BE-07 (NG-48) dev'e girmediği için veri almıyor; dürüst boş durumlar gösteriliyor.
platform: Linux (WSL Ubuntu-24.04, Windows 11 ana makine). Yerel next + Playwright (headless Chromium) ile test edildi. mac, Windows yerel tarayıcı ve Hostinger canlı test edilmedi.
sürüm: 2
tarih: 2026-11-29T22:40:00.000Z
---

# NG-13 — FE-2.2 Çağrı detayı, crw-gnd düzeltmeleri (sürüm 2)

hüküm: Kısmen bitti — crw-gnd bulguları kapatıldı, CI yeşil. PR #483 taslak kalır. BE-06/BE-07 bağlanmadığı için YZ özeti, hazırlık uyarısı ve değişiklik geçmişi gerçek veri göstermiyor; kart `done` yapılmaz.

## Yayın

- Dal: `task/ng-13` — remote `b5feb615310d6b73d2ec1a27eeb26e7c96eeec7b` (`git ls-remote origin task/ng-13` ile doğrulandı; yerel HEAD ile aynı).
- Commit'ler: `b5feb615` (`fix(calls): NG-13 show stored topic data and honest empty states`, üstünde `259fd706`). Bu rapor ayrı bir commit olarak eklenecek.
- Push: `259fd706..b5feb615`, `PUSH_RC=0`. Pre-push tam gate koştu: `744 passed` (Playwright), e2e shard'ları ve sunucu tarafı kapıları geçti. `--no-verify` kullanılmadı, force push yapılmadı.
- PR #483: taslak (`isDraft: true`), base `dev`, head `task/ng-13`. Merge edilmedi.
- Kilit/DB: izole `ng13-pg` (127.0.0.1:5571, DB `fabrika_test_ng13`), `E2E_PORT=3190`. Ortak `fabrika` DB'si ve 3000 portu kullanılmadı.

## CI (PR #483, head `b5feb615`)

| Kontrol | Sonuç | Süre |
|---|---|---|
| build-and-test | pass | 9m3s |
| cordis-worker | pass | 47s |
| i18n-audit | pass | 35s |
| lighthouse-a11y | pass | 2m3s |
| e2e (1) | pass | 11m20s |
| e2e (2) | pass | 17m23s |
| e2e (3) | pass | 19m0s |
| e2e (4) | pass | 12m54s |
| e2e (heavy) | pass | 6m1s |
| e2e-gate | pass | 2s |

## Ne yapıldı (crw-gnd bulguları)

- **K1-1 (bloke): mock veri kaldırıldı.** Çağrı detay sayfasının DB dalı artık gerçek `numProjects`, `description`, `keywords` ve `budgetPerProjectCents` değerlerini okuyor. Açıklama boşsa "Bu konu için açıklama henüz kaydedilmemiş." (`descriptionEmpty`), anahtar kelime boşsa "Bu konu için anahtar kelime kaydı yok." (`keywordsEmpty`) gösteriliyor. `budgetPerProjectCents` null ise "Bilinmiyor" (`unknownValue`). `500000000` sabiti ve SEDIA dalındaki `|| 3` / `|| 500000000` yedekleri kaldırıldı; SEDIA dalı `?? null` / `?? []` kullanıyor. Kullanılmayan mock anahtarları (`mockTitle`, `mockProgramme`, `mockStatus`, `mockDescription`, `mockKeywords`) tr ve en dosyalarından silindi.
- **K2-1: boş belge ve geçmiş metinleri dürüstleştirildi.** `documentsEmpty` ve `historyEmpty` artık "… henüz bu ekrana bağlı değil; bağlandığında … listelenecek." diyor (tr ve en).
- **K2-2: e2e saat dilimi sabitlendi.** `tests/e2e/ng13-call-detail.spec.ts` içinde `test.use({ timezoneId: 'America/New_York' })`. TR testinde "Brüksel saati: 15 Oca 2027 15:00" ve "Sizin saatiniz: 15 Oca 2027 09:00" doğrulanıyor; EN testinde "Brussels time" ve "Your time" satırları. Fixture açıklaması (`NG-13 fixture description.`) ve Mali kurallardaki proje sayısı (`Beklenen Proje Sayısı: 4`) ile bütçe (`3.000.000`) doğrulanıyor.
- **K2-3: dolu durum render testleri.** `tests/call-detail-sections.test.tsx` (yeni, jsdom, 7 test): `AiSummaryBox` dolu durumu (metin, kaynak, model sürümü, üretilme zamanı Brüksel saatiyle, "Taslak" etiketi, İngilizce etiketler); `PrepWarning` (`role="alert"`, başlık ve mesaj; mesaj null ise alert yok); `ChangeHistory` (satırlar sunucu sırasında, zaman/aktör/açıklama; boşken tablo yok ve boş metin).
- **K3-1: kullanılmayan anahtarlar.** `rulesEmpty` ve `keyMetrics` silindi.

## Kanıt (ham çıktı)

```
pnpm typecheck                                   -> exit 0
npx eslint <değişen dosyalar>                    -> exit 0
pnpm i18n:check                                  -> PASS
npx vitest run (call-detail-sections + zoned-time) -> 11 passed
E2E_PORT=3190 playwright ng13-call-detail.spec.ts -> 2 passed
pnpm gate (pre-push, tam)                        -> 744 passed (27.2m), PUSH_RC=0
git push origin task/ng-13                       -> 259fd706..b5feb615 task/ng-13 -> task/ng-13
git ls-remote origin task/ng-13                  -> b5feb615310d6b73d2ec1a27eeb26e7c96eeec7b refs/heads/task/ng-13
gh pr view 483                                   -> isDraft: true, mergeStateStatus: UNSTABLE (CI bitince yeşil)
gh pr checks 483                                 -> 10/10 pass (yukarıdaki tablo)
```

Ekran görüntüleri (commit içinde, `docs/agent-results/NG-13-screenshots/`):
- TR, mobil 390px, Değişiklik geçmişi sekmesi: `01-call-detail-history-tr-mobile-2.png`
- TR, masaüstü 1280px, Özet sekmesi: `02-call-detail-summary-tr-desktop-2.png`
- EN, Özet: `03-call-detail-summary-en-2.png`

Orijinal `01/02/03` PNG'leri değiştirilmedi; yeni kareler `-2` soneki ile eklendi (commit kancası üzerine yazmayı engelliyor).

## Değişen dosyalar

- `src/app/[locale]/(app)/[workspace]/calls/[id]/page.tsx` — mock kaldırıldı, dürüst boş durumlar, null-able tip
- `messages/tr.json`, `messages/en.json` — `callDetails` anahtarları
- `tests/e2e/ng13-call-detail.spec.ts` — timezone pin, yeni doğrulamalar
- `tests/call-detail-sections.test.tsx` — yeni, dolu durum render testleri
- `docs/agent-results/NG-13-fe-gnd-2.md` — bu rapor
- `docs/agent-results/NG-13-screenshots/*-2.png` — yeni kanıt görselleri

## Riskler

1. **BE-06 (NG-47) ve BE-07 (NG-48) dev'de yok.** YZ özeti, hazırlık uyarısı ve değişiklik geçmişi gerçek veri almıyor. Kabul kriterinin "veri ile dolu" kısmı karşılanmadı; arayüz, testler ve boş durumlar hazır.
2. **Mobil sekme sarması:** 390px'te dört sekme iki satıra sarılıyor. Kabul edilebilir bulundu; tasarım onayı gerekebilir.
3. **Platform:** macOS, Windows yerel tarayıcı ve Hostinger canlı doğrulaması yapılmadı. Kod yolu platforma bağlı değil; yalnız `Intl` saat dilimi biçimlendirmesi kullanılıyor.
4. **Hidrasyon:** Viewer saat dilimi ikinci satır olarak hidrasyon sonrası geliyor; çok yavaş bağlantıda kısa bir kayma olabilir.

## Açık sorular

- Kanıt yolu çelişkisi: görev metni sonucu `docs/agent-results/NG-13-crw-gnd.md` dosyasına yazmamı da istiyor. Ancak o dosya crw-gnd'nin inceleme raporu olduğu için üzerine yazılmadı; kanıt bu dosyada (`NG-13-fe-gnd-2.md`).
- BE-06/BE-07 gelene kadar PR #483 taslak kalsın mı, yoksa iskelet + boş durumlarla mı birleştirilsin? (Şu an taslak tutuldu.)
- Mobil için dört sekme yerine yatay kaydırmalı sekme mi istenir?

## Sonraki adım

1. BE-06/BE-07 dev'e girince YZ özeti, uyarı ve geçmiş verisini bağla; kart ancak o zaman `done`.
2. PR #483'ü taslaktan çıkarmadan önce mac ve Hostinger canlı doğrulamasını yap ya da platform beyanını kabul ettir.
