---
tip: hata
hüküm: Kısmen bitti: B1 (bağlamsız uydurma yasağı) ve Ö2 (güncelleme yolunda şablon süzmesi) kodlandı ve birim/snapshot testleriyle doğrulandı; push kapısı ve gerçek tarayıcı doğrulaması bu raporda henüz koşulmadı.
platform: web — doğrulama Linux (WSL Ubuntu-24.04) üzerinde vitest/eslint/tsc ile; tarayıcı doğrulaması koşulmadı.
kod: NG-456-B1
---

# NG-456 · B1 + Ö2 (konsept notu: bağlamsız uydurma ve güncelleme süzmesi)

**Kod commit'i:** `cba34f87` (dal `task/ng-456`, üstünde önceki rapor commit'i `2c9651dc`).
**Kapsam dışı (kasıtlı):** Ö1 (kısmi başarısızlıkta ücret), Ö3 — bkz. "Riskler / takip".

## Ne yapıldı

1. **B1 — bağlamsız taslakta uydurma yasağı.**
   - `src/lib/ai/prompts/m2/concept-note-section.en.ts` talimatına şu kural eklendi: `background_context` boş ya da kullanılabilir metin içermiyorsa hiçbir sayı, ortak/kuruluş adı, hibe tutarı, yüzde veya kanıt iddiası yazılmaz; yerine `[YER TUTUCU]` yazılır.
   - Metin değişikliği davranış değişikliği olduğu için `tests/__snapshots__/prompt-snapshots.test.ts.snap` bilerek güncellendi (`vitest -u`, yalnızca `prompt-snapshots` dosyası). Snapshot diff'i tek satır: eklenen talimat.
   - Yeni birim testi `tests/m2-concept-note-ungrounded-prompt.test.ts`: boş bağlamda sistem mesajı talimatı içerir; bağlam doluyken de talimat yer alır; bağlam metni yalnız kullanıcı mesajında, talimatta değildir.
   - UI: `generateConceptNoteDraft` artık `grounded: boolean` döner (en az bir bölüm için RAG bağlamı bulundu mu). Editör `grounded: false` ise başarı bandında "Taslak oluşturuldu, ancak arka plan belgesi yoktu: rakamları, ortak adlarını ve tutarları kaynaklarla doğrulayın…" uyarısını gösterir. Metinler `messages/tr.json` ve `messages/en.json` içinde `ConceptNote.editor.generatedUngrounded` anahtarında (iki dil de eklendi).
   - Tip: `src/modules/m2/types.ts` → `ConceptDraftResult` başarı varyantına `grounded: boolean`.

2. **Ö2 — `saveConceptNote` güncelleme yolunda şablon süzmesi.**
   - Güncelleme artık notun `templateId`'sini okuyup `findAccessibleTemplate` ile şablonu alıyor; içerik `sectionContentFor(schema, content)` ile süzülüyor (şablonda olmayan anahtarlar düşer, eksikler boş string olur). Oluşturma yolu da aynı yardımcıyı kullanıyor.
   - Not bulunamazsa ya da şablon bu kiracıya erişilemezse `NOT_FOUND` döner (oluşturma yolundaki davranışla aynı).

3. **Kapsam dışı bırakılanlar:** Ö1 ve Ö3 bu PR'a alınmadı.

## Kanıt (ham çıktı)

Hedefli vitest koşusu (son durum):

```
Test Files  9 passed (9)
     Tests  194 passed (194)
```

Koşulan dosyalar: `src/modules/m2` (tüm M2 birimleri), `tests/m2-concept-note-ungrounded-prompt.test.ts`, `tests/concept-note-section-draft-word-limit.test.ts`, `tests/concept-note-editor-notice.test.tsx`, `tests/concept-note-editor-sections.test.ts`, `tests/prompt-snapshots.test.ts`, `tests/ai-instruction-data-separation.test.ts`.

Düzeltme öncesi kırmızı durum (kanıt, düzeltmeden önce koşuldu): 4 test kırmızıydı — 2× `grounded` alanı eksik beklenti (`actions.test.ts`), 1× editör başarı bandı (`concept-note-editor-notice.test.tsx`), 1× prompt snapshot (yeni talimat). Hepsi beklenen değişiklikler; beklentiler koda göre güncellendi, testler gevşetilmedi.

Lint ve tip denetimi:
- `npx eslint` (M2 + prompt + değişen testler): çıktı yok, temiz.
- `npx tsc --noEmit -p tsconfig.json`: çıktı yok, temiz.

Commit öncesi yerel kapı: `✓ Kapı temiz (staged kapsamı).` (eslint + tsc staged dosyalar).

**Henüz koşulmadı:** tam `pnpm gate` (pre-push), CI, gerçek tarayıcıda sahte-LLM e2e (üç bölüm dolu → kaydet → listede), anahtarsız ortamda ekran görüntüsü. Bu adımlar push sonrası ayrıca koşulacak ve bu rapor güncellenecek.

## Kapı (pre-push) koşuları

- **Koşu 1 — KIRMIZI.** Birim testleri 10054/10054 geçti. Tek e2e kırmızısı benim değişikliğimden: `tests/e2e/concept-note-ai-draft.spec.ts:92` eski başarı metnini bekliyordu; e2e fikstüründe belge bağlamı olmadığı için yeni "arka plan belgesi yoktu" uyarısı çıkıyordu. Beklenti yeni davranışa göre güncellendi (testi gevşetme değil; bağlamsız taslağın doğru uyarısı).
- **Koşu 1 — ilgisiz flaky:** `tests/agency-invite.live.test.ts:331` ("lock timeout" bekleniyordu, boş geldi). Aynı dosya tek başına koşulduğunda 18/18 geçti; paralel gate yükünde zamanlamaya bağlı. M2 ile ilgisi yok; kapsam dışı bırakıldı.
- **Koşu 2:** yapılıyor — bu commit'in ardından yeniden push; sonucu takip eden mesajda raporlanır.

Yerel ek kanıt (düzeltme sonrası): `vitest run src/modules/m2 tests/m2-concept-note-ungrounded-prompt.test.ts tests/concept-note-editor-notice.test.tsx tests/prompt-snapshots.test.ts` → `Test Files 6 passed (6), Tests 112 passed (112)`; eslint (M2 + e2e spec) çıkış 0.

## Değişen dosyalar

- `src/lib/ai/prompts/m2/concept-note-section.en.ts`
- `src/modules/m2/server/actions.ts`
- `src/modules/m2/server/actions.test.ts`
- `src/modules/m2/types.ts`
- `src/modules/m2/ui/ConceptNoteEditor.tsx`
- `messages/tr.json`, `messages/en.json`
- `tests/__snapshots__/prompt-snapshots.test.ts.snap`
- `tests/concept-note-editor-notice.test.tsx`
- `tests/m2-concept-note-ungrounded-prompt.test.ts` (yeni)

## Riskler

- **Ö1 takip önerisi (bu PR'da yok):** Taslak kısmen başarısız olursa (ör. üçüncü bölümde hata), ilk iki bölümün kredisi zaten harcanmış olabilir. Önerilen takip: başarısız bölümlerde kredi/kayıt davranışını ayrı bir işte netleştirmek.
- **Ö3 takip önerisi (bu PR'da yok):** Brief'te açıklanmamış; tanımı netleşince ayrı kart açılmalı.
- `grounded` yalnızca RAG bağlamı bulunup bulunmadığına bakıyor. RAG arama anahtarı yoksa (`embeddingConfigured()` false) `grounded` false döner ve uyarı çıkar; bu, anahtarsız canlıda kullanıcıya her taslakta uyarı gösterilmesi anlamına gelir. Bu bilinçli bir seçim: anahtarsız ortamda rakamlar gerçekten kaynaksızdır.
- Snapshot güncellemesi davranış değişikliğidir; CLAUDE.md kural 5 gereği bilinçli yapıldı.

## Açık sorular

Yok. Canlı anahtar eklenmeyecek (patron kararı, brief'e göre); anahtarsız taslak aramasız kalıyor.

## Sonraki adım

1. Rapor commit'i + tek push (`setsid` ile, pre-push kapısı bekletilerek, `--no-verify` yok).
2. Push kapısı yeşilse gerçek tarayıcı doğrulaması (anahtarsız Türkçe uyarı ekran görüntüsü; sahte LLM ile üç bölüm + kayıt + liste) ve bu raporun hükmünü "Bitti" olarak güncelleme.
3. Push kapısı kırmızıysa kırmızı kanıt bu rapora yazılır ve hüküm "Başarısız" olur.
