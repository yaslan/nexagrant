# NG-446 — Uzman yollarında `withTenant(..., { userId })` statik koruması

**Ajan:** sec-gnd · **Kart:** TASK-MXBQU0Z7PNO2F (NG-446) · **Dal:** `task/ng-446` (origin/dev `f41ad88e` üzerinden) · **Kaynak:** NG-432 / CRW Öneri 1

**hüküm:** Kısmen bitti: statik test, mutant kanıtı, lint/typecheck ve PR #527 (draft, base dev) CI'si yeşil; `pnpm gate` yerelde koşturulmadı ve CRW ONAY henüz alınmadı.

**PR:** https://github.com/yaslan/nexagrant/pull/527 · CI run 47671742534: build-and-test, cordis-worker, e2e (1–4), e2e (heavy), e2e-gate hepsi `pass`.

## Ne yapıldı

- `tests/expert-tenant-userid.test.ts` eklendi (yalnız yeni dosya). TypeScript derleyici AST'si ile `withTenant(...)` ve `withTenantOn(...)` çağrılarını tarar; seçenek argümanında `userId` olmayan, `undefined`/`null`/`''` atanan, spread'li ya da nesne-literal olmayan (`opts`) her çağrıyı ihlal sayar. Yorum ve string içindeki `withTenant(` metinleri çağrı sayılmaz.
- Kapsam: `src/app/**/uzman/**` ve `src/lib/expert-assignment/**`. Kapsam boşsa ya da hiç `withTenant` çağrısı bulunmazsa test kırmızıdır (yol kayması yüzünden sessiz geçmez; fail-closed).
- Kod değişikliği yok. `src/**` dosyalarına dokunulmadı.

## Kanıt (ham çıktı)

Yeşil (WSL Ubuntu 24.04, Linux node v26.5.0, vitest 4.1.11):

```
 ✓ tests/expert-tenant-userid.test.ts (6 tests) 48ms
 Test Files  1 passed (1)
      Tests  6 passed (6)
```

Mutant: `src/app/[locale]/(app)/[workspace]/uzman/atamalar/page.tsx` içinde `}, { userId: scope.userId });` → `});` (userId kaldırıldı):

```
 FAIL  tests/expert-tenant-userid.test.ts > ... every withTenant call in the expert paths names userId, and the scope is not empty
AssertionError: expected [ Array(1) ] to deeply equal []
+   "src/app/[locale]/(app)/[workspace]/uzman/atamalar/page.tsx:29 withTenant(…): options argument missing; expected { userId }",
 Test Files  1 failed (1)
      Tests  1 failed | 5 passed (6)
```

Mutant geri alındı; aynı dosya yeniden 6/6 yeşil. `atamalar/page.tsx` git'te değişmemiş durumda.

Diğer kontroller: `eslint tests/expert-tenant-userid.test.ts` → exit 0; `pnpm lint` → rc=0; `pnpm typecheck` → rc=0.

Tam `pnpm test` (WSL): `Test Files 4 failed | 602 passed`, `Tests 11 failed | 8456 passed`. Başarısız dosyalar: `tests/api/cagrilar-cache.test.ts` (SEDIA önbellek testleri, 9 test) ve `src/modules/m8/server/schema-contract.test.ts` ("reads the git index" testi). Bu PR bu dosyalara dokunmuyor; dev baseline'ı karşılaştırılmadı, ilişki kanıtlanmadı. Not: pnpm test rc=0 döndü ama 11 test kırmızı; rc'ye güvenilmemeli.

## Değişen dosyalar

- `tests/expert-tenant-userid.test.ts` (yeni)
- `docs/agent-results/NG-446-sec-gnd.md` (bu rapor)

## Riskler ve notlar

- **Kart ile çalışma kopyası arasında fark:** kart NG-432 `userId` geçişini ve `uzman`/`expert-assignment` yollarını anlatıyor; bunlar `origin/dev`'de var, ama yerel `dev-wsl` dalında yok. Bu yüzden iş `origin/dev`'den açılan ayrı bir worktree'de (`FONBRIDGE-ng446`) yapıldı.
- **Dosya adı:** kart `docs/agent-results/<KOD>-be-gnd.md` diyor; ben kendi kimliğim olan `sec-gnd` adını kullandım. Görev metnindeki `D:\agentdesk/docs/...` yolu ise bu projenin deposu değil; yazmadım, ama lider karar verirse taşınır.
- **Windows'ta koşulamadı:** `pnpm install` Windows node'da UNC yolunda (`\\wsl.localhost\...`) native panic ile yarıda kaldı; bağımlılıklar WSL içinde kuruldu ve test orada koşuldu. Test kodu platform bağımlı değil (`path.join`, `path.sep` ile normalize ediliyor), ama Windows'ta koşulmadı.
- **Yanlış pozitif:** bilinen yok. Kapsamdaki mevcut 3 çağrı noktası (atamalar/page.tsx, cagri/[id]/actions.ts, cagri/[id]/page.tsx) `{ userId }` veriyor; test bunu doğruluyor. Meşru bir spread ya da değişken üzerinden seçenek geçişi olursa ihlal sayılır; çözüm istisna değil, literal `{ userId }` yazmaktır.
- **Yapılmadı (kapsam dışı / açık):**
  - `pnpm gate` (pre-push) — DB, Mailpit ve e2e gerektiriyor; burada koşturulmadı.
  - Merge yapılmadı (draft PR #527, CLAUDE.md ve kart kuralı gereği).
  - CRW ONAY alınmadı.
  - Git kancaları: `githooks/pre-commit` çalıştırılabilir değildi ("ignored" uyarısı); pre-push gate'i koşmadı.
  - Worktree `FONBRIDGE-ng446` silinmedi: PR açık; birleşince/kapanınca silinecek. `.git` dosyasındaki gitdir UNC yolu (`//wsl.localhost/...`) yüzünden WSL'de `git`/`gh` doğrudan çalışmadı; `--git-dir` ile ve `gh --repo` ile çalıştırıldı.
  - CRW Öneri 2 (`Opportunity`/`Proposal` `expert_self` için WITH CHECK) — isteğe bağlı, ayrı commit gerektirir; bu iş kapsamında yapılmadı.

## Açık sorular

- Yok (teknik karar: AST seçildi, regex değil; kapsam sabit).

## Sonraki adım

1. `pnpm gate` izole DB ile (CLAUDE.md "Worktree'de gate", `.env` yok, docker mevcut) koşulup sonucu eklenecek.
2. CRW incelemesi (ONAY) istenecek; PR #527 draft → ready sonrası birleşecek.
3. Dosya adı ve yol kararı lider tarafından onaylanacak.

## Platform beyanı

Doğrulandı: Linux (WSL Ubuntu 24.04). Koşulamadı: Windows native (UNC yolunda pnpm install çöküyor) ve macOS. Test saf TypeScript/dosya okuma; platforma bağlı davranış yok.
