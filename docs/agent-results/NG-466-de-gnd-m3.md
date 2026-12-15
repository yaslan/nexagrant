# NG-466 · madde 3 · de-gnd · sonuç raporu

## Hüküm

**BLOKE — PR açılmadı, pre-push gate'i bu worktree için kanıtlanmadı.** Kod değişikliği (Ö1 ve Ö3) tamam ve yerel testlerle doğrulandı; ancak push/gate adımı yanlış worktree'de koştu ve uzak repoda benim dalım yerine başka bir dal oluştu. Ayrıntı aşağıda.

## Ne yapıldı

- **Ö1 (kısmi taslak):** `generateConceptNoteDraft` bölüm bazlı üretimde ilk başarısızlıkta durur. İlk bölüm başarısızsa `ok:false` döner ve kayıt yapılmaz. Sonraki bir bölümde başarısızlık olursa, yazılan bölümler `ok:true` ile kaydedilir; yazılamayan bölümler `missingSections`, neden `partialReason` (ör. `INSUFFICIENT_CREDITS`) ile bildirilir. Editör bunu uyarı bandında gösterir (`ConceptNote.editor.partialDraft` + `draftErrors.*`, TR ve EN).
- **Ö3 (boş taslak):** Model hiçbir bölüm için metin döndürmezse `EMPTY_DRAFT` ile kayıt yapılmaz. Yeni kayıt oluşturulurken tüm bölümler boşsa `saveConceptNote` `{ok:false, code:'EMPTY'}` döner. Güncelleme yolu değiştirilmedi.
- Kredi formülüne ve `src/lib/llm.ts`'e dokunulmadı (CLAUDE.md kural 5).

## Commit

- Yerel commit: `f275e897` — `fix(m2): keep partial concept-note sections and block empty drafts (NG-466)` (dal `task/ng-466-m3`, taban `36129ac4`).
- Değişen dosyalar: `messages/en.json`, `messages/tr.json`, `src/modules/m2/server/actions.ts`, `actions.test.ts`, `draft-text.ts` (yeni), `src/modules/m2/types.ts`, `src/modules/m2/ui/ConceptNoteEditor.tsx`, `tests/concept-note-editor-notice.test.tsx`, `tests/concept-note-partial-draft.test.ts` (yeni).
- Bu commit'in uzak repoda **yok**.

## PR

- **Yok.** Gerekçe aşağıda.

## Kanıt (ham özet)

Hedefli testler (WSL, `npx vitest run`):
```
 Test Files  3 passed (3)
      Tests  75 passed (75)
```
(`tests/concept-note-editor-notice.test.tsx`, `src/modules/m2/server/actions.test.ts`, `tests/concept-note-partial-draft.test.ts`)

Ö1/Ö3 birim testleri (`tests/concept-note-partial-draft.test.ts`, 10 test) önce kırmızı yazıldı, sonra yeşile getirildi. Editör uyarı testi (`partial draft is an alert…`) yazıldı ve uygulamayla birlikte yeşil; kırmızı-önce adımı bu test için yapılmadı.

Tam paket (WSL, `npx vitest run`):
```
 Test Files  2 failed | 621 passed | 101 skipped (724)
      Tests  10 failed | 8688 passed | 1632 skipped (10333)
```
Başarısız 10 test, ikisi ortam kaynaklı:
- `tests/api/cagrilar-cache.test.ts` (9 test): `MissingDatabaseUrlError: DATABASE_URL is not set` — worktree'de bu testin beklediği DB ortamı yok. M2 ile ilgisi yok.
- `tests/core-bare-guard.test.ts` (1 test): linked-worktree commit kontrolü; bu worktree'nin git yapılandırması ortama bağlı. M2 ile ilgisi yok.

Not: `npx vitest run` çıkış kodu 0 döndürdü, ama yukarıdaki 10 başarısızlık var; çıkış kodu güvenilir sayılmamalı. Bu 10 testin `origin/dev` üzerinde de başarısız olup olmadığı **doğrulanmadı**.

Statik kontroller (WSL):
- `pnpm lint` → exit 0
- `pnpm typecheck` → exit 0
- `pnpm i18n:check` → exit 0

## Push / gate — neden blokeli

1. `git push -u origin task/ng-466-m3` çalıştırıldı (`E2E_PORT=3466`, arka plan). Pre-push hook gate'i başlattı, ama gate **başka bir dizinde** koştu: `/home/aslan/alan/FONBRIDGE-ng466` ve `fabrika_test_ng466` DB'si. Benim worktree'm (`FONBRIDGE-ng466-m3`, izole DB `ng466m3` @ 55478) kullanılmadı.
2. Gate kilidi bekledi (~38 dk) ve sonra e2e portu `37126` ile koştu. Log'da `WARNING rls:verify … skipped` satırı var; gate'in sonucu log'da henüz görünmüyor — bu nedenle gate **geçti** diye raporlanamaz.
3. Push çıktısı: `* [new branch] task/ng-466 -> task/ng-466`, çıkış kodu 0. Uzak repoda `task/ng-466` **şimdi `abca8316` üzerinde** (`test(expert): catch aliased withTenant…`); bu commit benim `f275e897` commit'im değil. `task/ng-466-m3` uzakta yok.
4. Sonuç: benim dalım uzağa gitmedi; `task/ng-466` adlı, benim olmayan bir dal bu push sırasında oluşmuş görünüyor. Bunu düzeltmek (uzak dalı silmek ya da yeniden adlandırmak) uzak repoda geri alınamaz bir işlem olduğu için **yapmadım**; onay bekliyor.
5. `m2` worktree'sine (`fb-ng466-m2`, `task/ng-466-m2`) ve süren m2 push'una dokunulmadı.

Kök neden tahmini (doğrulanmadı): worktree'nin `.git` dosyası UNC yolu gösteriyordu; WSL'de `gitdir`'ini yerel yola çevirdim. Hook'un `git rev-parse` / `.env` çözümü bu nedenle başka bir worktree'yi seçmiş olabilir. Bu, hook'un koduna bakılarak doğrulanmalı.

Ek ortam notları:
- Worktree Windows tarafında oluşturulmuş; takipli `scripts/*.sh` ve `githooks/*` dosyalarında çalıştırma biti yoktu. `db:setup` bu yüzden 5. adımda düştü. `chmod +x` ile düzeltildi (git modu `100755`, commit'e etkisi yok).
- `githooks/pre-commit` ilk commit'te "ignored because it's not set as executable" dedi; sonradan düzeltildi.

## Değişen dosyalar (worktree dışına çıkış yok)

- Commit `f275e897` (yukarıdaki 9 dosya).
- Yerel, commit'e girmeyen: `.git` (worktree gitdir yolu), `.env` (izole DB), `chmod +x` (scripts/githooks).

## Riskler

- Uzak `task/ng-466` dalı, benim olmayan `abca8316` commit'ine işaret ediyor. Birisi bu dalı kullanıyorsa karışıklık çıkabilir. Silme/yeniden adlandırma onay gerektiriyor.
- Gate kanıtı yok; PR açıldığında bu, CI/gate'e güvenilerek yapılamaz.
- 10 başarısız test (ortam) `origin/dev`'de de başarısız olabilir; doğrulanmadı.

## Açık sorular

1. Uzak `task/ng-466` dalı (`abca8316`) silinsin mi, yeniden adlandırılsın mı, yoksa başka bir ajana mı ait? (Benim push'um oluşturdu.)
2. Gate'in `/home/aslan/alan/FONBRIDGE-ng466` yerine benim worktree'mde koşması için hook'un hangi çevre değişkenini/yolu kullandığı nedir? Bu hook değişikliği ayrı bir iş olarak mı açılmalı?
3. Rapor yolu: lider `docs/agent-results/NG-466-de-gnd-m3.md` dedi; kanıt bloğu `D:\agentdesk/docs/agent-results/…` diyor. Bu rapor repo yoluna yazıldı.

## Sonraki adım

1. Lider onayı: uzak `task/ng-466` dalının akıbeti.
2. Hook'un worktree çözümü düzeltilip `task/ng-466-m3` tekrar push edilecek (`E2E_PORT` boş port, `setsid nohup`), gate kanıtı (`pnpm gate` çıktısı, `✅`/`❌` satırları) alınacak, sonra PR (base `dev`, başlık `fix(m2): keep partial concept-note sections and block empty drafts (NG-466)`, birleştirilmeyecek).
3. 10 başarısız testin `origin/dev`'de de başarısız olup olmadığı kontrol edilecek.

DONE değil: PR ve gate kanıtı olmadan görev tamamlanmış sayılmaz.
