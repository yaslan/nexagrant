# NG-586 — Fırsat oluşturma modalı: a11y (role=dialog, odak, Esc, odak dönüşü) + modal kısa-ekran taraması

**Ajan:** fe-gnd (Frontend Mühendisi) · **Kart:** TASK-MXUM3RAXMC581 · **Branch:** `task/ng-586-opp-modal-a11y` (base `dev`)
**PLATFORM BEYANI:** Windows 11 host üzerinde; tüm kontroller WSL Ubuntu-24.04 (Linux) içinde koşuldu. macOS üzerinde test edilmedi.

## Hüküm
Kabul kriterleri 1, 2, 4 karşılandı (kanıt aşağıda). Kriter 3 (diğer modallar taraması) not olarak yapıldı; düzeltme bu kartın kapsamında değil. Tam `pnpm gate` bu koşuda çalıştırılmadı (bkz. Riskler).

## Ne yapıldı
1. `board.tsx` fırsat oluşturma modalı, inline `fixed inset-0` overlay yerine native `<dialog>` (repo kalıbı: `KvkkDialog`, `RichTextEditor` ToolDialog) oldu:
   - `role="dialog"`, `aria-modal="true"`, `aria-labelledby="pipeline-create-title"` (başlık `<h2 id>`).
   - Açılışta `showModal()`; odak ilk alana (`createTitleRef`, başlık input'u) gider, kapatma (✕) düğmesine değil.
   - Esc → native `close` → `onClose={closeCreateModal}` `isModalOpen`'ı temizler. Odak, açan öğeye döner (native davranış; e2e ile ölçüldü).
   - Tab tuzağı: Chromium'da `showModal()` Tab'ı diyalog içinde tutmadı (7. Tab'da odak dışarı çıktı; ilk e2e koşusunda kanıtlandı). `handleCreateKeyDown` ile Tab/Shift+Tab sarmalandı.
   - Form içeriği yalnız açıkken DOM'da (`isModalOpen &&`); mevcut spec'ler `toHaveCount(0)` kullandığı için korundu.
   - NG-582 kısa-ekran düzeni (`max-h-[calc(100dvh-2rem)]`, iç scroll) korundu.
   - ✕ düğmesi `type="button"`, `aria-label={t('board.closeCreate')}`; ikon `aria-hidden`.
2. i18n: `board.closeCreate` her iki kataloğa eklendi (`tr`: "Fırsat formunu kapat", `en`: "Close the opportunity form").
3. Yeni e2e `tests/e2e/ng586-opp-modal-a11y.spec.ts` (tr + en, 5 test): klavye ile açma → doldur → Enter ile gönder → DB'de satır; Esc ile kapanma (satır yok), odak dönüşü, yeniden açma; ✕ ile kapanma ve odak dönüşü; 25 Tab'ta diyalog içinde kalma; Shift+Tab sarmalama; `aria-modal` ve ad kontrolü; ekran görüntüsü.
4. Mevcut `ng582-create-modal-short-viewport.spec.ts` değiştirilmeden koştu.

## Kanıt (ham çıktı)
Koşu ortamı: WSL, worktree `/home/aslan/alan/FONBRIDGE-ng586`, izole DB `fabrika_test_ng586` (container `ng586-pg`, port 5586). Paylaşılan `fabrika` DB'si ve 3000 portu kullanılmadı.

```
pnpm db:setup            → DBSETUP_EXIT=0 (111 migrasyon)
pnpm db:generate         → GEN_EXIT=0
pnpm typecheck           → TYPECHECK_EXIT=0
pnpm lint                → LINT_EXIT=0   (değişen dosyalarda 0 uyarı; repo genelinde 10 uyarı, 0 hata, bu dosyalarda değil)
pnpm i18n:check          → I18N_EXIT=0   "both catalogs agree, every key used in src/ resolves, and no file gained hard-coded text."
pnpm exec playwright test tests/e2e/ng586-opp-modal-a11y.spec.ts tests/e2e/ng582-create-modal-short-viewport.spec.ts
                         → 10 passed (24.0s), E2E_EXIT=0
                           (önceki koşu: 8 passed, 2 failed — "Tab #7 stays inside the dialog" tr/en; Tab sarmalama eklenince geçti)
pnpm test (vitest)       → Test Files 831 passed | 4 skipped (835); Tests 11358 passed | 76 skipped (11434); VITEST_EXIT=0
```
Not: Tab sarmalama düzeltmesinden sonra yalnız bir YORUM satırı değişti (kod aynı); lint/typecheck/i18n bu son hâl üzerinde yeniden koşturuldu, e2e ise son kod değişikliği olan Tab sarmalama sonrası koşuldu.

Ekran görüntüsü (sonra, TR): `test-artifacts/NG-586-evidence/tr-dialog-open.png` — diyalog ortada, arka plan kararmış, başlık alanı odakta (halka görünür), "Fırsat formunu kapat" ✕ düğmesi görünür. EN: `test-artifacts/NG-586-evidence/en-dialog-open.png`.
**Önce (before) ekran görüntüsü alınmadı.** Eski inline overlay'in görüntüsü bu koşuda çekilmedi; karşılaştırma yalnız kod farkıyla yapıldı.

## Diğer modallar — kısa ekranda gönder düğmesi (kriter 3, yalnız not)
Yöntem: statik tarama (inner kutuda `max-h`/`overflow` var mı). Canlı 390/768/short-viewport ölçümü YAPILMADI; aşağıdaki "sorun olabilir" satırları doğrulanmadı.

| Modal | Dosya | Durum |
|---|---|---|
| Fırsat oluşturma | pipeline/board.tsx | Tamam (NG-582 max-h + iç scroll; bu kartta dialog'a alındı) |
| Fırsat detay (tam pencere) | pipeline/board.tsx (~1039+) | Kısmen: `max-h-[92vh]` + gövde scroll var; ama `showModal` yok, odak tuzağı yok (bkz. Riskler) |
| Çağrı | calls/page.tsx | Muhtemelen tamam (`max-h-[90vh] overflow-y-auto`) |
| Belgeler | documents/client.tsx | Muhtemelen tamam (`max-h-[85vh] overflow-y-auto`) |
| TTO | tto/client.tsx | Muhtemelen tamam (`max-h-[85vh] overflow-y-auto`) |
| Blog (admin) | admin/blog/client.tsx | Muhtemelen tamam (`max-h-[90vh]`, form scroll) |
| Geri bildirim | FeedbackWidget.tsx | Muhtemelen tamam (`max-h-[92vh] overflow-y-auto`) |
| Kanıt çekmecesi | evidence-client.tsx (drawer) | Muhtemelen tamam (`h-full overflow-y-auto`) |
| KVKK / ortak Modal | expert-prereg/KvkkDialog.tsx, ui/Modal.tsx | Tamam (`max-h-[85vh]`) |
| Onaylar (red/onay/yeni talep) | approvals/client.tsx (~426, 465, 507) | **Sorun olabilir**: iç kutuda `max-h` yok; kısa ekranda gönder düğmesi taşabilir |
| Kanıt (modal) | evidence-client.tsx (~780) | **Sorun olabilir**: `max-w-lg`, `max-h` yok |
| Üye silme (alertdialog) | settings/members/team-list.tsx (~232) | **Sorun olabilir**: kontrol edilmedi |
| Modül ayarları | settings/modules/client.tsx (~686) | **Sorun olabilir**: kontrol edilmedi |
| Gizlilik silme onayı | settings/privacy/client.tsx (~245) | **Sorun olabilir**: kontrol edilmedi |
| Modül kaskad onayı | admin/modules/client.tsx (~228) | **Sorun olabilir**: iç `max-h` yok |
| Blog link/görsel | components/blog/BlogMarkdownEditor.tsx (~392, ~465) | **Sorun olabilir**: `max-h` yok |
| Sepet çekmecesi | CartDrawer.tsx (~341) | Doğrulanmadı |
| Tarih aralığı | m5 DateRangeFilter | Doğrulanmadı |

**Önerilen ayrı kart:** "Kısa ekranda modal gönder düğmesi" — yukarıdaki "Sorun olabilir" satırları için 390×600 ve 768×500 ölçümü + düzeltme. Bu kartta yapılmadı.

## Değişen dosyalar
- `src/app/[locale]/(app)/[workspace]/pipeline/board.tsx` (dialog'a dönüşüm, odak/Esc/Tab, ✕ düğmesi, id/ref)
- `messages/tr.json`, `messages/en.json` (`board.closeCreate`)
- `tests/e2e/ng586-opp-modal-a11y.spec.ts` (yeni)
- `docs/agent-results/NG-586-fe-gnd.md` (bu rapor)

Çalışma ağacındaki 48 `T` (symlink tipi) girdisi ve `.env` (gitignore) bu işe ait değildir; commit'e alınmadı.

## Riskler
- **Tam `pnpm gate` bu koşuda çalıştırılmadı.** Gate, makine-geneli kilit ve tam e2e/DB/alerts zincirini içerir; push'taki pre-push kancası da aynı gate'i koşar. Sonuç push çıktısına göre ayrıca raporlanacak. `--no-verify` kullanılmadı.
- Tab sarmalama elle yazıldı; Firefox/Safari'de native odak davranışı farklı olabilir. Kod her iki durumu da kapsar, ama bu tarayıcılarda e2e yok.
- Fırsat **detay** modalı (tam pencere) için aynı a11y sözleşmesi (odak tuzağı, odak dönüşü, `showModal`) YAPILMADI; kart kapsamı dışı. Ayrı kart önerilir.
- Ekran görüntüsünde "önce" yok.

## Açık sorular
- Detay modalı ve "Sorun olabilir" modalları için ayrı kart açılsın mı? (öneri: evet, iki kart)

## Sonraki adım
1. Push ve PR (base `dev`, birleştirme yok); pre-push gate sonucunu bu rapora ekle.
2. Kart durumu `review`.
3. Ayrı kartlar: detay modalı a11y; kısa ekran modal taraması.
