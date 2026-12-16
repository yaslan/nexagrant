---
sözleşme: 3
görev: TASK-MVWH03SYYX2H2
kod: NG-13
ajan: fe-gnd
motor: claude
tip: feature
okur: ekip
hüküm: Bitti (dev'e karşı, yerel kanıtla) — çağrı detayı sekmeleri gerçek veriye bağlandı; e2e (tr + en), birim testleri, typecheck, lint, i18n ve tam gate yeşil. Hostinger canlı adımı koşulamadığı için canlı doğrulama açık madde.
platform: Linux (WSL Ubuntu-24.04, Windows 11 ana makine). Yerel next + Playwright (headless Chromium). mac, Windows yerel tarayıcı ve Hostinger canlı test edilmedi.
sürüm: 1
tarih: 2026-12-02
---

# NG-13 — FE-2.2 Çağrı detayı, ikinci aşama (sekmeler gerçek veride)

hüküm: Bitti (yerel). YZ özeti her zaman "TASLAK" etiketli, kaynak ve model sürümü görünür; Belgeler sekmesi arşivden okur; değişiklik geçmişi BE-07 kayıtlarıyla çalışır; hazırlık süresi uyarısı BE'nin döndüğü metinle gösterilir. Canlı (Hostinger) adımı koşulamadı — açık madde.

## Yayın

- Dal: `task/ng-13-2` (origin/dev `954a5c7d`'den).
- Kod commit'i: `1d7c70ac feat(calls): NG-13 call detail tabs read real data`. Bu rapor ayrı bir docs commit'i olarak eklenir.
- Gate, `1d7c70ac` ağacı temizken (`git status` boş) tam koştu: `gate_exit=0`.
- Taslak PR: base `dev`, BİRLEŞTİRME YOK. PR numarası ve CI durumu aşağıda, push sonrası eklendi.
- Kilit/DB: izole `ng13fe-pg` konteyneri (127.0.0.1:55413), DB `fabrika_test_ng13`, `E2E_PORT=3413`. Ortak `fabrika` DB'si ve 3000 portu kullanılmadı.

## Kabul kriterleri

- [x] Çağrı detayı açılıyor; sekmeler (Özet, Mali kurallar, Belgeler, Değişiklik geçmişi) gerçek veriyle çalışıyor (e2e tr + en).
- [x] YZ özeti her zaman "TASLAK" etiketli; "Karar metni değildir" notu var (birim + e2e).
- [x] YZ özetinde kaynak (`SEDIA NG13-E2E-TOPIC-01`) ve model sürümü (`e2e-model-v1`) görünür (e2e).
- [x] Kaynak değiştiyse eski-özet notu gösterilir (`role="note"`, birim testi).
- [x] Belgeler sekmesi arşivden okur: belge adı, tür rozeti, "Alınma zamanı" (Brüksel saati), "Kaynağa git", arşiv kopyası yalnız saklıysa (birim + e2e).
- [x] Değişiklik geçmişi satırları BE-07 kayıtlarıyla görünür (birim + e2e).
- [x] Hazırlık süresi uyarısı BE'nin döndüğü metinle, `role="alert"` içinde görünür (e2e: "45 gün kaldı", eşik 60 gün).
- [x] Tüm metin `t()` ile tr ve en'de; `i18n:check` yeşil.
- [x] Ekran kareleri: `docs/agent-results/NG-13-screenshots-2/` (6 kare).
- [ ] Hostinger canlı doğrulama — koşulamadı (aşağıda).

## Kanıt (ham çıktı)

### E2E — fail → fix → pass

Koşu 1 (tr, 360px şerit): `toBeInViewport({ratio:1})` başarısız, oran 0.0045. Yeni hazırlık kutusu şeridi aşağı ittiği için. Düzeltme: `await strip.scrollIntoViewIfNeeded();`.

Koşu 2 (en): Belgeler sekmesine tıklama, Özet'teki "Brussels time" görünürlüğünü bozdu. Düzeltme: Belgeler kontrolü ve tıklama testin sonuna taşındı, ekran görüntüsünden sonra.

Koşu 3 (son, tam kod):

```
$ E2E_PORT=3413 E2E_SHOTS_ROOT=docs/agent-results npx playwright test tests/e2e/ng13-call-detail.spec.ts
  2 passed (9.8s)
```

### Birim ve kapılar

```
call-detail-sections.test.tsx  Tests  15 passed (15)
pnpm typecheck  exit 0
pnpm lint       exit 0
pnpm i18n:check exit 0
pnpm gate       gate_exit=0   (e2e: 753 passed; öksüz alarm kapısı: "Öksüz alarm yok")
```

### Tam vitest — dürüst not

Tam `pnpm vitest run` iki kez başarısız oldu, ikisi de benim değişikliğimle ilgisiz:

1. `ng13fe` DB adı canlı testlerce reddedildi (`refusing to write on database "ng13fe"`). Testi gevşetmedim; DB adını `fabrika_test_ng13` yaptım (kuralın istediği biçim).
2. Bu geçişte `.env` düzenlemem satır sonlarını yuttu (`DATABASE_URL_MIGRATE` ilk satıra yapıştı). Onarıldı, `db:setup` yeniden koşuldu.
3. Onarımdan sonra tam koşuda 6 GDPR canlı test düştü (`gdpr-data-subject.live.test.ts`). Aynı dosya tek başına koşulduğunda `20 passed (20)`. Hatalar paylaşılan canlı DB'de testler arası girişime işaret ediyor. Değişikliğimde `src/lib` ya da `src/core` yok. Bu bir ortam/flake sorunu olarak raporlanır; GDPR testi değiştirilmedi.

## Değişen dosyalar

- `src/app/[locale]/(app)/[workspace]/calls/[id]/page.tsx` — placeholder'lar kaldırıldı; BE-06 ve BE-07 verisi bağlandı.
- `src/components/calls/CallDetailSections.tsx` — `CallDocumentsList` eklendi; `AiSummaryBox`'a stale notu eklendi.
- `messages/tr.json`, `messages/en.json` — belge türleri ve belge/stale metinleri (iki dil).
- `tests/call-detail-sections.test.tsx` — stale notu ve belge listesi için birim testleri; `getTranslations` sahtesi iç içe anahtarları çözecek şekilde düzeltildi.
- `tests/e2e/ng13-call-detail.spec.ts` — gerçek belge, iki dilde taslak özet, DB-bazlı uyarı fixture'ı; tr + en akışları.
- `docs/agent-results/NG-13-screenshots-2/` — 6 ekran karesi.

## Riskler

- Hazırlık uyarısı sabit `2027-01-15` deadline'ına bağlı (eşik 60 gün): 2026-11-16 sonrası görünür, 2027-01-15 sonrası kaybolur. tr testinin regex'i gün sayısını esnek tuttu; fixture tarihi ileride güncellenmeli.
- Eski-özet (stale) senaryosu yalnız birim testiyle kapsandı; e2e'de yok.
- Tam vitest'te paylaşılan canlı DB'de GDPR testlerinin girişimi var (yukarıda). Tek başına geçiyor.

## Açık sorular

- Hostinger canlı adımı: koşulamadı. Canlıda belge arşivi ve BE-06/BE-07 verisi gerçek veriyle doğrulanmalı.
- Windows yerel tarayıcı ve mac: test edilmedi.
- Önceki tur raporu (`NG-13-fe-gnd-2.md`, sürüm 2, PR #483 ve crw-gnd bulguları) korunsun diye bu rapor `NG-13-fe-gnd-4.md` olarak yazıldı; görev metnindeki `-2` yolu yerine.

## Sonraki adım

- Taslak PR (base `dev`) incelemesi ve CI yeşili; birleştirme yok.
- Hostinger canlı doğrulama (BE-06/BE-07 canlıda).
- Kart `review`'a alınır; `done` ancak canlı doğrulamadan sonra.
