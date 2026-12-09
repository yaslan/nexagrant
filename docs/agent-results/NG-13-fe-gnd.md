# NG-13 — FE-2.2 Çağrı detayı (kurallar, belgeler, değişiklik geçmişi, YZ özeti taslağı)

hüküm: Kısmen bitti — arayüz ve testler tamam; YZ özeti, hazırlık uyarısı ve değişiklik geçmişi BE-06 (NG-47) / BE-07 (NG-48) bağımlılıkları origin/dev'de olmadığı için şimdilik veri almıyor (dürüst boş durumlar gösteriliyor). Hostinger canlı ve Windows/mac doğrulaması yapılmadı.

tip: feature (frontend)

platform: Windows 11 ana makine + WSL Ubuntu-24.04 (worktree `/home/aslan/alan/wt/ng-13`). Test edildi: Linux (WSL) üzerinde yerel `next` + Playwright (headless Chromium). Test EDİLMEDİ: macOS, Windows yerel tarayıcı, Hostinger canlı (Hostinger entegrasyonu bu ortamda bağlı değil).

## Ne yapıldı

- Çağrı detay sayfası dört sekmeye bölündü: Özet, Mali kurallar, Belgeler, Değişiklik geçmişi. Paylaşılan WAI-ARIA `Tabs` bileşeni kullanıldı (tıklama + ok tuşları + Home/End).
- YZ özeti kutusu her zaman "Taslak" rozetiyle ve "Karar metni değildir" notuyla gösteriliyor (ADR-005). Kaynak, model sürümü ve üretim zamanı alanları veri gelince dolacak; veri yoksa "Bu çağrı için henüz YZ özeti üretilmedi." gösteriliyor. Sayfa şu an `null` geçiyor — uydurma veri yok.
- Hazırlık zamanı uyarısı (`role="alert"`) ve değişiklik geçmişi tablosu, BE-06/BE-07 veri sağlayınca doldurulacak şekilde yazıldı; şu an boş durumlar gösteriliyor.
- Son tarihler iki dilimde gösteriliyor: "Brüksel saati: …" ve kullanıcının kendi saat dilimi farklıysa "Sizin saatiniz: …". Sunucu ilk işaretlemesi viewer zone'u bilmediği için hidrasyon sonrası ikinci satır görünüyor (`ZonedDateTime`, `useSyncExternalStore`).
- TR ve EN metinleri `messages/tr.json` ve `messages/en.json` içinde `callDetails` anahtarlarında; `pnpm i18n:check` geçti.
- Kod, `src/components/calls/` altında; saat biçimlendirme saf fonksiyon (`zoned-time.ts`) olarak birim testli.

## Kanıt (ham çıktı)

```
pnpm typecheck                                  -> exit 0
npx eslint <değişen dosyalar>                   -> exit 0
pnpm i18n:check                                 -> PASS
npx vitest run tests/call-zoned-time.test.ts    -> 4 passed
E2E_PORT=3190 npx playwright test tests/e2e/ng13-call-detail.spec.ts -> 2 passed (iki koşu)
Regresyon: m1-partner-signal, guest-partner-direct-url, render-purity-refactor -> 12 passed
```

E2E mutlu yol (TR): sekme tıklama, ArrowRight → Belgeler, End → Değişiklik geçmişi, `aria-selected` doğrulaması, "Brüksel saati" + "15 Oca 2027" metni, YZ özeti "Taslak" etiketi. EN: aynı ekranın İngilizcesi, "Draft" ve "Brussels time".

Ekran görüntüleri (commit içinde):
- `docs/agent-results/NG-13-screenshots/01-call-detail-history-tr-mobile.png` — 390px, Değişiklik geçmişi sekmesi, TR
- `docs/agent-results/NG-13-screenshots/02-call-detail-summary-tr-desktop.png` — 1280px, Özet sekmesi, TR
- `docs/agent-results/NG-13-screenshots/03-call-detail-summary-en.png` — EN özet

Pre-push: `git push` gerçek RC ile (`--no-verify` YOK) tam `pnpm gate` çalıştırıyor; gate, `ng-45-status` worktree'sinin gate kilidini bekliyor (kuyruk #1). Push sonucu bu rapora ayrıca eklenecek.

## Değişen dosyalar

- `messages/tr.json`, `messages/en.json` — `callDetails` anahtarları
- `src/app/[locale]/(app)/[workspace]/calls/[id]/page.tsx` — sekmeli yapı, YZ kutusu, uyarı, geçmiş
- `src/components/calls/CallDetailSections.tsx` — `AiSummaryBox`, `PrepWarning`, `ChangeHistory` (sunucu bileşenleri)
- `src/components/calls/ZonedDateTime.tsx` — istemci tarafı iki dilim gösterimi
- `src/components/calls/zoned-time.ts` — `formatCallTime` saf fonksiyonu
- `tests/call-zoned-time.test.ts` — birim testleri
- `tests/e2e/ng13-call-detail.spec.ts` — e2e mutlu yol (fixture satırları kendi id'leriyle oluşturulup temizleniyor)
- `docs/agent-results/NG-13-fe-gnd.md` — bu rapor
- `docs/agent-results/NG-13-screenshots/*.png` — kanıt görselleri

## Riskler

1. **BE-06 (NG-47) ve BE-07 (NG-48) origin/dev'de yok.** YZ özeti, hazırlık uyarısı ve değişiklik geçmişi gerçek veri almıyor. Kabul kriterinin "veri ile dolu" kısmı karşılanmadı; yalnız arayüz ve boş durumlar hazır.
2. **Mobil sekme sarması:** 390px genişlikte dört sekme iki satıra sarılıyor. Kabul edilebilir bulundu ama tasarım onayı gerekebilir.
3. **Platform:** macOS ve Hostinger canlı doğrulaması yapılmadı. Windows yerel tarayıcı testi de yok (yalnız WSL/headless).
4. **Hidrasyon:** Viewer saat dilimi ikinci satır olarak hidrasyon sonrası geliyor; çok yavaş bağlantıda kısa bir kayma olabilir.

## Açık sorular

- BE-06/BE-07 gelene kadar bu PR'ı mı bekletelim, yoksa iskelet + boş durumlarla mı birleştirelim? (Şu an iskelet + boş durum seçildi; geri alınması kolay.)
- Mobil için dört sekme yerine yatay kaydırmalı sekme mi istenir?

## Sonraki adım

1. Push'un tam gate'i geçmesini bekle; `git ls-remote origin task/ng-13` ile SHA doğrula.
2. Bu rapor commit'i + push (ikinci gate).
3. Taslak PR (base `dev`), gövde dosyadan verilecek.
4. BE-06/BE-07 gelince YZ özeti, uyarı ve geçmiş verisini bağlamak.
