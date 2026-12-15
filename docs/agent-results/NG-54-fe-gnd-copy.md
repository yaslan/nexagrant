# NG-54 — İlk temas reddetme metni (FE--NG)

Kart: TASK-MXI316I34DV5H / NG-535. Sonuç dosyası yolu kartta `docs/agent-results/NG-54-fe-gnd-copy.md` olarak yazılı; brifteki `NG-535-fe-gnd.md` ile çeliştiği için kartın yolu kullanıldı.

## Sonuç
- PR: #599 → `dev` — https://github.com/yaslan/nexagrant/pull/599
- Commit: `961ebfe6` (dal `task/ng-54-copy`, `origin/dev` f19d54c7 üzerine)
- CI: 10/10 yeşil (build-and-test, cordis-worker, e2e 1–4 + heavy, e2e-gate, i18n-audit, lighthouse-a11y)

## Ne yapıldı
- İlk temas postasının reddetme bağlantısı, onay sayfası ve sonuç sayfası için TR+EN `EmailOptOut.*.stopOrg` metinleri eklendi.
- Metin kaynağı imzalı token'ın `s` alanı; onay → sonuç yönlendirmesi aynı imzalı token'ı taşıyor. URL parametresi metni belirlemiyor.
- Davet postası, abonelikten çıkma bağlantısı, 14 gün penceresi, engel listesi karması ve NG-502 rotası değişmedi.

## Kanıt
- `pnpm gate` (izole DB `fabrika_test_ng535`): 11/11 adım çıkış 0. e2e adımı 2300 sn sürdü.
- Birim (`src/lib/email/__tests__/opt-out.test.ts`): imzası değiştirilmiş token reddediliyor; eşleme testleri geçiyor.
- Canlı (`tests/email-opt-out.live.test.ts`): 14/14.
- Lint, typecheck, i18n:check temiz.
- E2E (`tests/e2e/ng54-first-contact-copy.spec.ts`): TR ve EN için posta → gerçek tıklama → onay → sonuç akışı geçti. 1 test (davet) atlandı, aşağıya bak.
- Ekran görüntüleri: `docs/agent-results/NG-535-screenshots/` — `01-posta-tr`, `02-onay-tr`, `03-sonuc-tr`, `04-posta-en`, `05-onay-en`, `06-sonuc-en`.

## Atlanan / eksik
- Davet e2e'si atlandı: demo kiracısı koltuk sınırını aşmış (6 koltuk, 12 üye); `POST /api/invitations` 403 `SEAT_LIMIT_REACHED` dönüyor. Bu yüzden "davet postası eski metinle" ekran görüntüsü yok. Davet metni yalnız birim testiyle kanıtlı.

## Değişen dosyalar
- `messages/tr.json`, `messages/en.json`
- `src/lib/email/opt-out.ts`
- `src/lib/email/__tests__/opt-out.test.ts`
- `src/app/[locale]/(public)/email-opt-out/page.tsx`
- `src/app/api/email/opt-out/route.ts`
- `tests/email-opt-out.live.test.ts`
- `tests/e2e/ng54-first-contact-copy.spec.ts` (yeni)
- `docs/agent-results/NG-535-screenshots/*.png` (yeni)

## Riskler
- Onay metni "alttaki bağlantıyı kullanın" diyor; onay sayfasında alt bağlantı yok (bağlantı yalnız postada). Metin karta göre kullanıldı.
- Davet metni için e2e kanıtı yok; koltuk sınırı çözülünce eklenmeli.

## Açık sorular
- Onay metnindeki "alttaki bağlantı" ifadesi hukukçu/lider tarafından düzeltilecek mi?

## Platform
- Testler WSL Ubuntu-24.04 üzerinde koştu (Linux). Değişiklik yalnız metin ve TypeScript; platformdan bağımsız.

## Sonraki adım
- Davet e2e'si için koltuk sınırı olan bir test kiracısı hazırlanınca atlanan testi aç ve davet postası ekran görüntüsünü ekle.
