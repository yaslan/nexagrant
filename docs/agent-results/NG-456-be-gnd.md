# NG-456 — Konsept Notu "YZ ile Taslak Üret" hatası (be-gnd)

**HÜKÜM: TAMAM (PR açıldı, merge bekliyor: patron onayı).** PR: https://github.com/yaslan/nexagrant/pull/531 (task/ng-456 → dev). PR CI: §6.

Kart: TASK-MXC1TPJYAVGSK (P0 #3). Platform beyanı: **web**. Doğrulama Linux'ta yapıldı (WSL2 Ubuntu 24.04) ve headless Chromium kullanıldı; macOS ve Windows tarayıcılarında koşulmadı.

## 1. Kök neden
- `generateConceptNoteDraft` hata durumunda dönüş yapmak yerine hata fırlatıyordu. Next 15 üretim derlemesinde, fırlatılan bir server action hatası istemcide "Minified React error #441" olarak görünür.
- Canlıda (NG-453 bulgusu) `ANTHROPIC_API_KEY` dolu, `OPENAI_API_KEY` boş. Her taslak isteği modele gitmeden önce `retrieveChunks → embedText` adımında "OPENAI_API_KEY not set" hatasıyla düşüyordu. m2 action'ında try/catch yoktu. Canlı log: 2026-12-06T15:50:47Z, digest 1217777615.

## 2. Değişiklik
- **Tipli sonuç:** `generateConceptNoteDraft` artık `{ok:true, sections}` ya da `{ok:false, code}` döner. Kodlar: `AI_NOT_CONFIGURED`, `INSUFFICIENT_CREDITS`, `PLAN_LIMIT`, `RETRIEVAL_FAILED`, `NOT_FOUND`, `INVALID_SECTION`, `UNKNOWN`.
  - Editör kodu tr/en metne çevirir. Ham hata yalnız sunucu logunda kalır.
  - `classifyDraftError` yalnız literal kod döndürür. `tests/api/action-leak-scan.ts` dosyasında SANITISERS listesine eklendi; çıktısı kendi testinde sabitlendi.
- **Embedding anahtarı yoksa RAG'sız taslak:** Bu be-gnd kararıdır ve geri alınabilir. Taslak, fırsat ve konu verisinden arka plan araması olmadan üretilir; uydurma bağlam eklenmez.
  - Bu karar olmasaydı canlıda düğme, OpenAI anahtarı eklenene kadar hep hata verirdi.
- **Geçersiz şablon bölümü:** Model çağrısından önce `firstInvalidSectionKey` ile yakalanır ve `INVALID_SECTION` döner.
- **Kaydet her zaman görünür:** `saveConceptNote` not yoksa yenisini oluşturur, varsa günceller. İşlem tenant kapsamlıdır ve zod sınırları vardır: en çok 50 anahtar, anahtar ≤64 karakter, değer ≤100k. Editöre fırsata dönüş bağlantısı eklendi.
- **LLM katmanı:** `src/lib/llm.ts` dosyasına `embeddingConfigured()` ve 3 adet E2E_FAKE_AI cevabı eklendi.
  - İkinci adaptör açılmadı.
  - AiUsageLog ve kredi mantığına dokunulmadı.
  - Prompt metni değişmedi; snapshot'lar aynı.

## 3. Kanıt (`docs/agent-results/NG-456-evidence/`)
- **Önce kırmızı:** `unit-red-before.txt` eski action üzerinde 27 test başarısız. `e2e-red-before.txt` Kaydet düğmesi olmadığı için başarısız.
- **Sonra yeşil:**
  - `00-no-key-turkish-error.png`: üretim derlemesi, anahtarsız ortam. Türkçe mesaj görünüyor, not oluşmuyor.
  - `01-draft-three-sections.png`: 3 bölüm editöre yazıldı; Kaydet ve dönüş bağlantısı görünür.
  - `02-concept-note-list.png`: kaydedilen not /konsept-notlar listesinde.
- **Yerel kontroller:** lint, typecheck ve i18n:check exit 0. vitest: 702 dosya / 10049 test geçti, 76 test atlandı.
- **Pre-push tam gate yeşil:** e2e 782 geçti, 33.7 dk. Push 2026-12-07 00:14 (+03).

## 4. Değişen dosyalar
- **m2 modülü:** `src/modules/m2/server/{actions,draft-error,templates}.ts`, `src/modules/m2/types.ts`, `src/modules/m2/ui/ConceptNoteEditor.tsx`.
- **Sayfa:** `src/app/.../opportunities/[id]/m2/page.tsx`.
- **LLM ve çeviriler:** `src/lib/llm.ts`, `messages/{tr,en}.json`.
- **Testler:**
  - `src/modules/m2/server/{actions,draft-error}.test.ts`
  - `tests/concept-note-editor-notice.test.tsx`
  - `tests/concept-template-tenant-scope.live.test.ts`
  - `tests/e2e/concept-note-ai-draft.spec.ts`
  - `tests/{prompt-snapshots,ai-instruction-data-separation}.test.ts` (yalnız mock)
  - `tests/api/action-leak-scan.ts` (SANITISERS kaydı)

Pano, çağrı ve konsorsiyum dosyalarına dokunulmadı.

## 5. Riskler ve açık kararlar
- **RAG'sız taslak bağlamsızdır.** Kalite, belge araması olan taslaktan düşüktür.
- **Canlıya `OPENAI_API_KEY` eklemek patron kararıdır.** Hiçbir ortam değişkenine dokunulmadı; canlıya deploy yapılmadı, üretim DB'ye yazılmadı.
- **Kararın geri alınması:** Anahtar eklenmeden RAG'sız taslak istenmezse `embeddingConfigured()` dalı `AI_NOT_CONFIGURED` dönecek şekilde değiştirilebilir. Tek satırlık bir değişiklik.

## 6. PR CI durumu
PR #531, run 47702684068: **10/10 yeşil.** build-and-test 8m50s, cordis-worker, e2e (1)–(4), e2e (heavy), e2e-gate, i18n-audit, lighthouse-a11y. Durum mergeable; birleştirme patron onayında.

## 7. Temizlik
- `ng456-pg` konteyneri silindi; yardımcı betikler ağaçtan kaldırıldı.
- Worktree `/home/aslan/alan/.agentspace/worktrees/nexagrant/be-gnd-ng456` **PR birleşince silinecek**.
- Süreç notu: push ilk denemede WSL yeniden başlayınca öldü. İkinci denemede wsl oturumu kapanınca SIGHUP aldı. Üçüncü deneme `setsid` ile yapıldı ve yeşil bitti.
