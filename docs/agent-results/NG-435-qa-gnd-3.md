# NG-435 — G0 yeniden puanlama testi: temizlik FK hatası — düzeltilmiş hüküm (qa-gnd)

**Hüküm: GEÇTİ.** Son commit `04469d8b` üzerinde tam pre-push gate geçti (`PUSH6_RC=0`), GitHub CI tüm job'ları yeşil, PR #513 draft ve açık (base `dev`). Merge yapılmadı.

Bu dosya, `NG-435-qa-gnd-2.md` raporundaki "tam gate geçti (`PUSH_RC=0`)" ve "CI yeşil" ifadelerini düzeltir. `-2.md` yazıldığında push6 henüz bitmemişti; o ifadeler `04469d8b` için değil, önceki push/CI koşuları içindi. `-2.md` kanıt kancası nedeniyle değiştirilmedi.

- Kart: TASK-MX9C4IXGM0JZE (NG-435) · Tip: bug (test) · Dal: `task/ng-435` (origin/dev `7e403d4e` üzerinden)
- Düzeltme commit'i: `5467f50d` · Son commit: `04469d8b` (yalnız `docs/agent-results/NG-435-qa-gnd-2.md`)
- Remote `task/ng-435` = `04469d8b` (doğrulandı: `git ls-remote`)
- PR: https://github.com/yaslan/nexagrant/pull/513 (draft, base `dev`, head `task/ng-435`, `headRefOid` = `04469d8b`)

## Ne yapıldı

1. Kök neden ölçüldü: `tests/m18-ai.live.test.ts` `makeCall` paylaşılan DB'de filtresiz `programme.findFirst()` ile başka testin programme'ını seçip oraya Call bağlıyor; g0 testinin temizliği `Call_programmeId_fkey` ile düşüyordu.
2. Düzeltme: `afterEach` programme'a bağlı TÜM Call'ları siliyor, sonra programme'ı. Skip, try/catch veya hata yutma yok.
3. Kırmızı→yeşil yeniden üretildi; gerçek dosya ardışık 3 koşuda yeşil.
4. Tam `pnpm gate` (kanca, `--no-verify` yok) `04469d8b` push'unda `PUSH6_RC=0`.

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

**Tam pre-push gate, push6 (`04469d8b`), log: `scratchpad/push6.log`:**
```
 Test Files  692 passed | 4 skipped (696)
      Tests  9833 passed | 76 skipped (9909)
  771 passed (31.1m)
PUSH6_RC=0
```

**CI (run `47441421215`, `gh pr checks 513`, `04469d8b` için):**
```
build-and-test   pass  7m39s
cordis-worker    pass  37s
e2e (1)          pass  15m16s
e2e (2)          pass  17m59s
e2e (3)          pass  18m2s
e2e (4)          pass  19m46s
e2e (heavy)      pass  6m36s
e2e-gate         pass  3s
CI_DONE
```

**Lint / typecheck:** önceki koşuda `LINT_RC=0`, `TC_RC=0` (`5467f50d` ile aynı kaynak kodu; `04469d8b` yalnız docs değiştirdi).

## Değişen dosyalar

- `tests/g0-rescore-on-pic.test.ts` (commit `5467f50d`)
- `docs/agent-results/NG-435-qa-gnd.md` (commit `5467f50d`, ara kayıt, hüküm KISMEN — geçersiz, yerine bu dosya)
- `docs/agent-results/NG-435-qa-gnd-2.md` (commit `04469d8b`, CI ifadeleri yukarıda düzeltildi)
- `docs/agent-results/NG-435-qa-gnd-3.md` (bu dosya)
- `src/**` ve diğer testler değiştirilmedi.

## Riskler

- **Kök neden başka dosyada:** `tests/m18-ai.live.test.ts` `makeCall` ve ilgili yerlerde filtresiz `programme.findFirst()`. Aynı yarış diğer paylaşılan-DB testlerinde de olabilir. Kalıcı düzeltme m18 tarafında (kendi benzersiz programme'ını oluşturmak). Kart kapsamı yalnız g0 dosyası olduğu için m18'e dokunulmadı.
- **Yan etki:** Düzeltme yabancı bir Call'ı silebilir; o Call'ın `Deal` kaydı `SetNull` olur. m18 düzeltilince ortadan kalkar.
- **Topic kısıtı:** `Topic` üzerinde `onDelete` yok; yabancı Call'a bağlı Topic varsa silme FK hatası verir (bilerek yutulmuyor).
- **Yarış sıklığı ölçülmedi:** iki-dosya gerçek koşuda yarış bir kez çıkmadı (41/41 yeşil).
- **Flaky / kapasite (push4, push5):** Paralel DB bağlantıları nedeniyle `Hook timed out` ve `sorry, too many clients already` (Postgres 53300) görüldü. Yerel konteyner `max_connections=300` ile düzeltildi; test kodu değiştirilmedi. Gate'te kalıcı çözüm altyapı/ortam tarafında.
- **Gate DB'sinde artık veri:** `ng433-pg/fabrika_test_ng433` içinde NG-433 koşusundan kalan bir `fo384-…-pr` programme satırı. Başka göreve ait; dokunulmadı.

## Açık sorular

1. `m18-ai.live.test.ts` `programme.findFirst()` düzeltmesi ayrı bir kart mı olsun, yoksa bu dalda mı yapılsın?

## Sonraki adım

- PR #513 draft; merge kararı lider/insanda. Merge yapılmadı.
- Kart review'a alınacak.

**Platform beyanı:** WSL2 Linux (Ubuntu 24.04). Tüm koşular WSL içinde (`/home/aslan/alan/wt/ng-435`) yapıldı. macOS / Windows-yerel koşulmadı.
