hüküm: EKSİK — çeviri canlı çalışıyor (API translated:true, Türkçe ekran), ama DeepL sağlayıcısını gösteren log satırı ve DeepL usage önce/sonra ölçümü alınamadı; 500+ karakterlik özet liste ekranında yok
tip: runtime (canlı kanıt)
platform: Linux (WSL Ubuntu-24.04). Dev sunucusu WSL'de çalışıyor (port 3593). Windows tarafında pnpm, node_modules'ü okuyamadığı için (EISDIR) koşulamadı. DeepL/çeviri kodunda platforma bağlı yol yok (src/lib/translation.ts saf HTTP + fetch).

# NG-493 — be-gnd canlı kanıt raporu (DeepL Türkçe çeviri)

Kart: TASK-MXDOZVTCSBB1L · Dal: task/ng-493 · Worktree: `/home/aslan/alan/FONBRIDGE-ng493` (HEAD bf6a7fa7)
Test verisi: yalnız izole DB `fabrika_test_ng493`. Canlı veri yok. Canlı SEDIA API'si okundu (salt okuma).

## Ne yapıldı

1. Worktree ve izole DB doğrulandı. `ng493-pg` konteyneri `127.0.0.1:56493` üzerinde, veritabanı `fabrika_test_ng493`.
2. Bağımlılıklar WSL içinde `pnpm install --frozen-lockfile` ile kuruldu. Windows tarafındaki `pnpm dev` `node_modules` symlink'lerinde EISDIR verdi; bu yüzden Next doğrudan `./node_modules/.bin/next dev -p 3593` ile başlatıldı.
3. Dev sunucusu 3593'te çalışıyor (`/tr` → HTTP 200). Sunucu, ekran kanıtı için açık bırakıldı; kapatma, kod kararı netleşince yapılacak.
4. Demo girişi (`DEMO_LOGIN_ENABLED`, süreç env'inde) ile Platform Yöneticisi oturumu açıldı; `/tr/default/cagrilar?q=climate&status=OPEN` sayfası yüklendi.
5. Karakter sayısı kanıtı için SEDIA'dan 500+ karakterli çağrı aranmaya devam ediyor; liste satırlarında açıklama yok (açıklama "Detaylar" bağlantısının arkasında).

## Kanıt (ham çıktı)

Dev sunucu logu (çağrılar isteği, 3593 — `/tmp` değil, scratchpad `ng493-dev3.log`):

```
[INFO] [SediaAdapter] Fetching page 1/1, size=4
[INFO] [SediaAdapter] Total fetched: 4 topics across 1 pages
 GET /api/cagrilar?q=climate&lang=tr&limit=4&status=OPEN 200 in 1843ms
...
[INFO] [SediaAdapter] Total fetched: 20 topics across 1 pages
 GET /api/cagrilar?q=climate&status=OPEN&type=1&lang=tr&page=1&limit=20 200 in 10.5s
```

Çeviri sonucu (`/api/cagrilar?q=climate&lang=tr&limit=4&status=OPEN`): `"translated":true,"translationPartial":false`; başlık ve açıklama Türkçe (EMFAF-2027-PIA-ScientificAdviceFisheries).

Liste ekranı (`/tr/default/cagrilar`, climate, Açık Çağrılar, 20 sonuç):
- Ekran görüntüsü: `C:\Users\aslan\AppData\Local\Temp\agentdesk-images\run-33892-1796587171221\agentdesk-browser-1796681129302-13-screenshot.png` (kartlara iliştirildi: TASK-MXDOZVTCSBB1L kapak, TASK-MXDM3ZYF941ER).
- Sayfa "SEDIA Canlı API Bağlantısı Etkin" gösteriyor; "Devamı İngilizce: çeviri kotası, uzunluk sınırı ya da zaman aşımı nedeniyle bazı metinler özgün dilde gösteriliyor" notu görünüyor.
- Metin okuması (readMain): bazı başlıklar Türkçe ("Yükseköğretimde Kapasite Geliştirme: …"), bazıları İngilizce kalmış ("Capacity Building in Higher Education: Middle East", "Pillar II …" vb.). Çeviri kısmen.

DB durumu (izole `fabrika_test_ng493`, önceki ölçüm):

```
topics | over500 | empty
  20   |    0    |  20
calls: 20
```

Bu DB'deki konuların açıklaması boş; liste SEDIA'dan geldiği için DB ölçümü çeviri kanıtı değildir.

## Yapılamayanlar (bloke)

- **Sağlayıcı log satırı (anahtarsız):** Başarılı çeviri yolunda sağlayıcıyı (DeepL/MyMemory) gösteren log yok; `src/lib/translation.ts` yalnız DeepL 403'te uyarı yazıyor. Log kanıtı, kod değişikliği (bilgi logu) onaylanınca alınabilir.
- **DeepL usage önce/sonra ölçümü:** Usage uç noktası anahtar gerektiriyor. `.env` harness izin kuralıyla okumaya kapalı; anahtar değeri hiçbir yerde yazdırılmadı. Sayı yok.
- **500+ karakterli özet:** Liste ekranında özet yok; açıklama detay sayfasında. Kodda detay sayfasının çevirisi çağrılmıyor (çeviri yalnız liste rotasında); bu yüzden detay sayfasında Türkçe özet beklenemez. Bu bir kod/kapsam kararı.

## Değişen dosyalar

- `docs/agent-results/NG-493-be-gnd-evidence.md` (bu rapor). Kod değişikliği yok.
- Kartlara ekran görüntüsü iliştirildi (kod/dosya değişikliği değil).

Ağaçta bu oturumdan bağımsız `.claude/`, `.gemini/`, `.qwen/` altında mod-only (`Function not implemented`) farkları var; içerik farkı yok; dokunulmadı.

## Riskler

- DeepL kodunun gerçek servis davranışı (456/429/5xx yolları, parçalı çeviri) canlı olarak doğrulanmadı; yalnız birim testleri ve kodla.
- `translated:true` çevirinin yapıldığını gösteriyor ama sağlayıcının DeepL olduğunu göstermiyor; MyMemory fallback olabilir.
- Çeviri kısmen tamamlandı (bazı başlıklar İngilizce kaldı); sebep (kota / uzunluk / zaman aşımı) kanıtlanmadı. Yanıt süresi 10,5 sn.

## Açık sorular

1. Sağlayıcı kanıtı için sunucu loguna anahtarsız bir bilgi satırı (ör. `translation: provider=deepl|mymemory`) eklenip ayrı bir commit ile mi ilerleyelim? Onay gelmeden kod değiştirilmedi.
2. Anahtarın dolu olduğunu ve DeepL usage önce/sonra sayısını lider ya da patron doğrulayacak mı?
3. Kanıt için detay sayfasında Türkçe özet mi isteniyor (kapsam genişler), yoksa liste ekranı kanıtı yeterli mi?

## Sonraki adım

- Onay gelirse: log satırını ekle, sunucuyu yeniden başlat, `/api/cagrilar` ile log'u yakala, usage ölçümünü lider yapsın, sonra sunucuyu kapat ve ağacı temizle.
- Kart `review`'da; "Anahtar girildikten sonra Türkçe ekran kanıtı" DoD maddesi henüz işaretlenmedi.
