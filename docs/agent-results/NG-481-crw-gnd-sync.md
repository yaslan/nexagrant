# NG-481#sync — PR #589 birleştirme hazırlığı (kısmi)

**Kart:** TASK-MXDKIWJCKXDG8 (NG-481) · **PR:** https://github.com/yaslan/nexagrant/pull/589 · **Dal:** `task/ng-481-v2` → `dev`
**Platform:** Linux (WSL Ubuntu-24.04). Lint ve typecheck WSL içinde koşturuldu. Windows tarafında pnpm kurulumu başarısız oldu (aşağıda).

## Hüküm

**KISMİ — bloke eden var.** Senkron (merge) ve range-diff kanıtı tamam. Gate, izole DB üzerinde koşulmadı ve push yapılmadı, çünkü gate ve pre-push kancası worktree'nin `.env` dosyasını kullanır ve bu dosyanın okunması bu oturumda deny kuralıyla engelli. PR CI'ı hâlâ eski head (`dbcd7297`) üzerinde; yeni head push edilmediği için yeşil/kırmızı doğrulaması yapılmadı.

## Ne yapıldı

1. **Senkron (merge, rebase değil).** `task/ng-481-v2` (`dbcd7297`) `origin/dev`'e (`1259ff55` → `ae9155f7`) merge edildi. Dev'e gelen 3 commit: `3186f6be` (#584, NG-524), `1259ff55` (#587, NG-504/NG-522), `ae9155f7` (#580, NG-510). Merge çakışmasızdı. Merge için rebase yerine merge seçildi: 6 commit SHA'sı değişmedi, force-push gerekmedi.
2. **range-diff kanıtı** (aşağıda) ve patch-id karşılaştırması: 6 commit'in tamamı `=` (içerik aynı).
3. **Lint + typecheck (WSL):** temiz. Bkz. "Kanıt" bölümü.
4. **PR başlığı güncellendi** (BİRLEŞTİRME YAPILMADI).

## Yeni head SHA

- Yerel merge commit (push EDİLMEDİ): `527c22eccadbb57364683a5576abd8dcd842f0ca`
- PR'daki şu anki head (değişmedi): `dbcd72976536dd47344aae1c3c04eb8a2e9f995d`

## range-diff ham çıktısı

Komut: `git range-diff f1aec52793a2559d766f99b73c19ea66ac8eea66..dbcd72976536dd47344aae1c3c04eb8a2e9f995d origin/dev..HEAD`
(`f1aec527` eski taban; `origin/dev..HEAD` yeni taban + 6 commit + merge commit. Merge commit range-diff'te eşleşmez, yalnız 6 commit listelenir.)

```
1:  257f2587 = 1:  257f2587 fix(pipeline): keep note Add button passive until members load (NG-475)
2:  f03e72be = 2:  f03e72be fix(pipeline): show a members-load error instead of a stuck Add button (NG-475)
3:  05938865 = 3:  05938865 fix(pipeline): catch board mount-time action failures; own text for a missing member row (NG-480, NG-481)
4:  5ee91a1e = 4:  5ee91a1e fix(pipeline): name the member-load failure in the create form's owner picker (NG-480)
5:  d04dcd5e = 5:  d04dcd5e test(e2e): re-enable bell-failure consortium-click spec (NG-481)
6:  dbcd7297 = 6:  dbcd7297 test(e2e): give each locale its own page in the no-member spec (NG-481)
```

Patch-id karşılaştırması: eski 6 commit ile yeni 6 commit'in patch-id'leri birebir aynı (`PATCH-IDS IDENTICAL`).

**Çakışma:** yok (merge otomatik birleşti). Merge commit'i 33 dosya, +1595 / −111 satır getirdi; bunların hepsi dev'den gelen değişiklik.

## Gate özeti

**Koşulmadı.** Sebep: worktree'nin `.env` dosyası gate'in DB ayarını taşıyor; bu dosyayı okumam deny kuralıyla engellendi. Körlemesine üzerine yazmak (`cp .env.example .env`) mevcut ayarları ve sırları silebileceği için yapılmadı. İzole konteyner (`ng481sync-pg`, 5540) henüz başlatılmadı. Lider karar verip `.env` erişimini açarsa ya da gate'i kendisi koşarsa ilerlenir.

Koşulan kapılar (WSL, izole DB gerektirmeyen):

- `pnpm lint` → exit 0
- `pnpm typecheck` → exit 0 (`tsc --noEmit`)

## Kanıt (ham çıktı)

```
$ pnpm lint        → exit=0   ($ eslint)
$ pnpm typecheck   → exit=0   ($ tsc --noEmit)
```

Windows tarafında `pnpm install --frozen-lockfile` iki kez düştü (`ERR_PNPM_ABORTED_REMOVE_MODULES_DIR_NO_TTY`, sonra `EISDIR: lstat ... node_modules\graphile-worker`). Sebep: Windows pnpm'i WSL dizininde çalıştı. Çözüm: WSL içinde `CI=true pnpm install --frozen-lockfile` → `Done in 973ms`, exit 0.

Not: Git ağacında `.claude/skills/*` ve `.gemini/`, `.qwen/` altındaki dosyalar symlink (`120000`); çalışma dizinindeki kopyalar düz dosya. Bu yüzden `git status` bu dosyaları `T`/`M` gösteriyor. Oturum başındaki Windows `git status`'taki aynı satırların kaynağı budur; merge'den gelmedi, commit'lere dahil edilmedi.

## PR #589 checks (eski head `dbcd7297` için, `gh pr checks 589`)

Yeni head push edilmediği için bu, şu anki (eski) head'in CI durumu:

```
build-and-test   pass  10m55s
cordis-worker    pass  51s
e2e (1)          pass  16m26s
e2e (2)          pass  21m22s
e2e (3)          pass  20m43s
e2e (4)          pass  16m12s
e2e (heavy)      pass  6m27s
e2e-gate         pass  3s
i18n-audit       pass  37s
lighthouse-a11y  pass  2m51s
```

## Yeni başlık

`feat(pipeline): members-load errors and board mount-failure handling (NG-475, NG-480, NG-481)`

(`gh pr view 589` ile doğrulandı.)

## Riskler

- **Gate henüz koşulmadı.** Dev'den gelen 3 commit (NG-510 LLM toplam süre sınırı, NG-504/NG-522, NG-524) bu dalla birlikte ilk kez test edilecek. Eski head'in CI'ı yeşil ama o, dev ile birleşmemiş hâliyle koştu.
- **Pre-push kancası** tam gate'i çalıştırır. Bu nedenle push, gate'in yeşil olduğunu zaten gerektirir; `--no-verify` kullanılmadı ve kullanılmayacak.
- **Kart ile iş tanımı farklı.** Kart (TASK-MXDKIWJCKXDG8) asıl işi `board.tsx` mount-time action'larına `.catch` + `cancelled` bayrağı eklemek olarak tanımlıyor; bu iş 6 commit'in içinde (`05938865`) zaten var. Lider bu alt işin yalnız birleştirme hazırlığı olduğunu belirtti; bu rapor o kapsamda.
- **Sonuç dosyası yolu çelişkisi.** Lider metni `docs/agent-results/NG-481-crw-gnd-sync.md` dedi; aynı metnin başlığında `D:\agentdesk/docs/...` yazıyor. Bu rapor PR'ın repo'su olan `FONBRIDGE-ng481-v2/docs/agent-results/` altında yazıldı.

## Değişen dosyalar

- `docs/agent-results/NG-481-crw-gnd-sync.md` (bu dosya, yeni)
- Merge commit `527c22ec` (yalnız yerel; `origin/dev`'in içeriğini getirdi, bu oturumda elle değişiklik yok)

## Açık sorular

1. `.env` dosyasına erişim: gate ve pre-push için worktree'nin `.env`'i gerekli. Lider; (a) erişimi açmak, (b) CLAUDE.md'deki "Worktree'de gate" tarifini (`cp .env.example .env` + perl) uygulamak, ya da (c) gate + push'u kendisi yapmak arasında karar versin.
2. Yerel merge commit push edilsin mi? Push, pre-push gate'ini tetikler ve başarısız olursa push durur.

## Sonraki adım

1. Gate: izole DB (`ng481sync-pg`, 5540, DB adı `ng481sync`) + `.env` ile `pnpm gate` (süre duvarlı).
2. Gate yeşilse: `git push origin task/ng-481-v2` (fast-forward; force gerekmez).
3. `gh pr checks 589` ile yeni head'in CI'ını doğrula; kırmızıysa dur ve raporla.
4. Birleştirme yok; lider yapar.
