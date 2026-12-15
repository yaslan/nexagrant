# NG-435 — G0 yeniden puanlama testi: temizlik FK hatası — son hüküm (qa-gnd)

**Hüküm: GEÇTİ.** Düzeltme yerelde kanıtlandı, tam pre-push gate geçti (`PUSH_RC=0`), draft PR #513 (base `dev`) açıldı, CI tamamen yeşil. Merge yapılmadı.

Bu dosya, önceki `NG-435-qa-gnd.md` (commit `5467f50d`, hüküm KISMEN, push öncesi) raporunun devamıdır. Eski dosya değiştirilmedi.

- Kart: TASK-MX9C4IXGM0JZE (NG-435) · Tip: bug (test) · Dal: `task/ng-435` (origin/dev `7e403d4e` üzerinden)
- Düzeltme commit'i: `5467f50d` · Worktree: `/home/aslan/alan/wt/ng-435` (WSL)
- PR: https://github.com/yaslan/nexagrant/pull/513 (draft, base `dev`, head `task/ng-435`, `mergeStateStatus: CLEAN`)

## Ne yapıldı

1. Kök neden ölçüldü: `tests/m18-ai.live.test.ts` `makeCall` paylaşılan DB'de filtresiz `programme.findFirst()` ile başka testin programme'ını seçip oraya Call bağlıyor; g0 testinin temizliği `Call_programmeId_fkey` ile düşüyordu. Artık veri değil, eşzamanlı yabancı Call.
2. Düzeltme: `afterEach` artık programme'a bağlı TÜM Call'ları siliyor, sonra programme'ı. Skip, try/catch veya hata yutma yok.
3. Kırmızı→yeşil yeniden üretildi, gerçek dosya ardışık 3 koşuda yeşil.
4. Tam `pnpm gate` push sırasında yeşil koştu; PR açıldı; CI kontrolleri geçti.

## Kanıt (ham çıktı)

**Kırmızı (düzeltme öncesi, yabancı Call enjeksiyonu):**
```
      Tests  32 failed (32)
 Test Files  1 failed (1)
Invalid `prisma.programme.deleteMany()` ... Foreign key constraint violated on the constraint: `Call_programmeId_fkey`
```

**Yeşil (düzeltme sonrası, aynı enjeksiyon):** `Tests 32 passed (32)`, `EXIT=0`

**Gerçek dosya, ardışık 3 koşu (süre duvarı perl wrapper, 900 sn):**
```
RUN 1: Tests 32 passed (32) · Duration 11.86s · EXIT=0
RUN 2: Tests 32 passed (32) · Duration 11.94s · EXIT=0
RUN 3: Tests 32 passed (32) · Duration 11.89s · EXIT=0
```

**Tam pre-push gate:** `pnpm gate` (kanca, `--no-verify` yok) → `PUSH_RC=0`. Birim: `Test Files 692 passed | 4 skipped (696)`, `Tests 9833 passed | 76 skipped (9909)`. e2e sonuna kadar yeşil.

**CI (run 47412909257, `gh pr checks 513`):**
```
build-and-test   pass  8m20s
cordis-worker    pass  42s
e2e (1)          pass  15m22s
e2e (2)          pass  17m17s
e2e (3)          pass  17m47s
e2e (4)          pass  13m37s
e2e (heavy)      pass  6m41s
e2e-gate         pass  3s
```

**Lint / typecheck:** `LINT_RC=0`, `TC_RC=0` (önceki koşu).

## Değişen dosyalar

- `tests/g0-rescore-on-pic.test.ts` (commit `5467f50d`)
- `docs/agent-results/NG-435-qa-gnd.md` (commit `5467f50d`, KISMEN ara kayıt)
- `docs/agent-results/NG-435-qa-gnd-2.md` (bu dosya)
- `src/**` ve diğer testler değiştirilmedi.

## Riskler

- **Kök neden başka dosyada:** `tests/m18-ai.live.test.ts` `makeCall` ve ilgili yerlerde filtresiz `programme.findFirst()`. Aynı yarış diğer paylaşılan-DB testlerinde de olabilir. Kalıcı düzeltme m18 tarafında (kendi benzersiz programme'ını oluşturmak). Kart kapsamı yalnız g0 dosyası olduğu için m18'e dokunulmadı.
- **Yan etki:** Düzeltme yabancı bir Call'ı silebilir; o Call'ın `Deal` kaydı `SetNull` olur. m18 düzeltilince ortadan kalkar.
- **Topic kısıtı:** `Topic` üzerinde `onDelete` yok; yabancı Call'a bağlı Topic varsa silme FK hatası verir (bilerek yutulmuyor).
- **Yarış sıklığı ölçülmedi:** gerçek iki-dosya koşusunda yarış bir kez bile çıkmadı (41/41 yeşil); `findFirst()` çoğunlukla seed programme'ını döndürüyor.
- **Gate DB'sinde artık veri:** `ng433-pg/fabrika_test_ng433` içinde NG-433 koşusundan kalan bir `fo384-…-pr` programme satırı. Başka göreve ait, dokunulmadı; benzersiz anahtar nedeniyle FO-384'ü etkilemez.
- **e2e logları:** `[WebServer] aborted` ve `destination stream errored` uyarıları e2e sırasında yazıldı; testler geçti, başarısızlık üretmedi.

## Açık sorular

1. m18-ai.live.test.ts'deki `programme.findFirst()` düzeltmesi ayrı bir kart mı olsun, yoksa bu dalda mı yapılsın? (Kart "yalnız g0 dosyası" dediği için dokunulmadı.)

## Sonraki adım

- PR #513 draft. Merge kararı lider/insanda; merge yapılmadı.
- Kart review'a alınacak.

**Platform beyanı:** WSL2 Linux (Ubuntu 24.04). Tüm koşular WSL içinde (`/home/aslan/alan/wt/ng-435`) yapıldı. macOS / Windows-yerel koşulmadı.
