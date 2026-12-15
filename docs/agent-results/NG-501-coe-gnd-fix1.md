hüküm: TAMAM — B-1 ve Ö-1..Ö-4 kapatıldı; commit f1758a2a origin/task/ng-501'e push edildi; tam `pnpm gate` bu commit üzerinde temiz bir worktree'de GATE_EXIT=0 (11/11). PR açılmadı, birleştirilmedi.
tip: fix (inceleme düzeltmesi fix1) — NG-501
platform: Windows 11 Pro 10.0.26300 ana makine; koşu WSL Ubuntu-24.04 içinde. macOS koşulmadı. Kod platforma bağlı değil.

# NG-501 fix1 — inceleme düzeltmesi

Kart: TASK-MXEJPAWMQUF0I (NG-501) · Sprint: SPRINT-M18 · Dal: `task/ng-501` · Önceki baş: `bfd28509` · Yeni commit: `f1758a2a`

## Ne yapıldı

- **B-1 (bloke, modül başına settle floor):** `settleFloor(module)` eklendi. M17/M18 → `SETTLE_MARKER_FLOOR` (`2026-12-08T10:07:31Z`). Genel modüller (M2/M6/M7/M9/M10) → `GENERIC_SETTLE_FLOOR`, bu değer şu an `null`; `null` iken genel modül için çağrı **fail-closed** reddedilir. CLI (`scripts/run-ai-reservation-reconcile.ts`) ve `reconcileAiReservations` artık global tek bir `since` yerine her modülün kendi floor'una göre kontrol yapar. `GENERIC_SETTLE_FLOOR`'ın değerini birleşmeden sonra ayrı bir küçük PR ile koyacağız.
- **Ö-3:** K1 koruma testi `assertReconcilable({ modules: ['K1'], before })` → `toThrow(/unknown module/)` olarak düzeltildi.
- **Ö-1 (davranış değişmedi, yorum düzeltildi):** `before` eşiği (30 dk) bir garanti değil; `generateCompletion` çağrısının deadline'ı yoksa sınırsız sürebilir, geç teslim `llm-settle` uyarısıyla ücretsiz kalabilir. Başlık yorumu ve `MIN_IN_FLIGHT_MINUTES` yorumu buna göre yazıldı. Kabul edilen artık risk olarak not edildi.
- **Ö-2 (davranış değişmedi, docstring):** `generateCompletion` usage-yazım hatası yolunda debit iade edilmiyor (usage tx geri alınınca `settle:<module>` satırı da gidiyor); debit, uzlaştırıcının (`ai-reservation-reconcile.ts`) rezervasyonu bulup iade etmesine kadar kalıyor. Gecikmeli iade, atlanmış iade değil; çift tahsilat yok. Docstring bunu yazıyor.
- **Ö-4 (negatif koşu):** settle bloğu geçici olarak devre dışı bırakıldı (`if (false && reservation && credits > 0)`), canlı test koşuldu, FAIL alındı, blok geri konuldu. Geçici değişiklik commit'lenmedi (`git diff` ile doğrulandı).
- Canlı test için genel floor test seam'i: `genericSettleFloor` seçeneği (yalnız test; CLI expose etmiyor), `tests/ai-reservation-reconcile.live.test.ts` içinde `TEST_GENERIC_FLOOR = 2026-01-01T00:00:00Z`. Production davranışı fail-closed kaldı.

## Kanıt (ham çıktı)

**Birim testleri (hedefli, süre duvarlı 900 sn):**
```
 ✓ src/lib/ai-reservation-reconcile.test.ts (29 tests)
 ✓ src/lib/llm.stop-reason.test.ts (18 tests)
 ✓ src/lib/llm.settle.test.ts (6 tests)
 ✓ tests/modules/ai-module-gate.test.ts (12 tests)
 ✓ src/lib/llm.generate.test.ts (52 tests)
 Test Files  5 passed (5)
      Tests  117 passed (117)
EXIT=0
```

**Ö-4 negatif koşu (settle bloğu kapalı, canlı test):**
```
 × a delivered M2 call is settled in its usage transaction and is not refunded by the reconciler
 FAIL  tests/ai-reservation-reconcile.live.test.ts > generic generateCompletion reservations (NG-501) > a delivered M2 call is settled in its usage transaction and is not refunded by the reconciler
AssertionError: expected [ { reason: 'usage:M2', …(2) } ] to deeply equal [ ObjectContaining{…}, …(1) ]
 Tests  1 failed | 5 passed (6)
EXIT=1
```
Blok geri konduktan sonra canlı testler 23/23 geçti (önceki koşu).

**Tam gate — commit `f1758a2a`, temiz worktree (`FONBRIDGE-ng501-gate`, detached):**
```
✔ [1/11] pnpm db:generate: 1768 ms, çıkış 0
✔ [2/11] pnpm lint: 27906 ms, çıkış 0
✔ [3/11] pnpm typecheck: 31849 ms, çıkış 0
✔ [4/11] pnpm test: 78788 ms, çıkış 0
✔ [5/11] pnpm i18n:check: 1888 ms, çıkış 0
✔ [6/11] pnpm rls:check: 500 ms, çıkış 0
✔ [7/11] pnpm rls:bypass-check: 823 ms, çıkış 0
✔ [8/11] pnpm rls:verify --require-db: 1272 ms, çıkış 0
✔ [9/11] pnpm db:rls-role: 439 ms, çıkış 0
✔ [10/11] pnpm test:e2e: 2200696 ms, çıkış 0
✔ [11/11] pnpm alerts:check: 5604 ms, çıkış 0
   Test Files  756 passed | 4 skipped (760)
   Tests  10630 passed | 76 skipped (10706)
GATE_EXIT=0
```

**CLI (üç senaryo):** önceki koşuda doğrulandı — M2 + `since=2026-12-08T10:07:31Z` → reddedildi; M18 + aynı `since` → kabul; genel floor `null` iken M2 → fail-closed hata. (Bu üç koşunun ham çıktısı bu raporda kopyalanmadı; istenirse yeniden koşulur.)

## Sapmalar ve açık noktalar (dürüst beyan)

1. **Push, gate kancası çalışmadan yapıldı.** `git push` çıktısında `githooks/pre-push` "not set as executable" diye atlandı. Yani `f1758a2a` push'u kancanın gate'iyle korunmadı. Gate, bu commit'e karşı sonradan elle ve tam olarak koştu (yukarıdaki GATE_EXIT=0). Kancanın çalıştırılabilir olmaması ayrı bir sorun; kullanıcının ana ağacında da aynı biti düzeltmek gerekir (bu rapor kapsamında değiştirilmedi).
2. **Ön koşul hatası iki kez:** ilk gate denemesi `GIT_DIR` export edilmediği için git deposunu bulamadı; ikinci deneme `GIT_WORK_TREE=` boş değeri yüzünden worktree oluşturmadı. İkisi de gate'in kendisini değil, benim ortam kurulumumu kırdı; gate hiç koşmadı, sonuç bunlardan çıkarılmadı.
3. **Kirli ana worktree (`FONBRIDGE-ng501-coe`):** 45 girdi `.claude/`, `.gemini/`, `.qwen/` skills altında `T` (symlink → düz dosya, WSL checkout artifact). Bunlar benim değişikliğim değil; commit'e girmedi. Gate'in temiz ağaç şartı yüzünden gate, temiz bir worktree'de koşuldu.
4. **Fail→pass ham kanıtı yok.** Yeni birim testleri implementasyonla birlikte yazıldı; ilk durumda "fail" görmek için ayrı bir koşu alınmadı. Bu, istenen "fail→pass" kanıtının eksik kalması demek. Ö-4 negatif koşusu fail kanıtını veriyor, ama B-1 testleri için ayrı fail çıktısı yok.
5. **Kart ile delegasyon çelişkisi:** kart genel `generateCompletion` settle'ını anlatıyor (zaten `cab5fcc6`'da dalda); delegasyon ise fix1 kapsamını (B-1, Ö-1..Ö-4) istiyor. Ben delegasyondaki fix1 kapsamını uyguladım; kart kapsamı `cab5fcc6` ile zaten karşılanmış durumda.
6. **Kabul edilen artık risk (Ö-1):** `before` eşiği, deadline'sız uzun `generateCompletion` çağrılarında iade gecikmesini sınırlamıyor. Geç teslim `llm-settle` uyarısıyla ücretsiz kalabilir. Davranış değiştirilmedi.
7. **Açık karar:** `GENERIC_SETTLE_FLOOR` değeri (şu an `null`). Birleşmeden sonra ayrı PR ile konacak; değer NG-501 birleşme tarihine göre seçilmeli.

## Değişen dosyalar (commit `f1758a2a`)

- `scripts/run-ai-reservation-reconcile.ts`
- `src/lib/ai-reservation-reconcile.ts`
- `src/lib/ai-reservation-reconcile.test.ts`
- `src/lib/llm.ts` (yalnız `generateCompletion` docstring'i — Ö-2)
- `tests/ai-reservation-reconcile.live.test.ts`

Bu rapor commit'i ayrıca `docs/agent-results/NG-501-coe-gnd-fix1.md` olarak eklendi.

## Sonraki adım

- Birleşme sonrası `GENERIC_SETTLE_FLOOR` değerini koyan küçük PR.
- `githooks/pre-push` ve `pre-commit` dosyalarının çalıştırılabilir bitini ana ağaçta düzeltmek (kullanıcı onayı ile).
- PR açma ve birleştirme: kullanıcı kararı; bu görevde yapılmadı.
