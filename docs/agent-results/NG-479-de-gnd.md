# NG-479 — konsept notu kısmi taslak testleri, girdi doğrulaması, e2e

hüküm: KISMİ — kod ve testler tamam; ancak tam `pnpm test` koşumunda 1 test kırmızı (`tests/api/api-error-body-guard.test.ts`), bu kırmızılık baz dalda (task/ng-474) da aynı satırlardan geliyor. `pnpm gate` koşulmadı (lider kuyruğu). Push yapılmadı, PR açılmadı.
platform: Windows 11 Pro 10.0.26300 + WSL Ubuntu-24.04 (worktree WSL'de). mac/Linux koşulmadı.

## Ne yapıldı

| Madde | İş | Durum |
|---|---|---|
| 1 | RETRIEVAL_FAILED kısmi taslak; boş bölüm (missingSections var, partialReason yok); model hatası → groundedSections'ta başarısız anahtar yok | test eklendi, yeşil |
| 2 | `ConceptNote.editor.partialDraft` TR/EN netleştirildi | yapıldı, i18n:check yeşil |
| 3 | `generateConceptNoteDraft` girişine Zod (`generateConceptNoteDraftInput`); geçersiz girdi → `INVALID` (aramadan, modelden önce) | kod + 5 test, yeşil |
| 4 | NG-474 Ö1: settled `rejected` dalı testi | test eklendi, yeşil |
| 5 | NG-474 Ö2: `needsFigureReview` bölüm try'ının içinde | kod + test, yeşil |
| 6 | E2E_FAKE_AI: `FAKE_FAILURES` kancası (`M2:Drafting section: e2e-failing-section`), kısmi taslak UI e2e + ekran görüntüsü | e2e geçti, kanıt aşağıda |

Commit: `a33ddd4b` (task/ng-479, baz `b6a8496b`). Yalnız 7 yol: `messages/en.json`, `messages/tr.json`, `src/lib/llm.ts`, `src/modules/m2/server/actions.test.ts`, `src/modules/m2/server/actions.ts`, `src/modules/m2/types.ts`, `tests/e2e/ng-479-partial-draft.spec.ts`.

## Kanıt (ham çıktı)

### Yeni testler — kırmızı (eski kod) → yeşil (düzeltilmiş kod)
Eski kod kırmızısı (`~/red.log`, `actions.test.ts`):
```
× a throw from the figure scan stays inside its section: the other sections and their text are kept (NG-474 Ö2)
× an empty opportunity id is INVALID before any lookup or model call
× an empty template id is INVALID before any lookup or model call
× an oversized id is INVALID before any lookup or model call
× an input value over the size limit is INVALID before any lookup or model call
× more input keys than any template takes is INVALID before any lookup or model call
Tests  6 failed | 4 passed | 35 skipped (45)
```
Düzeltilmiş kod yeşili (`pnpm exec vitest run src/modules/m2/server/actions.test.ts`):
```
 Test Files  1 passed (1)
      Tests  45 passed (45)
```
Dürüst not: `RETRIEVAL_FAILED` kısmi taslak, boş bölüm ve `rejected` dalı testleri eski kodda da geçiyor (karakterizasyon/kapsam testleri; davranış zaten vardı, testler onu kilitliyor). Yalnız `INVALID` (5) ve figür-tarama (1) testleri eski kodda kırmızıdır.

### E2E — kısmi taslak UI (madde 6)
Kanca olmadan kırmızı (`FAKE_FAILURES` throw devre dışı bırakıldı, sonra geri yüklendi; işaret sayısı 0):
```
Expected: "Taslak kısmen kaydedildi. Yazılamayan bölümler: Bölüm hatası (e2e). ... Taslak üretilemedi. Lütfen yeniden deneyin; ..."
Received: "Taslak kısmen kaydedildi. Yazılamayan bölümler: Bölüm hatası (e2e). ... Taslak üretilemedi: bu ortamda yapay zekâ hizmeti yapılandırılmamış. Yöneticinize bildirin. Kredi harcanmadı."
1 failed
```
Kancalı yeşil:
```
  1 passed (15.3s)
```
Ekran görüntüsü: `test-artifacts/NG-479-screenshots/01-partial-draft-notice.png` — kısmi taslak bildirimi (hata bandı), ilk bölüm metni dolu, "Bölüm hatası (e2e)" bölümü boş.

### Kalite kapıları (gate DEĞİL)
```
pnpm lint       → LINT_EXIT 0
pnpm typecheck  → TYPECHECK_EXIT 0
pnpm i18n:check → ✅ i18n check passed: both catalogs agree, every key used in src/ resolves, and no file gained hard-coded text.
pnpm test       → Test Files 1 failed | 722 passed | 4 skipped (727)
                  Tests  1 failed | 10280 passed | 76 skipped (10357)
```
Kırmızı test: `tests/api/api-error-body-guard.test.ts > server action error returns > no server action returns what it caught (beyond the known list)`:
```
+ "src/modules/m2/server/actions.ts": [
+   "line 105 ← draftConceptNote() (line 116)",
+   "line 277 ← src/modules/m2/server/bounded-concurrency.ts#mapWithConcurrency ← settle() (line 30)",
+   "line 304 ← a function that returns it (line 285) ...",
+ ]
```
Bu satırların nedeni: `classifyDraftError(...)` dönüşleri (105, 277 `failure`) ve `failure` alanını taşıyan dönüş. Bu dönüşler baz dalda (`task/ng-474`) birebir var; bu dosyada yeni bir yakalanmış-hata dönüşü eklemedim. Koruma `classifyDraftError`'ı temizleyici olarak tanımıyor. Testi gevşetmedim; kararı liderde bırakıyorum (bkz. Açık sorular).

## Değişen dosyalar
- `src/modules/m2/server/actions.ts` — Zod girdi şeması, `INVALID` dönüşü, `needsFigureReview` try içinde, `needsReview` alanı
- `src/modules/m2/server/actions.test.ts` — `draft-error` ve `ungrounded-figures` sahte katmanları, 9 yeni test
- `src/modules/m2/types.ts` — `ConceptDraftErrorCode`'a `INVALID`
- `messages/tr.json`, `messages/en.json` — `partialDraft` metni, `draftErrors.INVALID`
- `src/lib/llm.ts` — `FAKE_FAILURES`, `fakeFailureFor`; yalnız `fakeAiEnabled()` kapısı arkasında
- `tests/e2e/ng-479-partial-draft.spec.ts` — yeni e2e (tenant `generic` şablonu, geçici; afterAll temizler)

## Riskler
- `pnpm test` tam koşumda bir kırmızı test var (yukarıda). Lider gate'i koşmadan önce karar verilmeli; gate da bu testi çalıştırır.
- E2E, paylaşılan `demo-tenant`'a `generic` adında kiracı şablonu ekler. `workers: 1` olduğundan aynı anda çalışan bir spec yok; afterAll siler. Yine de `generic` kullanan diğer e2e'ler (concept-note-ai-draft) bu pencerede etkilenebilir; koşu sırası ile yönetilir.
- `FAKE_FAILURES` üretimde kapalı (`fakeAiEnabled()` dev/test + non-production build gerektirir).
- Worktree `.env` gerçek bir izole DB'ye (`fabrika_test_ng479`, port 5619) işaret ediyor; `.env` gitignore'da, commit edilmedi.

## Açık sorular
1. `api-error-body-guard` kırmızısı: koruma listesine `classifyDraftError` eklenmesi (temizleyici olduğu için) mi, yoksa `KNOWN_ACTION_LEAKS` ile bilinen istisna olarak mı kaydedilmeli? Test gevşetilmeden karar verilmeli; ben seçmedim.
2. PR: "dev'e PR, inceleme ONAY" istendi ama "PUSH ETME" kısıtı var. PR açılmadı; push onayı gelirse açarım.
3. Kart `review`'a alınsın mı? DoD'un "pnpm test yeşil" maddesi karşılanmadığı için bu rapor ONAY değil, KISMİ hükümdür.

## Sonraki adım
- Lider: api-error-body-guard kararını ver; onaylanırsa `pnpm gate` kuyruğa alınsın.
- Benim tarafım: karar gelince guard ayarı + push/PR.
