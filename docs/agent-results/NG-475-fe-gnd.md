# NG-475 — Fırsat notu: üye listesi yüklenene kadar "Ekle" pasif (fe-gnd)

- Kart: TASK-MXDHGK2OMLYKA (NG-475) · Proje: nexagrant · Sprint: SPRINT-NEXAGRANT-P0
- Dal: `task/ng-475` (taban `origin/dev` = `166b5735`, PR #547 birleşik)
- Worktree: `//wsl.localhost/Ubuntu-24.04/home/aslan/alan/FONBRIDGE-ng475`
- Commit: `git log --oneline -1 task/ng-475` (aşağıdaki commit mesajına bakın)
- Push: **yapılmadı** (lider push sırasında kullanacak). Komut: `git push -u origin task/ng-475`

## Ne yapıldı

1. `src/app/[locale]/(app)/[workspace]/pipeline/board.tsx`: iki "Ekle" düğmesine (kart içi ve modal) `disabled={!currentMember || !cardNoteInput.text.trim()}` eklendi. `currentMember` mount sonrası `getOpportunityFormMembers()` ile yüklendiği için, yüklenene kadar düğme pasif. Yazar satırı zaten "Yükleniyor…" gösteriyor.
2. `handleAddNote` içindeki `membersNotLoaded` toast'u savunma olarak yerinde kaldı (Enter tuşu yolu için).
3. i18n anahtarı eklenmedi: mevcut `board.membersLoading` ("Yükleniyor…" / "Yükleniyor…") yeterli.
4. Yeni e2e: `tests/e2e/pipeline-note-add-gated.spec.ts`. Mount'taki Server Action POST'ları (`next-action`) tarayıcıda bekletilir; kart ve modal için düğmenin pasif kaldığı, üye yanıtı gelince aktifleştiği ve notun gerçekten eklendiği doğrulanır.

## Kanıt (ham çıktı)

### Fail (düzeltme yokken, `origin/dev` sürümü `board.tsx`)
```
  ✘  1 [chromium] › tests/e2e/pipeline-note-add-gated.spec.ts:111:5 › the note button is passive until the member list loads, on the card and in the modal (12.6s)
    Error: expect(locator).toBeDisabled() failed
    Expected: disabled
    Received: enabled
  > 138 |     await expect(cardAdd).toBeDisabled();
  1 failed
```
(Not: bu koşuda `pnpm exec` sarmalayıcısı `exit=0` döndürdü; başarı/başarısızlık log'daki `1 failed` satırıyla belirlendi. Pre-push kancası için bu tuzak not edildi.)

### Pass (düzeltmeli kod)
```
  ✓  1 [chromium] › tests/e2e/pipeline-note-add-gated.spec.ts:111:5 › the note button is passive until the member list loads, on the card and in the modal (3.5s)
  1 passed (8.1s)
```

### İlgili mevcut e2e regresyonu (düzeltmeli kod)
```
  ✓  pipeline-note-author.spec.ts:108  a note is written under the signed-in user and the draft is cleared
  ✓  pipeline-note-author.spec.ts:163  the author label names the signed-in user when another member owns the opportunity
  ✓  pipeline-note-persist.spec.ts:108 a posted note, its author and the count are still there after a reload
  ✓  pipeline-note-persist.spec.ts:139 the first note typed into the create form is the card note after a reload
  ✓  pipeline-note-persist.spec.ts:166 a note the server cannot save shows an error, never the success toast
  6 passed (17.3s)
```

### Statik kontroller (düzeltmeli kod)
- `pnpm run lint` → exit 0 (eslint, tüm depo)
- `pnpm run typecheck` (`tsc --noEmit`) → exit 0
- `pnpm run i18n:check` → exit 0 ("i18n check passed: both catalogs agree, every key used in src/ resolves, and no file gained hard-coded text.")

### Görsel kanıt (önce / sonra)
- `docs/agent-results/NG-475-screenshots/01-before-card-add-enabled-while-loading.png`: düzeltme yok; üye yüklenirken ("Yükleniyor…") "Ekle" aktif, tıklanabilir.
- `docs/agent-results/NG-475-screenshots/02-after-card-add-disabled-until-members.png`: düzeltmeli; üye yüklenirken "Ekle" soluk, pasif.
- `docs/agent-results/NG-475-screenshots/03-after-modal-add-enabled.png`: üye geldikten sonra modalde "Ekle" aktif.

## Değişen dosyalar

- `src/app/[locale]/(app)/[workspace]/pipeline/board.tsx` (+4 / −2)
- `tests/e2e/pipeline-note-add-gated.spec.ts` (yeni)
- `docs/agent-results/NG-475-fe-gnd.md` (bu dosya; repo kopyası)
- `docs/agent-results/NG-475-screenshots/*.png` (3 kare)

Çalışma ağacında başka dosya değişmedi. `test-artifacts/`, `test-results/`, `.env` git dışı (çalışma sırasında oluştu, commit'e girmedi).

## Platform beyanı

- Koşulan platform: **web** — Windows 11 ana makine + WSL2 Ubuntu 24.04 içinde Node 26 / pnpm 11.25.0 / Playwright Chromium (Linux). Dev sunucu `E2E_PORT=3610`, izole DB `127.0.0.1:5599/ng475` (pgvector/pg16, `ng475-pg` konteyneri).
- mac: **koşulamadı** (bu ortamda mac yok). Kod yolu platforma bağlı değil: düğme `disabled` ve state koşulu React tarafında; platform farkı beklenmiyor.

## Riskler

1. **Düğme yükleme hatasında kalıcı pasif kalır.** `getOpportunityFormMembers` `success:false` dönerse `currentMember` hiç set edilmez; düğme sessizce pasif kalır ve kullanıcıya hata metni gösterilmez. "Yüklenene kadar pasif" isteğine uygun, ama yükleme hatası için ayrı bir ipucu yok. Kapsam dışı bırakıldı; takip önerilir.
2. **Mevcut yan etki (kapsam dışı, değiştirilmedi):** Kart içindeki "Ekle" tıklaması, kartın `onClick`'ine (board.tsx ~639-641) kabarcıklanır ve tam modalı açar. e2e bunu hesaba katacak şekilde yazıldı. Düzeltme için `handleAddNote` çağrısında `e.stopPropagation()` olası; ayrı bir kart açılabilir.
3. Erişilebilirlik: native `disabled` kullanıldı (ekran okuyucular pasifliği bildirir); pasiflik nedenini anlatan `aria-describedby` eklenmedi — "Yükleniyor…" yazar satırı zaten görünür.
4. Yerel gate tam çalıştırılmadı: `pnpm gate` (rls:check, rls:verify, alerts:check, db:rls-role vb.) bu iş kapsamında koşulmadı; push öncesi lider tarafında kanca çalışacak.

## Ortam notları (lider için)

- Ana checkout `.env` dosyası bu ajan için okuma/yazma engelli (deny kuralı); worktree `.env`'i oluşturulmadı. Veritabanı ayarı için `db:setup` kendi `.env`'ini (yalnız `DATABASE_URL_RLS_TEST` eklenmiş) üretti; e2e `DATABASE_URL` ortam değişkeniyle, `AUTH_SECRET` config'ten geldi.
- Windows pnpm, WSL UNC yolunda EPERM verdi (symlink/rename); kurulum WSL içinde yapıldı.
- `core.filemode=false` nedeniyle WSL kopyasında `scripts/*.sh` çalıştırılamadı; index modu (100755) ile uyumlu olacak şekilde `chmod +x` uygulandı (git durumu değişmedi).
- Konteyner `ng475-pg` çalışır halde bırakıldı (lider push sırasında kullanacak). İş bitince `docker rm -f ng475-pg`.

## Açık sorular

- Yükleme hatası için kullanıcıya gösterilecek bir durum (ör. "Üye listesi yüklenemedi") istenir mi? Şu an sessiz pasiflik var.
- Kart "Ekle" tıklamasının modal açmasını (risk 2) düzeltme ayrı kart olarak mı açılsın?

## Sonraki adım

1. Lider: `git push -u origin task/ng-475` (pre-push gate tam koşar).
2. Kart review'a alınabilir (DoD: düğme pasif kart+modal ✔, e2e fail→pass ✔, lint+typecheck+i18n ✔, platform beyanı ✔).

## DoD işaretleri

- [x] Düğme yüklenene kadar pasif (kart + modal) — e2e ile kanıtlı
- [x] e2e fail→pass ham çıktı — yukarıda
- [x] lint + typecheck + i18n:check temiz
- [x] Platform beyanı: web (Windows + WSL2 Linux; mac koşulamadı)
