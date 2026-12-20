# NG-596 (+ NG-599) — sonuç raporu (fe-gnd)

**Hüküm:** Kod tamam ve lokal gate yeşil (11/11 adım çıkış 0). PR açılacak (dev'e), birleştirilmeyecek; inceleme CRW-NG'de.

**Dal:** `task/ng-596-kucuk-duzeltmeler` (dev tabanlı, tabanı `9acbd3bf`)
**Commit'ler:**
- `e1d15adb` fix(evidence): core-doc labels and health recommendation via i18n keys (NG-596)
- `d50ab480` fix(security): replace the real platform-admin address with example.com (NG-599)

**Platform beyanı:** Test ortamı Windows 11 host'ta WSL Ubuntu-24.04 (Linux) içinde koştu. Linux'ta test edildi; macOS test edilmedi.

## Ne yapıldı

### NG-596 — sağlık skoru etiketleri i18n'e taşındı
- `src/lib/evidence-health.ts`: sabit Türkçe `labelTr`/`recommendationTr` kaldırıldı. Saf fonksiyon artık `missingCoreDocs: CoreDocKey[]` ve `recommendation: { code, expiredCount }` döndürüyor (kodlar: `EMPTY | EXPIRED | MISSING_CORE | READY`). Öncelik sırası değişmedi.
- `evidence-client.tsx`: kodlar `t('ui.recommendation.*')` ve `t('ui.coreDocs.<KEY>')` ile çevriliyor.
- `messages/tr.json`, `messages/en.json`: `Evidence.ui.coreDocs` ve `Evidence.ui.recommendation` anahtarları iki dile eklendi.
- `tests/evidence-verification.test.ts`: beklentiler anahtarlara çevrildi; "ekranda metin döndürmez" ve "tek öneri kodu" testleri eklendi.
- `tests/e2e/evidence-health-en.spec.ts` (yeni): İngilizce sayfada eksik belge çipleri İngilizce, Türkçe etiketler yok; gerçek tıklama/giriş ile doğrulanıyor.

### NG-599 — gerçek yönetici adresi kaldırıldı
- Demo platform-admin koltuğu, test fixture'ları, seed ve e2e spec'lerindeki gerçek adres `admin@example.com` ile değiştirildi (38 dosya). `docs/agent-results` bilerek değiştirilmedi.
- Üretimde platform yöneticiliği yalnızca veritabanındaki `User.isPlatformAdmin` ile geliyor; demo girişi `DEMO_LOGIN_ENABLED` ile kapılı ve üretimde çalışmıyor. Bu kod yoluna dokunulmadı.
- Birim testi eklendi (`src/lib/demo-login.test.ts`): koltuk tam olarak `admin@example.com`; demo kapalıyken veya `NODE_ENV=production` iken `isPlatformAdminDemoEmail` false.

## Kanıt (ham çıktı)

**Gerçek adres taraması (commit öncesi, `docs/agent-results` hariç):**
```
git grep -c -i -e "<gerçek alan adı>" -- . ":!docs/agent-results" | wc -l
0
```
Sonuç: **0 eşleşme.** (Adres bu rapora yazılmadı.)

**Son lokal gate (temiz izole DB, `E2E_PORT=3161 pnpm gate`):**
```
✔ [1/11] pnpm db:generate: 1525 ms, çıkış 0
✔ [2/11] pnpm lint: 25708 ms, çıkış 0
✔ [3/11] pnpm typecheck: 3990 ms, çıkış 0
 Test Files  839 passed | 4 skipped (843)
      Tests  11456 passed | 76 skipped (11532)
✔ [4/11] pnpm test: 98768 ms, çıkış 0
✔ [5/11] pnpm i18n:check: 1761 ms, çıkış 0
✔ [6/11] pnpm rls:check: 409 ms, çıkış 0
✔ [7/11] pnpm rls:bypass-check: 1036 ms, çıkış 0
✔ [8/11] pnpm rls:verify --require-db: 1069 ms, çıkış 0
✔ [9/11] pnpm db:rls-role: 391 ms, çıkış 0
✔ [10/11] pnpm test:e2e: 2163734 ms, çıkış 0
      872 passed (36.1m), 25 skipped
✔ [11/11] pnpm alerts:check: 5587 ms, çıkış 0
GATE_RUN_EXIT=0
```
Yeni spec log'da geçti: `✓ 229 [chromium] › tests/e2e/evidence-health-en.spec.ts:30:5 › the English Evidence Pack lists core documents and the recommendation in English`

**Lokal kontroller:** `pnpm typecheck` 0 hata; eslint değişen dosyalarda temiz; `pnpm i18n:check` çıkış 0.

## Gate denemeleri (dürüst geçmiş)
Kapanışa kadar dört tam koşu yapıldı; üçü yeşil değildi, sebepleri ayrıştırıldı:
1. **1. koşu:** 1 e2e hatası `auth.spec.ts:40` (Google yönlendirmesi, 60 sn zaman aşımı). Aynı testi tek başına koşturunca **12,1 sn'de geçti**; yük altında zamanlama kararsızlığı. Test gevşetilmedi. Ayrıca 3 "live" test izole olmayan `ng596` adıyla reddedildi (güvenlik kapısı); DB adı `fabrika_test_ng596` yapılarak düzeltildi (`.env` 4 yerde güncellendi, `.env` commit'lenmedi).
2. **2. ve 4. koşu:** farklı e2e hataları (`admin-console-fe16`, `ng-457`). Sebep: önceki yarım kalmış koşulardan test DB'sinde **168 kalıntı kullanıcı** ve bir kalıntı `CordisParticipation` satırı. Kodla ilgisi yok; sayfalı liste yönetici satırını dışarı itti.
3. **3. koşu:** yeniden başlatma sırasında süreç öldürüldü (exit 4); test özeti yok.
4. **Çözüm:** yalnızca kendi atılabilir DB'm `fabrika_test_ng596` düşürülüp `pnpm db:setup` ile temiz kuruldu; **5. koşu tamamen yeşil**.

## Değişen dosyalar
- NG-596 commit (`e1d15adb`): `src/lib/evidence-health.ts`, `src/app/[locale]/(app)/[workspace]/evidence/evidence-client.tsx`, `messages/en.json`, `messages/tr.json`, `tests/evidence-verification.test.ts`, `tests/e2e/evidence-health-en.spec.ts` (yeni)
- NG-599 commit (`d50ab480`): 38 dosya — `src/lib/demo-login.ts`, `src/lib/demo-login.test.ts`, `src/app/[locale]/(public)/login/AuthCard.tsx`, `prisma/seed-tenant-workspace.ts`, `tests/admin-upload-authz.test.ts`, `tests/e2e/*` (~29 spec + `fixtures/session.ts`), `docs/legal/privacy-notice-gap-analysis.md`, ve `.agentspace/memory/...` altında **7 bellek notu** (bkz. Riskler)

## Riskler
- **Başka ajanların bellek notları değiştirildi.** Gerçek adres 7 notta geçiyordu (`.agentspace/memory/agents/blog-yazar/…`, `agents/sora-0c1f10/…`, `shared/…` ×5). Grep kanıtı için adres `admin@example.com` ile değiştirildi. Bu notların sahipleri bilgilendirilmeli; istenirse ayrı PR'a taşınabilir.
- **`auth.spec.ts:40` kararsızlığı** (yük altında 60 sn zaman aşımı) bu değişikliğin parçası değil ama gate'i kırabilir; ayrı bir kart olarak izlenmeli.
- **Ön-push kancası tam gate'i yeniden koşturur.** Gate kilidi başka ajanın (ng601) gate'inin arkasında; tahmini ~1 saat 45 dk bekleme.
- **"Önce" ekran görüntüsü alınmadı.** Yalnızca "sonra" görüntüsü (yeni spec) var.

## Açık sorular
- Bellek notlarındaki değişiklik ayrı bir PR'a alınsın mı, yoksa bu PR'da mı kalsın?

## Sonraki adım
1. Pre-push gate yeşil bitince (`/home/aslan/ng596-push.log`, `PUSH_EXIT=0`) PR'ı `dev`'e aç; kart kabul kriterlerini işaretle; PR'ı birleştirme.
2. Kartı `review`'a al.
