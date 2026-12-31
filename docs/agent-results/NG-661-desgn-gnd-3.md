hüküm: Kod değiştirilmedi. 360 px'te dört sekme, Segoe UI'da (Windows'un gerçek yazı tipi) Türkçe etiketlerle tek satıra sığıyor; İngilizce'de seçili "Documents" sekmesi 4,5 px taşıyor. Eşik ölçüme dayanarak indirilemedi (3. adım), iki seçenek aşağıda, karar patronda. ng13-call-detail.spec.ts:285 kırmızı kalıyor, beklenti gevşetilmedi.
tip: karar
okur: kullanıcı (patron), frontend (fe-gnd)
tasarım: ng-661-sekme-serit
sürüm: 3
platform: Linux (WSL Ubuntu-24.04, headless Chromium/Playwright). Windows'un Segoe UI ve Verdana dosyaları /mnt/c/Windows/Fonts'tan yüklendi. Yerel Windows Chrome ve macOS bu oturumda koşulamadı (makinede yerel tarayıcı oturumu yok); macOS'ta gövde yazısı -apple-system (SF) olduğu için genişlikler farklı olur, ölçülmedi.
commit: bu raporu taşıyan commit. Hash `D:\agentdesk/docs/agent-results/NG-661-desgn-gnd-3-2.md` dosyasında ve sohbet mesajında.

# NG-661 · Çağrı detayı sekme şeridi, 360 px ölçümü

## Neden 2x2 oluyor (kök neden)
- `src/components/ui/Tabs.tsx` 2x2 düzenini `@max-[299px]:grid-cols-2` ile seçiyor: şerit 300 px'in altına inince dört sekme iki satıra geçiyor.
- NG-661 (`f4137c15`) kenar boşluğunu 2 px'ten 16 px'e çıkardı. Kart çerçevesi: `p-6` (24 px) + 1 px kenarlık. 360 px ekranda şerit = 360 − 2·(16 + 1 + 24) = **278 px** (kart kenarı x=41, ekran karesiyle doğrulandı). Kenar boşluğu 2 px iken aynı hesap 306 px veriyordu (hesap, ölçülmedi).
- Yani 278 px < 300 px eşiği: ölçülen 2x2 bu yüzden.

## Ölçüm 1 · Mevcut kod (ham geometri)
Kaynak: geçici e2e spec, `call-detail` sayfası, TR ve EN, her sekme seçiliyken.

| Genişlik | Şerit (px) | Düzen | Sekme genişliği | Satır | Yatay taşma | Min. yükseklik |
|---|---|---|---|---|---|---|
| 320 | 238 | 2x2 | 119 | 2 | yok | 48 |
| 360 | 278 | 2x2 | 139 | 2 | yok | 48 |
| 390 | 308 | 4 sütun | 77 | 1 | yok | 56 |
| 1280 | 766 | 4 sütun (esnek) | 62–153 | 1 | yok | 44 |

Ham çıktı (360 px, TR, Özet seçili): `strip=278 cols=139px 139px rows=2 minH=48 kesik=yok disari=0 docOverflow=false`.

## Ölçüm 2 · Metin genişliği (asıl kanıt)
`scrollWidth > clientWidth` ile kesilme ölçümü güvenilir değil: ortalanmış taşma sol tarafa çıkınca kaydırılabilir alan sayılmıyor. Bu yüzden sınır, metnin canvas `measureText` genişliğiyle (13 px, `text-[13px]`) hesaplandı. Yazı tipleri `@font-face` ile Windows dosyalarından yüklendi ve `loaded` durumu doğrulandı.

| Metin | Segoe UI 400 | Segoe UI 600 (seçili) | Verdana 400 | Verdana 600 (seçili) |
|---|---|---|---|---|
| Documents | 65 | **70** | 74 | 83 |
| Değişiklik | 54 | 61 | 65 | 71 |
| geçmişi | 44 | 47 | 51 | 56 |
| Değişiklik geçmişi | 102 | 112 | 121 | 131 |

Dört sütunda sekme içerik genişliği = sütun − 4 px (`px-0.5`). 360 px'te sütun = 278/4 = 69,5 → içerik **65,5 px**.

Sonuç (360 px, dört sütun):
- **Segoe UI, TR:** sığıyor. En geniş sözcük "Değişiklik" 61 px < 65,5 px.
- **Segoe UI, EN:** "Documents" seçiliyken 70 px > 65,5 px → 4,5 px taşıyor. Seçili değilken 65 px, sınırda.
- **Verdana stresi (NG-405 yöntemi), TR:** "Değişiklik" 71 px > 65,5 px, sığmıyor.
- **Verdana stresi, EN:** "Documents" 83 px, sığmıyor.

Segoe UI EN için dört sütun gereken şerit genişliği ≥ 70 + 4 = 74 px sütun → ≥ 296 px şerit → 360 px ekranda 18 px eksik.

## Ölçüm 3 · Tarama (yalnız sınır, ikincil)
Kenar boşluğu sabitken dört sütun zorlanıp 300–400 px arası tarandı. Bu tarama `scrollWidth` kullandığı için ortalanmış taşmayı kaçırıyor: Segoe UI EN'de 286 px şeritte "temiz" görünüyor, ama metin genişliği 70 px > 67,5 px içerik. Yani bu tarama eşik için kullanılamaz; eşik Ölçüm 2'den çıkarıldı.

## Kare (ekran görüntüsü, şu anki kod, Segoe UI)
- `docs/agent-results/NG-661-desgn-gnd-3-ekler/tr-360-segoe.png`: 360 px TR, 2x2 (kart kenarı x=41 → 16 px kenar boşluğu doğru).
- `docs/agent-results/NG-661-desgn-gnd-3-ekler/en-360-segoe.png`: 360 px EN.
- `docs/agent-results/NG-661-desgn-gnd-3-ekler/tr-320-segoe.png`: 320 px TR, 2x2 (korunmalı).
Not: Kareler dev modu göstergesini (sol alt "N") içerir; sekme şeridi etkilenmiyor.

## Karar: kod değiştirilmedi
3. adım gereği eşik değiştirilmedi: 360 px'te EN "Documents" kesiliyor. Eşiği 2x2'den dört sütuna indirmek etiketi kesip "etiketler kesilmez" kabulünü bozardı. ng13 spec'in "300 px" yorumu ve beklentisi de olduğu gibi bırakıldı.

## Seçenekler (patron kararı)
**Seçenek 1 (önerim): kart iç boşluğu ve sekme yatay boşluğu.** Telefonda kartın `p-6` → `p-4` (24 → 16 px) ve sekmenin `px-0.5` → `px-0`. Şerit 294 px, sütun 73,5 px, sekme içeriği 73,5 px ≥ 70 px (Segoe UI EN "Documents" seçiliyken sığıyor, 3,5 px pay). 16 px kenar boşluğu korunur, 320 px 2x2 kalır, 390 px değişmez. Verdana stresinde yine sığmaz (83 px). Bedel: kart iç boşluğu ekranın her yerinde değil ama bu karttan etkilenen tüm ekranlar gözden geçirilmeli.
**Seçenek 2: 360 px'te 2x2 kalsın.** "Tek satır" beklentisi 390 px ve üstü için tutulur; NG-405 kararının 360 px kısmı patronca değiştirilir. Kod değişikliği yok, `ng13-call-detail.spec.ts:285` ve yorumu güncellenir. Bu seçenek "dört sekme tek satırda" kararını bozar.

Önerim Seçenek 1. Onay gelirse fe-gnd uygular; Verdana stresi ayrı bir karar olarak kalır.

## Adım 4 · Aynı kök neden (yalnız rapor)
`src/` içinde `@min-[…]` ve `@max-[…]` yalnızca `src/components/ui/Tabs.tsx` satır 18–22'de. Başka container eşiği yok. Ayrıca `min-w-[…]`, `w-[…px]`, `max-w-[…px]` 17 dosyada geçiyor (`UserMenu.tsx`, admin sayfaları, `(app)/[workspace]/calls/page.tsx`, `pipeline/board.tsx` ve diğerleri). Bunlar yalnız statik tarandı; 360 px'te ölçülmedi.

## Doğrulama (bu oturum)
- `tests/ui-primitives.test.tsx` + `tests/mobile-edge-gutter.test.ts`: **26/26 geçti** (kod değişmediği için taban çizgisi).
- `tests/e2e/ng13-call-detail.spec.ts`: değişmedi. Bilinen durum (push logu): 285. satır, 360 px'te tek satır beklentisi, beklenen 1 gelen 2. Bu oturumda tam spec koşulmadı; geçici ölçüm spec'i koşuldu ve silindi.
- Lint/typecheck: kod değişmediği için koşulmadı.
- Geçici dosyalar temizlendi: `tests/e2e/ng661-measure-tmp.spec.ts` yok. Ölçüm JSON'ları `~/ng661edge-logs/` altında.
- Tam `pnpm gate` koşulmadı (makinede ng-681 gate'i var, sıra liderde).

## Riskler
- Verdana stresi (NG-405 yöntemi) hem iki seçenekte hem bugünkü kodda dört sekmeyi 360 px'e sığdırmaz. NG-405 raporundaki "Documents yok" sonucu bu ölçümle uyuşmuyor (Verdana 400'de 74 px > 71 px içerik). O ölçümün koşulu (seçim durumu, yazı yüklemesi) bilinmiyor; doğrulanamadı.
- Ölçüm WSL'de yapıldı; yerel Windows Chrome'da kayma olabilir (metin şekillendirme farkları birkaç px).
- `scrollWidth` tabanlı e2e kontrolü ("clipped") ortalanmış taşmayı kaçırabilir. Düzeltme önerisi: metin `Range` genişliğini sekme içeriğiyle karşılaştırmak. Bu oturumda test değiştirilmedi.

## Açık sorular
1. Seçenek 1 (kart `p-6` → `p-4`, sekme `px-0`) onaylanır mı? Hangi ekranlarda aynı kart var?
2. Verdana stresi (Windows'ta varsayılan olmayan yazı) için ayrı bir kabul kriteri konacak mı?

## Sonraki adım
- Patron seçimi gelince fe-gnd uygular; `Tabs.tsx` eşiği ve `tests/ui-primitives.test.tsx` güncellenir; ng13 spec ve 320/360/390 kareleri yeniden alınır.
- Seçenek 2 seçilirse ng13 spec'in 360 px bölümü ve yorumu değişir.

## Kanıt (ham çıktı)
```
Ölçüm 1 (360, mevcut kod, TR): strip=278 cols=139px 139px rows=2 minH=48 kesik=yok docOverflow=false
Ölçüm 2 (canvas, 600 13px): Segoe Documents=70 Değişiklik=61 | Verdana Documents=83 Değişiklik=71
Eşik: içerik = 278/4 − 4 = 65.5 px; Segoe EN Documents(seçili) 70 > 65.5
Font durumu: SegoeStress 400/600-700 loaded; VerdanaStress 400/600-700 loaded
ui-primitives + mobile-edge-gutter: 26 passed
```
