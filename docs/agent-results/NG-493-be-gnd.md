# NG-493 — Çeviriye DeepL API Free sağlayıcısı (be-gnd)

**hüküm:** TAMAM — DeepL sağlayıcısı, env, MyMemory düşüşü ve birim testleri yazıldı; `pnpm lint` + `pnpm typecheck` + hedefli vitest yeşil. Gerçek DeepL çağrısı YAPILMADI (anahtar yok). Canlı Türkçe ekran kanıtı, anahtar girildikten sonra yapılacak. Gate koşulmadı (lider).

**platform:** Linux (WSL Ubuntu 24.04 üzerinde doğrulandı). Windows ve macOS'ta koşulmadı. Kod platforma bağlı değil: süreç, dosya yolu ya da kabuk çağrısı yok, yalnız `fetch` ve `process.env` (env.ts üzerinden).

## Ne yapıldı

- `src/lib/env.ts`: opsiyonel `DEEPL_API_KEY` (boş = yok). `process.env` doğrudan okunmuyor, `env` üzerinden.
- `src/lib/translation.ts`:
  - Anahtar varsa önce DeepL: `POST` form (`text`, `source_lang=EN`, `target_lang=TR`), başlık `Authorization: DeepL-Auth-Key <anahtar>`.
  - Uç nokta: `:fx` ile biten anahtar `https://api-free.deepl.com/v2/translate`, diğerleri `https://api.deepl.com/v2/translate`.
  - DeepL 456 veya 429 dönerse DeepL 10 dakika duraklatılır (`DEEPL_QUOTA_PAUSE_MS`). 5xx, ağ hatası, boş yanıt: o çağrı için MyMemory'ye düşülür, DeepL duraklatılmaz.
  - MyMemory yolu (kota duraklatma, probe, parçalama, önbellek, "devamı İngilizce" notu) değişmedi.
  - Anahtar yalnız `Authorization` başlığında gider. DeepL hataları yutulur, hiçbir log ya da hata mesajına yazılmaz.
- `.env.example`: boş `DEEPL_API_KEY=` satırı ve iki açıklama satırı.
- `docs/RELEASE_CHECKLIST.md` §2.3: `DEEPL_API_KEY` satırı (davranış ve anahtar güvenliği notu).
- `tests/translation-deepl.test.ts`: 13 birim testi. `fetch` sahte, `env` mock'lu, gerçek servise çağrı yok.

## Kanıt (ham çıktı)

Kırmızı (yeni testler, DeepL öncesi `translation.ts`/`env.ts` = base 93c06f62 üzerinde):
```
Test Files / Tests: 13 failed (13)
× a Free key (ends in :fx) goes to the Free host
× calls DeepL with the key in the header, EN to TR, and returns its text
× after a 456, DeepL is paused: the next text goes to MyMemory without a DeepL call
× no console output and no thrown message contains the key ...
TypeError: resetDeeplPause is not a function
```
(Not: base'de `resetDeeplPause` export'u yok; bu yüzden 13 testin tamamı düşüyor. Davranış testlerinin kırmızılığı bu hatadan bağımsız değil, ama ayrı ayrı kanıtlanmadı.)

Yeşil (kendi sürüm):
```
✓ tests/translation-deepl.test.ts (13 tests)
✓ tests/translation-quota.test.ts (6 tests)
✓ tests/translation-chunks.test.ts (14 tests)
✓ tests/translation.test.ts (2 tests)
✓ tests/translation-bounds.test.ts (5 tests)
Test Files 5 passed (5) · Tests 40 passed (40)
```

Lint ve typecheck:
```
pnpm lint       -> exit 0 (eslint)
pnpm typecheck  -> exit 0 (0 error TS, pnpm db:generate sonrası)
```

Ek: `tests/api/cagrilar-*.test.ts` (10 dosya) koşuldu: 94 geçti, 9 kaldı. Kalanlar `tests/api/cagrilar-cache.test.ts` içinde ve hepsi `MissingDatabaseUrlError: DATABASE_URL is not set` (worktree'de `.env` yok). Sahte `DATABASE_URL` ile de düşüyor. Bu test `@/lib/translation`'ı mock'luyor, dolayısıyla bu değişikliğin nedeni değil. Gate'te (DB ayaklıyken) doğrulanmalı.

git show --stat (kod commit'i):
```
4eb9ea55 feat(translation): DeepL API Free as first provider, MyMemory fallback (NG-493)
 .env.example                    |   3 +
 docs/RELEASE_CHECKLIST.md       |   2 +
 src/lib/env.ts                  |   8 ++
 src/lib/translation.ts          |  86 ++++++++++++++++
 tests/translation-deepl.test.ts | 219 ++++++++++++++++++++++++++++++++++++++++
 5 files changed, 318 insertions(+)
```

## Değişen dosyalar

- `src/lib/env.ts`, `src/lib/translation.ts`, `tests/translation-deepl.test.ts`, `.env.example`, `docs/RELEASE_CHECKLIST.md`.
- Dal `task/ng-493` (`task/ng-486` 93c06f62 üstüne), worktree `~/alan/FONBRIDGE-ng493`. Push YAPILMADI.

## Riskler

- Kota dolu DeepL'e her 10 dakikada bir istek gider (tek deneme), sonra MyMemory. Kabul edilebilir; duraklatma süresi sabit.
- DeepL'in kendi `source_lang`/`target_lang` kodları varsayıldı (`EN`, `TR`). Gerçek anahtarla doğrulanmadı.
- DeepL hatası sessiz (log yok). Hatanın görünürlüğü, MyMemory de başarısız olursa `untranslated` sayacı üzerinden.
- `cagrilar-cache` testleri bu worktree'de DB olmadan koşmuyor (yukarıda).

## Açık sorular

- Yok. Anahtar patron tarafından girilecek; girildikten sonra 500+ karakter özetin Türkçe ekran görüntüsü (DoD 5) alınacak.

## Sonraki adım

1. Lider gate'i koşar (`pnpm gate`); `cagrilar-cache` testleri o ortamda doğrulanır.
2. CRW2 incelemesi (ONAY).
3. Anahtar girildikten sonra canlı kanıt.
