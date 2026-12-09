# NG-435 — G0 yeniden puanlama testi: temizlik FK hatası (qa-gnd)

**Hüküm: KISMEN — düzeltme yazıldı ve yerelde kanıtlandı; push, tam gate, draft PR ve CI henüz yapılmadı (bu rapor commit'lendiğinde push adımına geçilecek).** `tests/g0-rescore-on-pic.test.ts` artık programme'a bağlı tüm Call'ları temizliyor; kırmızı→yeşil yeniden üretildi, düzeltilmiş dosya ardışık 3 koşuda 32/32 yeşil.

- Kart: TASK-MX9C4IXGM0JZE (NG-435) · Tip: bug (test) · Dal: `task/ng-435` (origin/dev `7e403d4e` üzerinden)
- Worktree: `/home/aslan/alan/wt/ng-435` (WSL)
- İzole DB: `fabrika_test_ng435` · konteyner `ng435-pg` · port `127.0.0.1:5695` (5433/3000 kullanılmadı)

## Ne yapıldı

1. Hata temiz DB'de yeniden üretilmeye çalışıldı; orijinal test temiz DB'de yeşil çıktı (1. kanıt).
2. Kök neden ölçüldü: aynı programme'a yabancı bir Call bağlanınca testin `afterEach` adımı `Call_programmeId_fkey` ile düşüyor (2. kanıt). Yabancı Call'ı yaratan kod `tests/m18-ai.live.test.ts` içindeki `makeCall`: `admin.programme.findFirst()` ile **filtresiz** bir programme seçip oraya kendi Call'unu bağlıyor. Paylaşılan DBde bu, aynı anda koşan başka bir testin programme'ını da seçebilir. Testimiz yalnız kendi `${key}-c` Call'ını siliyordu.
3. Artık veri ayrıca ölçüldü: yetim bir programme+Call bırakılmış temiz DB'de orijinal test yine yeşil (3. kanıt). Yani **kök neden artık veri değil, eşzamanlı bir testin bıraktığı yabancı Call**.
4. Düzeltme: `afterEach` artık programme'a bağlı TÜM Call'ları siliyor (`prisma.call.deleteMany({ where: { programmeId } })`), sonra programme'ı siliyor. Skip, try/catch veya hata yutma yok.
5. Düzeltme aynı yabancı Call enjeksiyonuyla yeniden koşuldu: yeşil (4. kanıt). Düzeltilmiş gerçek dosya 3 ardışık koşuda yeşil (5. kanıt).

## Kanıt (ham çıktı, ANSI kodu temizlenmiş)

**1) Temiz DB, orijinal test (düzeltme öncesi)**
```
 Test Files  1 passed (1)
      Tests  32 passed (32)
   Duration  12.39s
```

**2) Kırmızı: orijinal test + yabancı Call (`${key}-foreign`, m18'in yaptığı gibi aynı programme'da) — düzeltme öncesi**
```
      Tests  32 failed (32)
 Test Files  1 failed (1)
PrismaClientKnownRequestError:
Invalid `prisma.programme.deleteMany()` ... Foreign key constraint violated on the constraint: `Call_programmeId_fkey`
EXIT=1
```
(Ham log: `scratchpad/red2.log`; bu koşu geçici teşhis kopyasıyla yapıldı, kopya silindi.)

**3) Artık veri: orijinal test, temiz DB'ye yetim `fo384-leftover-pr` programme'ı + kendi Call'ı eklenmiş (yabancı Call YOK)**
```
 Test Files  1 passed (1)
      Tests  32 passed (32)
EXIT=0
```

**4) Düzeltilmiş test + aynı yabancı Call enjeksiyonu**
```
 Test Files  1 passed (1)
      Tests  32 passed (32)
EXIT=0
```

**5) Düzeltilmiş gerçek dosya, ardışık 3 koşu (süre duvarı: `perl` wrapper, 900 sn)**
```
RUN 1: Tests 32 passed (32) · Duration 11.86s · EXIT=0
RUN 2: Tests 32 passed (32) · Duration 11.94s · EXIT=0
RUN 3: Tests 32 passed (32) · Duration 11.89s · EXIT=0
```
(Ham log: `scratchpad/verify.log`.)

**6) Eşzamanlılık denemesi (gerçek, enjeksiyonsuz):** `tests/g0-rescore-on-pic.test.ts` + `tests/m18-ai.live.test.ts` aynı DB'de birlikte: `Test Files 2 passed (2)`, `Tests 41 passed (41)`. Yarış bu tek koşuda çıkmadı; çünkü `findFirst()` çoğunlukla seed programme'ını döndürüyor. Yarışın gerçek sıklığı ölçülmedi.

**Lint / typecheck:** `pnpm lint` → `LINT_RC=0`; `pnpm typecheck` → `TC_RC=0`.

## Değişen dosyalar

- `tests/g0-rescore-on-pic.test.ts` — `afterEach`: `call.deleteMany` artık `programmeId` ile; yorum eklendi (3 koşudan sonra yalnız yorum metni değiştirildi, çalışma zamanı etkisi yok).
- `docs/agent-results/NG-435-qa-gnd.md` — bu rapor.
- Uygulama kodu (`src/**`) ve diğer testler değiştirilmedi.

## Riskler

- **Kök neden başka bir dosyada:** `tests/m18-ai.live.test.ts` `makeCall` / ilgili yerlerde `programme.findFirst()` filtresiz. Bu, FO-384 testinin yanı sıra diğer paylaşılan-DB testlerinde de benzer yarışa yol açabilir. Kalıcı düzeltme m18 tarafında olmalı (kendi benzersiz programme'ını oluşturmak). Kart kapsamı yalnız bu dosya olduğu için m18'e **dokunmadım**.
- **Yan etki:** Düzeltme, yabancı bir Call'ı da silebilir. O durumda m18'in `Deal` kaydı `SetNull` olur ve m18'in o an yaptığı bir doğrulama başarısız olabilir. Bu, düzeltmenin bilinen bir sınırı; m18 düzeltilince ortadan kalkar.
- **Topic kısıtı:** `Topic` ilişkisinde `onDelete` yok; yabancı bir Call'a bağlı Topic varsa silme yine FK hatası verir (sessizce yutulmaz, bu bilerek böyle).
- **Gate DB'sinde artık veri:** `ng433-pg/fabrika_test_ng433` içinde NG-433 koşusundan kalan bir `fo384-1796407723565-oex0bf-pr` programme satırı var. Başka göreve ait; dokunmadım. Bu satır, düzeltmeden sonra FO-384 testini etkilemez (anahtarlar benzersiz).
- Push henüz yapılmadı; tam gate'in (özellikle e2e ve gate kilidi) bu değişikliğe karşı yeşil olduğu henüz kanıtlanmadı.

## Açık sorular

1. m18-ai.live.test.ts'deki `programme.findFirst()` kullanımını düzeltmek ayrı bir kart mı olsun, yoksa bu dalda mı yapılsın? (Kart "yalnız bu dosya" dediği için şimdilik dokunulmadı.)

## Sonraki adım

- Normal push (`--no-verify` yok, tam gate koşar) → dev'e karşı draft PR → `gh pr checks` ile CI durumu.

**Platform beyanı:** WSL2 Linux (Ubuntu 24.04). Test kodu platformdan bağımsız; tüm koşular WSL içinde (`/home/aslan/alan/wt/ng-435`) yapıldı. macOS / Windows-yerel koşulmadı.
