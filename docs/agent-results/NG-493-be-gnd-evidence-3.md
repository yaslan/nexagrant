hüküm: EKSİK — DeepL sağlayıcı kanıtı alındı (log: provider=deepl) ve Türkçe liste ekranı kanıtlandı; ama DeepL usage önce/sonra ölçümü yapılamadı (anahtar okunamıyor, lider ölçmeli) ve 500+ karakterlik özet liste ekranında yok
tip: runtime (canlı kanıt)
platform: Linux (WSL Ubuntu-24.04). Windows'ta pnpm node_modules'ü okuyamadığı için (EISDIR) dev sunucusu koşulamadı. Çeviri kodu saf HTTP + fetch; platforma bağlı yol yok.

# NG-493 — be-gnd kanıt ek raporu 3 (DeepL sağlayıcı logu)

Kart: TASK-MXDOZVTCSBB1L · Dal: task/ng-493 · Worktree: `/home/aslan/alan/FONBRIDGE-ng493`
Önceki raporlar: `NG-493-be-gnd-evidence.md` (orijinal, değişmedi) ve `NG-493-be-gnd-evidence-2.md`.
Test verisi: canlı SEDIA API'si (salt okuma); izole DB `fabrika_test_ng493`. Anahtar okunmadı, yazdırılmadı.

## Ne yapıldı

1. Çeviri başarı yollarına sağlayıcı bilgi logu eklendi (`src/lib/translation.ts`): `translation: provider=deepl|mymemory target=TR chars=N`. Metin ve anahtar loga yazılmıyor. Commit: ayrı commit (bkz. Değişen dosyalar).
2. Birim testleri: `translation-*.test.ts` (5 dosya) orijinal dosyayla da aynı 8 testte başarısız (`translation-quota`, `translation-deepl` vb.) → değişiklikten bağımsız, önceden var olan durum. Değişiklik sonrası 41/49 geçti; orijinalde de 41/49.
3. eslint `src/lib/translation.ts`: hata çıktısı yok.
4. Dev sunucusu yeniden başlatıldı (3593), tarayıcıda `/tr/default/cagrilar?q=climate&status=OPEN` açıldı, log'a bakıldı.
5. Sunucu kapatıldı; port 3593 boş.

## Kanıt (ham çıktı)

Dev sunucu logu (`ng493-dev4.log`, `/api/cagrilar` isteği sırasında):

```
[INFO] translation: provider=deepl target=TR chars=293
[INFO] translation: provider=deepl target=TR chars=238
[INFO] translation: provider=deepl target=TR chars=324
...
[INFO] translation: provider=deepl target=TR chars=347
 GET /api/cagrilar?q=climate&status=OPEN&type=1&lang=tr&page=1&limit=20 200 in 7.7s
```

- `provider=mymemory` satırı yok. DeepL 403 dönseydi uyarı + MyMemory satırı olurdu; bu yüzden çeviriler DeepL'den geldi.
- Önceki turda: `translated:true`, `translationPartial:false` (status=OPEN, 4 sonuç).

Liste ekranı: `/tr/default/cagrilar` Türkçe; ekran görüntüsü kartlara iliştirildi (TASK-MXDOZVTCSBB1L kapak, TASK-MXDM3ZYF941ER ek). Bu ekran, bu turdaki sunucu çalışmasından önce alındı; "Devamı İngilizce" notu görünüyordu. Bu turda yeni ekran görüntüsü alınmadı.

## Yapılamayanlar (bloke)

- **DeepL usage önce/sonra:** Usage uç noktası anahtar istiyor; `.env` okuma izni yok. Lider DeepL panelinden önce/sonra karakter sayısını ölçmeli. Sayı yok.
- **500+ karakterlik özet:** Liste satırında açıklama yok. Açıklama detay sayfasında ve detay sayfasının çevirisi kodda çağrılmıyor. Kapsam kararı gerekiyor.

## Değişen dosyalar

- `src/lib/translation.ts` — iki bilgi logu (DeepL ve MyMemory başarı yolu). Ayrı commit.
- `docs/agent-results/NG-493-be-gnd-evidence-3.md` — bu rapor. Ayrı commit.

Ağaçta `.claude/`, `.gemini/`, `.qwen/` altında bu işten bağımsız mod-only farklar var; dokunulmadı.

## Riskler

- DeepL'in 456/429/5xx yolları canlı olarak doğrulanmadı (birim testleri + kod).
- Log satırı her çevrilen metin için yazılıyor (bir istekte ~20 satır). Gürültülü; istenirse toplu log'a çevrilebilir.
- Birim testlerindeki 8 önceden var olan başarısızlık bu işe ait değil ama ayrı bir borç.

## Açık sorular

1. DeepL usage önce/sonra ölçümünü lider mi yapacak?
2. Detay sayfasında Türkçe özet kapsam dahilinde mi? Değilse liste kanıtı yeterli kabul edilir mi?

## Sonraki adım

- Lider usage sayısını verirse ve detay kapsamı için karar çıkarsa kart kapanabilir. Kart `review` durumunda; "Anahtar girildikten sonra Türkçe ekran kanıtı" DoD maddesi lider kararı beklenerek işaretlenebilir.
