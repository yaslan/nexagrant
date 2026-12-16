hüküm: Bitti: üç kod düzeltmesi ve RELEASE_CHECKLIST adımı tamam; tam birim paketi yeşil (729 dosya, 10271 test). Push ve pnpm gate yapılmadı (kapı lidere ait).
platform: Linux (WSL2 Ubuntu-24.04). Mac ve Windows koşulmadı: değişen kod yolları platforma bağlı değil (env okuma, string katlama, uyarı log'u). Depo yolu, süreç veya kabuk çağrısı yok.

# NG-487 — CANLI7-A4 küçükler (sec-gnd)

Kart: TASK-MXDM45J7QECPE. Worktree: `~/alan/FONBRIDGE-NG-487` (dal `task/ng-487`, taban `origin/dev` = `14bcd8e1`). Ana dev ağacı (`task/ng-450`, kirli) dokunulmadı.

## Ne yapıldı

### 1. TTO "Kütüphane Yükleniyor" (madde 8)
- Metin bir yükleme durumu değil, sabit bir değerdi: `tto/client.tsx:221` `t('matchingStatValue')` her zaman gösteriyordu.
- Gerçek bir genel sayı yok: `matchedTopics` yalnızca seçili kalem için tutuluyor. Bu yüzden kartın izin verdiği dürüst boş durum metni yazıldı.
- `messages/tr.json`: "Henüz eşleşme yok". `messages/en.json`: "No matches yet".
- Eksik: bu değer her zaman "Henüz eşleşme yok" gösterir, kullanıcının gerçek eşleşme durumunu yansıtmaz. Gerçek sayı için sekme/kullanıcı başına bir sorgu gerekir; bu iş kapsam dışında bırakıldı.

### 2. Arama Türkçe ı/I katlaması (madde 6a eki)
- Kök neden: `src/lib/calls-relevance.ts` `fold()` yalnız `toLowerCase()` yapıyordu. Büyük `I` → `i` oluyordu, `ı` ayrı kalıyordu; "IŞIK" ile "ışık" eşleşmiyordu. NG-462 yalnız İ'yi kapsamıştı.
- Düzeltme: `İ→i`, `toLowerCase()`, birleştirici U+0307 kaldırma, sonra `ı→i`. Böylece "IŞIK" ve "ışık" ikisi de "işik" olur.
- Denenen ve bırakılan yaklaşım: `I→ı` eşlemesi. Latin kodlarını bozdu ("HORIZON" → "HORızON"); testte yakalandı ve geri alındı.
- Bilinçli bedel (rapor edilmeli): ı ve i arama için tek harf sayılır. "ısı" ile "isi" birbirini bulur. Dilbilimsel olarak ayrı kelimeler için yanlış pozitif olabilir; sonuçlar yalnız sıralama için kullanıldığından kapsam dar.
- Testler (`src/lib/calls-relevance.test.ts`): "IŞIK"/"ışık" eşleşmesi; ı/i katlaması; Latin kodlarının bozulmaması; NG-462 K-1 (İklim/iklim) korundu.

### 3. R2 kimlik bilgileri `env.ts`'e (madde 2, kod tarafı)
- `src/lib/env.ts`: `R2_ACCOUNT_ID`, `R2_ACCESS_KEY_ID`, `R2_SECRET_ACCESS_KEY`, `R2_ENDPOINT`, `R2_REGION` zod şemasına eklendi (`blankToUndefined(z.string().optional())`). Bilinçli olarak `optionalUrl` kullanılmadı: hatalı bir endpoint açılışta uygulamayı durdurmasın.
- `src/lib/storage.ts`: `process.env.R2_*` okumaları `env.R2_*` ile değiştirildi. `process.env` artık storage.ts'te yok (yalnız yorum satırı).
- Üretimde eksik store için açık uyarı: `console.warn('[R2 Storage] Object store is not configured: …')`. Yalnız değişken ADLARINI içerir, değer yok. Uygulama açılır; `objectStoreMissingInProduction()` davranışı değişmedi.
- `.env.example`: beş R2 adı zaten boş değerle mevcut (`R2_ACCOUNT_ID=`, `R2_ACCESS_KEY_ID=`, `R2_SECRET_ACCESS_KEY=`, `R2_ENDPOINT=`, `R2_REGION=`). Bu nedenle dosyada değişiklik yapılmadı.
- Test: `tests/storage-env-credentials.test.ts` (4 test): env'den store kurulumu, eksik store, üretim uyarısı (yalnız ad içerir), geliştirmede uyarı yok.

### 4. RELEASE_CHECKLIST adımı
- `docs/RELEASE_CHECKLIST.md` §2.5 "R2 anahtarları (kanıt yükleme) — NG-487": yalnız ad listesi, değer yok; go-live kontrolü (canlıda PDF yükle, "dosya deposu yapılandırılmamış" görülürse eksik ad var).

## Kanıt

Kod kanıtları (ham çıktı):

- Eski `fold` ile yeni testin başarısızlığı (düz Node):
  `OLD fold IŞIK= "işik"  query ışık= "ışık"  match= false`
- Hedefli testler (yeni kod):
  `Test Files 5 passed (5)`, `Tests 42 passed (42)` — calls-relevance, storage-env-credentials, storage-public-url, storage-dev-delete, evidence-object-store-unconfigured.
- `pnpm lint`: hata yok (eslint çıktısı boş, çıkış 0).
- `pnpm typecheck`: `tsc --noEmit` hata yok.
- `pnpm i18n:check`: `✅ i18n check passed: both catalogs agree, every key used in src/ resolves, and no file gained hard-coded text.`
- `pnpm test` (izole DB ile, tam paket): `Test Files 729 passed | 4 skipped (733)`, `Tests 10271 passed | 130 skipped (10401)`, çıkış 0.

Ortam notu (kanıt bütünlüğü için):
- İlk tam koşuda `tests/api/cagrilar-cache.test.ts` 9 testte düştü. Neden: worktree'de `.env` yoktu, `MissingDatabaseUrlError`. Bu, kodla ilgili değil; ortam eksiğiydi.
- İzole DB kuruldu (Docker `ng487-pg`, `127.0.0.1:55487`, DB `fabrika_test_ng487`, `pnpm db:setup` çıkış 0). Sonraki iki tam koşuda cagrilar-cache geçti.
- İkinci tam koşuda `tests/expert-assignment.live.test.ts` bir kez düştü; tek başına çalıştırınca 27/27 geçti. Paralel yükte flaky görünüyor. Kök neden araştırılmadı; kapıda (`pnpm gate`) yeniden bakılmalı.
- Yeni testlerin eski kodda başarısız olması: "IŞIK" için node ile kanıtlandı. Storage testi için (eski kodda mock env okunmadığından hasObjectStore false kalırdı) bu gerekçe; eski kodda çalıştırılmadı.

## Değişen dosyalar
- `src/lib/calls-relevance.ts`
- `src/lib/calls-relevance.test.ts`
- `src/lib/env.ts`
- `src/lib/storage.ts`
- `tests/storage-env-credentials.test.ts` (yeni)
- `messages/tr.json`, `messages/en.json`
- `docs/RELEASE_CHECKLIST.md`
- `docs/agent-results/NG-487-sec-gnd.md` (bu rapor)

`.env` (izole DB ayarı, yerel) commit dışı: `.gitignore` `.env*` ile kapsıyor.

## Riskler
- ı/i katlaması: yukarıda belirtilen yanlış pozitif bedeli (ısı ↔ isi).
- TTO metni her zaman "Henüz eşleşme yok" gösterir; gerçek durumu yansıtmaz (gerçek sayı için ayrı iş).
- `env.ts` R2 alanları artık açılışta okunuyor: üretimde hatalı değer yerine yalnız uyarı çıkar; `R2_ENDPOINT` biçim doğrulaması yok (bilinçli).
- Üretim sunucusunda `R2_*` değerleri hâlâ girilmemiş olabilir; kod tarafı yalnız hazırlandı, anahtar değerleri bu işte yok ve yazılmadı.

## Açık sorular
- Canlıda R2 anahtarlarını girmek ve doğrulamak (madde 2 ürün tarafı) patronun/operatörün işi; kod hazır, go-live kontrolü §2.5'te.
- TTO için gerçek eşleşme sayısı gerekiyor mu? (Varsayılan: şimdilik boş durum metni.)

## Sonraki adım
- Lider: inceleme (ONAY) ve `pnpm gate` kuyruğu; push kararı lidere ait. Gate'te `expert-assignment.live` flaky davranışı izlenmeli.
- Dal `task/ng-487` commit edildi (push yok). PR dev'e lider tarafından açılır.
