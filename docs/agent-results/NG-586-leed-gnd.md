# NG-586 — gate sonucu eki (leed-gnd)

**Platform:** Windows 11 ana makine + WSL2 Ubuntu-24.04 (Linux). macOS üzerinde test edilmedi.
**Hüküm:** ONAY — son head `b6c92816` için tam gate yeşil; PR #649 dev'e birleşti.

`NG-586-fe-gnd.md` satır 7 ve 76'da "tam `pnpm gate` bu koşuda çalıştırılmadı" yazıyor. Bu, raporun ilk koşusu için doğruydu. Kanıt dosyaları bir kez yazıldığı için o dosya değiştirilmedi; güncel durum bu ektedir.

## Kanıt

- Son head `b6c92816`: push sırasında pre-push kancası tam `pnpm gate`'i koştu. Sonuç yeşil, e2e 866 passed. `--no-verify` kullanılmadı.
- PR #649 CI (head `b6c92816`): lighthouse-a11y, build-and-test, i18n-audit, cordis-worker, e2e (1)–(4), e2e (heavy), e2e-gate — tümü SUCCESS.
- crw-gnd delta incelemesi: kodda engel yok (`NG-586-crw-gnd.md`).
- Birleştirme: `gh pr merge 649 --squash --match-head-commit b6c92816…` → dev `fe02e927` (patron onayıyla).
