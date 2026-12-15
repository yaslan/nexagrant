# NG-486 — CANLI7-A3: 500 karakterden uzun çağrı özetinin parçalı çevirisi

hüküm: Kısmen bitti: kod ve birim testleri tamam; DoD'daki Türkçe ekran görüntüsü ve canlı kanıt, MyMemory ücretsiz kotasının bu IP'de tükenmiş olması nedeniyle alınamadı.
platform: Linux (WSL Ubuntu-24.04) üzerinde koşuldu. mac ve Windows'ta koşulamadı: değişiklik saf TypeScript ve HTTP çağrısı, platforma bağlı kod yolu yok.

## Kapsam ve karar

- Ajan: coe-gnd · Kart: TASK-MXDM3ZYF941ER (NG-486) · Dal: `task/ng-486` (origin/dev tabanlı, izole worktree `~/alan/FONBRIDGE-NG-486`).
- Kök neden: `src/lib/translation.ts` içinde `if (topic.description && topic.description.length < 500)`. 500+ karakterlik özet hiç çevrilmiyordu.
- Çeviri servisi LLM değil: MyMemory ücretsiz API'si. CLAUDE.md'deki `src/lib/llm.ts` / `AiUsageLog` / kredi kuralı bu yol için geçerli değil; kart "LLM değilse aynı kalıbı koru" dediği için mevcut kalıp (`translateTextOrNull`, önbellek, eşzamanlılık sınırı, kota duraklatma) korundu. Prompt kullanılmıyor, `renderPrompt` gerekmiyor.
- Parçalama sınırı: MyMemory ücretsiz katmanı uzun sorguyu reddediyor (`QUERY LENGTH LIMIT EXCEEDED`); eski 500 eşiği bu sınırdan geliyordu. Parça üst sınırı 400 karakter (`TRANSLATION_CHUNK_MAX_CHARS`).
- Maliyet üst sınırı: açıklama başına 4000 kaynak karakter (`TRANSLATION_DESCRIPTION_MAX_CHARS`). Aşan kısım İngilizce kalır ve `overBudget` olarak sayılır.
- Yapılandırılabilirlik: `translateTopicsBatch(topics, lang, signal, { chunkMaxChars, descriptionMaxChars })`. Ortam değişkeni eklenmedi (`src/lib/env.ts` kuralı için ayrıca bir ihtiyaç yok).
- Önbellek: parça başına mevcut `translationCache` (süreç içi, 5000 giriş üst sınırı). Aynı açıklama ikinci kez gelirse ağ çağrısı yapılmaz.
- Şema değişikliği yok. Push yok. `pnpm gate` koşulmadı (kapı kuyruğu liderde).

## Ne yapıldı

1. `splitForTranslation(text, maxChars)`: cümle sınırında paketler, tek başına çok uzun cümleyi kelime sınırında keser. Sıra korunur.
2. `translateDescription(...)`: parçaları sırayla çevirir (`Promise.all` sonuç sırasını korur), birleştirir; kayıp parça İngilizce kalır ve `missed` sayılır.
3. `translateTopicsBatch`: açıklama koşulu `length < 500` kaldırıldı; dönüş tipine `overBudget` eklendi. `untranslated` semantiği aynı: route'un `batch.untranslated === 0` kapısı değişmedi.
4. Route `src/app/api/cagrilar/route.ts` değişmedi (3 argümanla çağırmaya devam ediyor).

## Değişen dosyalar

- `src/lib/translation.ts` (+113 / −6)
- `tests/translation-chunks.test.ts` (yeni, 8 test)
- `docs/agent-results/NG-486-coe-gnd.md` (bu rapor)

## Kanıt (ham çıktı)

Birim ve ilgili mevcut testler (5 dosya):

```
 Test Files  5 passed (5)
      Tests  55 passed (55)
```

Kapsam: `translation-chunks` (yeni), `translation`, `translation-bounds`, `translation-quota`, `api/cagrilar-hardening`.

Lint (`npx eslint src/lib/translation.ts tests/translation-chunks.test.ts`): `LINT_EXIT=0`.

Tip denetimi (`pnpm db:generate` sonrası `pnpm typecheck`): `TC_EXIT=0`, `$ tsc --noEmit`, hata yok.

Gerçek ağ çağrısı (MyMemory'ye canlı istek, 1445 karakterlik açıklama):

```
description length: 1445 pieces: 4
untranslated: 4 overBudget: 0
description starts: Sentence 0 describes one concrete part of the funding call ... (İngilizce kaldı)
```

MyMemory ham yanıtı (aynı IP, bugün):

```
MYMEMORY WARNING: YOU USED ALL AVAILABLE FREE TRANSLATIONS FOR TODAY. NEXT AVAILABLE IN 24 HOURS ...
```

Yorum: parçalama ve ağ yolu çalışıyor (4 parça üretildi, 4 istek gitti), ancak kota dolu olduğu için hiçbir parça çevrilemedi. Route bu durumda listeyi İngilizce bırakır (`translated: false`), bu eski davranışla aynı.

## DoD durumu

- [ ] 500+ karakter özet Türkçe görünüyor (ekran görüntüsü): **alınamadı**. Kota dolu. Yapılacak: kota yenilendikten sonra (veya ücretli katman/anahtar ile) aynı çağrıyı koşup arayüz ekran görüntüsü almak.
- [x] Kredi/AiUsageLog: **uygulanamaz**. Çeviri LLM değil, kredi düşmez ve `AiUsageLog` yazılmaz. Doğrulama: ikinci çağrıda ağ çağrısı sayısı değişmiyor (birim test "cache hit, no new calls").
- [x] İkinci açılışta yeniden çeviri yok: birim testle kanıtlandı (süreç içi önbellek).
- [x] lint + typecheck + test yeşil (yukarıdaki kanıt).
- [ ] İnceleme ONAY, PR dev'e: henüz yapılmadı (kart akışı).

## Riskler

- **Süreç içi önbellek:** çeviriler sunucu yeniden başlatılınca kaybolur. Kalıcı önbellek (DB tablosu) şema değişikliği gerektirir; kural gereği bu görevde yapılmadı, DUR ve raporlandı.
- **Kota:** ücretsiz MyMemory kotası dolunca tüm liste İngilizce kalır. Bu görevle değişmedi; ancak NG-486'nın "Türkçe görünsün" hedefini ücretsiz katman ile üretimde garanti edemez.
- **overBudget notu:** kart "devamı İngilizce" notu istiyor. Bu not UI'da henüz yok. Şu an `overBudget > 0` olan açıklama route'ta `translated: true` sayılır; yani kısmen İngilizce bir özet kullanıcıya sessizce Türkçe gibi gösterilebilir. Bu, kartın madde 4'ünün eksik kalan kısmı.
- Kenar: MyMemory parça çevirisinde bağlam kaybı olabilir (cümle ortasında kesilen bağlaçlar). Parçalar cümle sınırında olduğu için risk düşük, ama kalite kontrolü gerekir.

## Açık sorular

- Overbudget/İngilizce kalan kısım için UI notu: `t('...')` anahtarı tr+en'e eklenip kartın arayüzünde mi gösterilsin? Öneri: evet; route yanıtına `descriptionTruncated` alanı eklenip arayüzde tek satır not. Şema değişikliği gerektirmez, ama UI kapsamı NG-486 dışında kalabilir: lider kararı.
- Kalıcı çeviri önbelleği (DB) gerekli mi? Şema değişikliği gerektirdiği için karar lidere bırakıldı.

## Sonraki adım

1. Lider: kapı (`pnpm gate`) kuyruğu; bu dal için gate koşulmalı.
2. Kota yenilenince canlı/yerel uçtan uca kanıt: `pnpm dev` + arayüzde 500+ karakterlik özet, ekran görüntüsü.
3. `overBudget` notu için karar (yukarıdaki açık soru).
