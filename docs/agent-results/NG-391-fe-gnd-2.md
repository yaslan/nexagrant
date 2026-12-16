---
sözleşme: 3
görev: TASK-MWZERW5SJ8OG0
kod: NG-391
ajan: fe-gnd
motor: claude
tip: düzeltme (crw-gnd K2-1)
okur: ekip
hüküm: Kısmen bitti — K2-1 kodu düzeltildi ve kanıtlandı; tam gate (izole DB, .env erişimi engelli) ve push yapılmadı.
platform: Windows 11 ana makine; testler WSL Ubuntu 24.04 (Linux) üzerinde koşuldu. Kod platformdan bağımsız (sunucu TS + React).
sürüm: 2
---

# NG-391 — crw-gnd K2-1 düzeltmesi (PR #469, dal task/ng-391)

## Ne yapıldı
- Kart TASK-MWZERW5SJ8OG0 `get_task` ile okundu. İnceleme: `docs/agent-results/NG-391-crw-gnd.md` (hüküm: DEĞİŞİKLİK İSTE; K1 yok).
- `origin/dev` dal `task/ng-391`'e birleştirildi (merge commit `89cc3ce4`, rebase/force yok).
- K2-1 kapatıldı: koltuk onay çipi artık koltuk kimliğiyle (`seat.id`) işaretleniyor, rol anahtarıyla değil. Aynı rolde iki koltuktan yalnız onaysız olan "Pay onaysız: G1 engeli" görüyor.
- Bandın sayacı ve satırları koltuk başına üretiliyor (rol listesi tekilleştirilerek bağlantı olarak gösteriliyor).
- Ayırt eden test eklendi: aynı rolde (`industry`) iki koltuk, biri onaylı (`s-1`) biri değil (`s-2`).
- Kural kapalı kalır; `evaluate.ts`, `defaults.ts` ve G1 kapı mantığına dokunulmadı.
- K3-1 ve K3-2: dokunulmadı (incelemede takip olarak listelenmiş).

## Kanıt (ham çıktı)

Mutant (çipi rol anahtarıyla eşleyen eski davranış) → yeni test KIRMIZI:
```
 ✓ rule on: the band gives the G1 reason, the seat chip blocks, and the band is not "clear"
 ✓ rule off: the same seat is information, and the band stays clear
 ✓ shares not read (null): no share notice or chip; with the rule on the band is not called clear
 × two seats in one role: only the seat without an agreed share carries the blocker (K2-1)
AssertionError: expected [ <span …(3)></span>, …(1) ] to have a length of 1 but got 2
 Tests  1 failed | 4 passed (5)
```
(Mutant incelemedeki K2-1 prob'uyla birebir aynı hatayı üretti.)

Düzeltme (koltuk kimliği bazlı) → YEŞİL:
```
 ✓ tests/consortium-g1-loi-blocker.test.tsx (2 tests)
 ✓ tests/consortium-g1-share-blocker.test.tsx (5 tests)
 Test Files  2 passed (2)
      Tests  7 passed (7)
```

İlgili geniş birim seti (gates, consortium sayfası, LOI/share):
```
 ✓ tests/consortium-page-live-demand-m8.test.tsx (4 tests)
 ✓ tests/gates.test.ts (68 tests)
 ✓ tests/consortium-g1-loi-blocker.test.tsx (2 tests)
 ✓ tests/consortium-g1-share-blocker.test.tsx (5 tests)
 Test Files  4 passed (4)   Tests  79 passed (79)
```

Statik kontroller:
- `tsc --noEmit -p .` → exit 0 (çıktı yok)
- `eslint` (değişen 4 dosya) → exit 0
- `npm run i18n:check` → exit 0 ("both catalogs agree"; yeni metin eklenmedi)

## Değişen dosyalar
- `src/lib/gates/g1-consortium.ts` — `G1ConsortiumInputs.criticalSeatsWithoutAgreedShare: {seatId, roleKey}[] | null` eklendi; `loadG1ConsortiumInputs` doldurur. Eski `criticalRolesWithoutAgreedShare` korundu (gate testleri ve kapı davranışı aynı).
- `src/app/[locale]/(app)/[workspace]/pipeline/[id]/consortium/manager.tsx` — çip `noShareSeats.has(seat.id)`; band koltuk başına.
- `tests/consortium-g1-share-blocker.test.tsx` — fixture yeni alanı içerir; K2-1 testi eklendi.
- `tests/consortium-g1-loi-blocker.test.tsx` — fixture tipine yeni alan eklendi (typecheck için).
- `docs/agent-results/NG-391-fe-gnd-2.md` — bu rapor.

## Koşulamayanlar (açıkça)
- **Tam gate (`pnpm gate:isolated`) ve izole DB koşulamadı:** worktree'nin `.env` dosyasına erişim bir deny kuralıyla engellendi (`ls .env` → "blocked by a deny rule"). Yan yoldan okumadım, kopyalamadım. Gate için `.env` ve izole Postgres gerekiyor; bunlar olmadan gate çalıştırılamaz.
- **Push yapılmadı:** push, `pnpm gate:isolated git push` ile yapılması istenmişti; gate koşulamadığı için push'u bilerek yapmadım. Commit yerelde, dal `task/ng-391`.
- **Canlı DB testleri** (`g1-gate.live`, `readiness-records.live`) ve e2e koşulmadı.
- Worktree'de `git` "dubious ownership" verdiği için komutlara tek seferlik `-c safe.directory=*` ile çalışıldı; global git ayarı değiştirilmedi. 45 dosyada yalnız mod farkı (`.claude/`, `.gemini/`, `.qwen/` skill'leri) var; bunlara dokunulmadı, commit'e girmedi.

## Riskler
- Canlı kanıt eksik: `saveBudgetShare` / R-1 yarış testi bu düzeltmeyle değişmedi; önceki turda kod okumasıyla doğrulanmıştı.
- Ekran düzeltmesi render mantığını değiştirir; kapı kararı değişmez.
- Aynı rolde iki koltukta satır `data-testid` (`m8-builder-seat-<role>`) aynı kalıyor; test sıraya göre ayırıyor. Rol-bazlı anchor (`RoleLinks`) iki koltukta aynı hedefe gider — bu çip düzeltmesinin kapsamı dışında, K2 öncesinden var.

## Açık sorular
- Yok (K3-1 ve K3-2 takip maddesi olarak incelemede zaten ayrıldı; bu turda dokunulmadı).

## Sonraki adım
1. Gate'in koşulabilmesi için worktree'nin `.env` erişimi (lider/patron tarafından) açılmalı ya da izole ortam sağlanmalı; sonra `pnpm gate:isolated` ve push.
2. Gate yeşil olunca PR #469 taslak kalır; crw-gnd yeniden incelemeye verilir (K2-1 kapanırsa hüküm ONAY).
3. K3-1 ve K3-2 için ayrı takip kartı (inceleme raporunda önerildi).
