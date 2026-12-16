# NG-404 — PR #484 düzeltme turu (de-gnd, 2. tur)

**PR:** yaslan/nexagrant #484 · dal `task/ng-404` → `dev` · taslak kalır, merge yok.
**Girdi:** crw-gnd incelemesi `docs/agent-results/NG-404-crw-gnd.md` (hüküm: DEĞİŞİKLİK İSTE; K1 yok).
**Platform beyanı:** Windows 11 Pro (win32) üzerinde WSL Ubuntu 24.04 içinde koşuldu (Node 26.5, pnpm 11.25). vitest, tsc, eslint, i18n:check ve Playwright e2e (Chromium, `next dev` :3404, ng404-pg) Linux runtime'ında koştu. Platforma bağlı kod yolu yok: `Intl` biçimlendirme, SEDIA çağrısı ve React bileşeni; macOS ve Windows yerel runtime'ında da aynı davranış beklenir, ama bu turda onlarda koşulmadı.

## Özet

| Bulgu | Durum | Nerede |
|---|---|---|
| K2-1 stage tarihleri saatsiz/Brüksel'siz | düzeltildi | `calls/page.tsx` (`formatDeadline`) |
| K2-2 sıralama saklı status'a bakıyordu | düzeltildi | `calls/page.tsx` (`statusOf`) |
| K2-2 filtre saklı status'a bakıyordu | düzeltildi (sunucu tarafı) | `api/cagrilar/route.ts`, `lib/calls-status-filter.ts` |
| K3-2 birim testi saat dilimine bağlı | düzeltildi | `lib/deadline-display.test.ts` (TZ `Asia/Istanbul`'a sabitlendi) |
| K3-4 kanıt yolu tutarsız | düzeltildi | `e2e/calls-app-deadline-closed.spec.ts`, `docs/agent-results/NG-404-screenshots-2/` |
| K3-5 null bütçe e2e'de yok | düzeltildi | aynı spec, üçüncü fixture satırı (`budgetPerProjectCents: null`) |
| K3-1 sabit Brüksel etiketi | dokunulmadı (kapsam dışı) | `lib/deadline-display.ts:25` |
| K3-3 yerel saat sunucuda | dokunulmadı (öneri) | — |

## Yapılan değişiklikler

### K2-1 — Aşama tarihleri
- `calls/page.tsx`: aşama satırı `formatDate(dl.at)` yerine `formatDeadline(dl.at)` kullanıyor; artık "yerel saat · Brüksel saati: …" gösteriliyor.
- Kullanılmayan `formatDate` tanımı kaldırıldı.

### K2-2 — Sıralama
- `sortedTopics` içinde `statusMap[a.status]` yerine `statusMap[statusOf(a)]`.
- `statusOf` tanımı `sortedTopics` useMemo'sundan önce taşındı (useMemo render'da hemen çalıştığı için aksi halde TDZ hatası olurdu).

### K2-2 — Filtre (sunucu tarafı, lider kararı)
- `src/lib/calls-status-filter.ts` (yeni, saf):
  - `sediaStatusCodesFor(requested)`: CLOSED istendiğinde SEDIA'dan üç statünün tamamı istenir; çünkü SEDIA'da stored OPEN olan ama son tarihi geçmiş satır etkin olarak CLOSED'dur.
  - `filterByEffectiveStatus(rows, requested, now)`: `effectiveTopicStatus` ile hesaplanan statüyü tutar, istenmeyenleri atar, kalanları etkin `status` ile döndürür. Girdi nesneleri değiştirilmez.
  - `totalIsUpperBound(requested)`: üç statü de istenmediyse `true`.
- `api/cagrilar/route.ts`:
  - İstenen statüler artık etkin statü olarak parse ediliyor; SEDIA'ya giden kodlar `sediaStatusCodesFor` ile hesaplanıyor. Önbellek anahtarı SEDIA kodlarıyla aynı kaldı.
  - SEDIA sayfası `filterByEffectiveStatus` ile süzülüyor ve dönen satırlar etkin statüyle gidiyor; çeviri de süzülmüş listede çalışıyor.
  - Yanıta `totalIsUpperBound` eklendi.
  - 503 kontrolü hâlâ süzmeden önceki SEDIA sonucuna bakıyor (SEDIA gerçekten hiç sayfa dönmediyse 503; süzme sonucu boş yapması 503 değil "boş liste" demektir).
- `calls/page.tsx`: `totalIsUpperBound` durumu ve yeni i18n anahtarı `callsPage.resultsCountUpTo`:
  - TR: "En fazla {count} çağrı ({page}. sayfa; son tarihi geçenler listeden çıkarıldı)"
  - EN: "At most {count} calls (Page {page}; calls past their deadline are removed)"

**Sayfalama ve toplam — açık not:**
- SEDIA sayfa başına 20 satır döner, süzme ise SEDIA'nın stored statüsüne göre yapılır ve son tarihi bilmez. Bu yüzden:
  - Bir sayfada 20'den az satır görünebilir (süzülen satırlar düşer), hatta 0 olabilir.
  - Sayfa k, SEDIA'nın k. sayfasının süzülmüş hâlidir; sayfalar arası kayma yok.
  - Toplam, SEDIA'nın `totalResults` değeridir ve süzme yapılan her filtrede **üst sınırdır** (ekranda "En fazla…" ile gösterilir). Doğru toplamı vermek için SEDIA sorgusuna son tarih alanı filtresi eklemek ya da tüm sonuç penceresini okumak gerekir; ikisi de bu PR'ın kapsamı ve bütçesi dışında, ve adaptörde bu alan kullanılmıyor. Sayı uydurulmadı.
- Üç statü birden seçildiğinde hiçbir satır düşmez, toplam tam sayıdır ve etiket "Toplam N çağrı" olarak kalır.

### K3-2 — Saat diliminden bağımsız birim testi
- `deadline-display.test.ts`: `beforeAll` ile `process.env.TZ = 'Asia/Istanbul'` (UTC+3, 2016'dan beri DST yok), `afterAll` ile eski değer geri yükleniyor.
- Yeni test: 21:59 UTC için yerel `12:59` / `Dec 2, 2026`, Brüksel `Dec 1, 2026` / `10:59 PM`, ikisi eşit değil. Brüksel-yerel bir makinede bile mutant B (timeZone kaldırılmış) bu testte kırılır.
- Doğrulama: `vitest run` ile 4/4 geçti; yerel saat testte gerçekten `12:59` olarak okundu.

### K3-4 / K3-5 — e2e ve kanıt
- Spec'in ekran klasörü `shotsDir('NG-404-screenshots-2')`; `E2E_SHOTS_ROOT=docs/agent-results` ile koşulup `docs/agent-results/NG-404-screenshots-2/01-calls-app-tr.png` ve `02-calls-app-en.png` üretildi. Kare incelendi: KAPANDI, "Bütçe bilinmiyor", Brüksel saati görünüyor.
- Birinci tur kanıtı `docs/agent-results/NG-404-screenshots/` olduğu gibi bırakıldı (iki satırlı eski fixture). Commit kancası mevcut kanıt dosyasının üzerine yazmayı engelledi; kanıt bir kez yazılır kuralına uyuldu, yeni çıktı yeni klasörde.
- Üçüncü fixture satırı: `budgetPerProjectCents: null`, TR testinde `Bütçe bilinmiyor` ve `0 €` yokluğu doğrulanıyor. `totalResults` 3'e çıkarıldı.

## Testler ve kanıt

| Komut | Sonuç |
|---|---|
| `pnpm exec tsc --noEmit` | exit 0 |
| `pnpm lint` | exit 0 |
| `pnpm test` (tüm vitest) | exit 0 — 653 dosya geçti, 9341 test geçti, 76 atlandı (önceki tur kayıtlı taban yok) |
| `pnpm i18n:check` | exit 0 — iki katalog uyumlu, src'deki her anahtar çözülüyor |
| `vitest run tests/api/cagrilar-*.test.ts` + `src/lib/calls-status-filter.test.ts` + `deadline-display.test.ts` | 52 + 8 + 4 geçti |
| `E2E_PORT=3404 E2E_SHOTS_ROOT=docs/agent-results playwright test calls-app-deadline-closed` | 2/2 geçti (TR, EN) |

Yeni testler:
- `src/lib/calls-status-filter.test.ts` (8): istek→SEDIA kodu eşlemesi, CLOSED'un üç kodu istemesi, OPEN/FORTHCOMING/CLOSED süzme, girdinin değişmemesi, boş sayfa, `totalIsUpperBound`.
- `tests/api/cagrilar-status-filter.test.ts` (4): OPEN süzmesi + SEDIA'ya giden kod + üst sınır; CLOSED'un geçmiş OPEN/FORTHCOMING satırlarını getirmesi; üç statüde tam toplam; deadline'ı olmayan OPEN satırı.

Mutant kontrolü (akıl yürütme, koşulmadı): `route.ts`'te `sediaStatusCodesFor` CLOSED durumunda üç kodu istemek yerine yalnız `31094503` dönerse `open-past` satırı hiç gelmez ve "CLOSED süzmesi" testi kırılır. `page.tsx`'te `statusOf(a)` yerine `a.status` yazılırsa sıralama testi yoktur; bu bir boşluk (aşağıda).

## Açık noktalar ve bilinen sınırlar

1. **Üst sınır toplam (K2-2 sonrası):** Yukarıda açıklandı. Kesin toplam için SEDIA'da son tarih filtresi gerekir; bu PR'da yapılmadı.
2. **Sayfa-içi K2-1 testi yok:** Aşama tarihinin Brüksel satırı yalnızca kod okuma ile doğrulandı; e2e detay modalını açıp bu satırı kontrol etmiyor. Gerekirse ayrı bir kartta eklenir.
3. **Sıralama için birim testi yok:** `statusOf` sayfa closure'ı olduğu için birim testinde değil; kapsam e2e'ye bırakıldı, bu turda sıralama senaryosu eklenmedi.
4. **K3-1 (sabit Brüksel etiketi) dokunulmadı:** `deadline-display.ts:25` hâlâ `Europe/Brussels` sabiti. Liste yalnız SEDIA'yı çağırdığı için bugün doğru; TÜBİTAK gibi bir kaynak eklenirse kayıt bazlı `deadlineTimezone` gerekir. Bu PR'da yalnız not.
5. **KAPANDI / KAPALI:** Kabul metnindeki "KAPALI" yerine mevcut `callsPage.statusClosed` = `KAPANDI` korundu (incelemenin önerisi).

## Pre-push ve CI

Push `githooks/pre-push` (tam `pnpm gate`) ile yapılır; `--no-verify` kullanılmaz. Yeni head SHA ve CI durumu `git ls-remote` ile PR #484'ün `gh pr checks` çıktısından alınır.
