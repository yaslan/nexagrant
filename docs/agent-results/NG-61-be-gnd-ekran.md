# NG-61 — Uzman rolü ekran kanıtı raporu

**Hüküm: KISMEN KANITLI.** İki ekran görüntüsü mevcut, ama görüntülerin URL'i, kullanıcısı ve veri kaynağı kayıtlı değil. Görüntü b oturum durumunu göstermiyor. Davranış kodda tanımlı (`uzman/atamalar`, `uzman/cagri/[id]`, `tests/e2e/expert-assignment.spec.ts`); bu raporda e2e koşturulmadı, bu yüzden koşu kanıtı yok.

**Platform:** WSL2 Linux (Ubuntu 24.04). Kod koşulmadı; yalnız dosyalar ve git geçmişi okundu. Mac ve Windows için koşulamadı: bu rapor süreç, yol veya kısayol koduna dokunmuyor; sayfa render'ı platforma bağlı değil ama bu rapor onu o platformlarda doğrulamadı.

## Ne yapıldı

- Worktree: `be-gnd-ng61`, dal `task/ng-61`, baş `88b9eb63`. Kod değiştirilmedi.
- Görüntüler `docs/agent-results/NG-61-evidence/` altında incelendi. Klasör git'te izlenmiyor (`??`); commit'e eklenecek.
- Her görüntü için URL, kullanıcı ve veri kaynağı repoda ve kodda arandı.
- Türkçe karakter eksikleri i18n ve test verisi açısından kontrol edildi.

## 1. Görüntülerin kaynağı

| Görüntü | URL | Kullanıcı | Veri |
|---|---|---|---|
| `a-atanmis-cagri-listesi.png` | Bilinmiyor. Koddan çıkarım: `/tr/<ws>/uzman/atamalar` | "Uzman Test" (bu ad repoda yok) | "ng61ui-assigned · Atanmis cagri" (repoda yok; seed kaynağı bilinmiyor) |
| `b-atanmamis-cagri-erisim-reddi.png` | Bilinmiyor | Bilinmiyor | Global 404 sayfası; çağrı kimliği görünmüyor |

Ayrıntılar:

- **a:** Başlık "Atandığım çağrılar" ve açıklama `messages/tr.json` içindeki `Expert.assignments` ile birebir eşleşiyor. Satır biçimi `callIdentifier · title` (`uzman/atamalar/page.tsx`). Görüntüde tek satır var; diğer çağrının listede olmadığı bu görüntüden görülemez.
- **b:** Görüntü `src/app/not-found.tsx` (global 404, "Sayfa Bulunamadı"). Üstteki "Giriş / Kayıt Ol" `src/components/PublicNavbar.tsx`'ten geliyor; bu bileşen oturum okumuyor, yani üstbilgi oturum durumuna göre değişmiyor. Bu yüzden görüntüden kullanıcının giriş yapıp yapmadığı ve atanmamış olup olmadığı çıkarılamaz.
- **ng61-pg / seed:** Repoda `ng61-pg` adı yok. E2E spec'i farklı bir seed kullanıyor: `NG61-E2E-A` ("NG61 atanmış çağrı") ve `NG61-E2E-B` ("NG61 atanmamış çağrı"). Görüntüdeki `ng61ui-assigned` ve `Atanmis cagri` bu seed'den gelmiyor. Görüntüler spec'in koşumundan değil, elle hazırlanmış bir veriden çekilmiş olabilir; bu doğrulanamadı.

## 2. Türkçe karakter eksikleri

- Görüntü a'daki başlık "Atandığım çağrılar" doğru yazılmış (ğ, ı). i18n kaynağında eksik yok.
- "Atanmis cagri" ASCII. Kaynağı test verisi: çağrı başlığı veritabanından `call.title` olarak olduğu gibi basılıyor, sayfa çevirmiyor. `messages/` içinde "Atanmis" aranınca sonuç yok. Yani eksik i18n'den değil, test verisinden geliyor.
- E2E spec'i ise Türkçe başlık kullanıyor ("NG61 atanmış çağrı"). Görüntüdeki veri spec'in verisiyle aynı değil.

## 3. Kanıtlananlar ve kanıtlanamayanlar

- **Görüntüden kanıtlanan:** Atanmış çağrı listesi sayfası render oluyor ve Türkçe başlık doğru.
- **Görüntüden kanıtlanamayan:** Atanmamış çağrının listede olmaması; atanmamış çağrıya erişimde 404. Görüntü b bir 404 gösteriyor ama kullanıcı, oturum ve çağrı kimliği bilinmiyor.
- **Kodda tanımlı (koşu kanıtı değil):** `uzman/cagri/[id]/page.tsx` atanmamış çağrıda `notFound()` çağırıyor. `expert-assignment.spec.ts` ikinci testte 404 dönmesini ve başlığın görünmemesini doğruluyor.
- **Koşulmadı:** `pnpm test:e2e` bu raporda çalıştırılmadı.

## Kanıt (ham çıktı)

```
$ git grep -n -i "ng61ui|Uzman Test|Atanmis" -- .
(sonuç yok)

$ git grep -n "Atandığım" -- .
messages/tr.json:6398:      "title": "Atandığım çağrılar",

$ git grep -n "Sayfa Bulunamadı" -- messages/tr.json
messages/tr.json:3128:    "title": "Sayfa Bulunamadı",

$ git show --stat b86540bb | tail -1
6 files changed, 309 insertions(+)

$ git status --short docs/agent-results/NG-61-evidence
?? docs/agent-results/NG-61-evidence/
```

## Değişen dosyalar

- `docs/agent-results/NG-61-be-gnd-ekran.md` (yeni)
- `docs/agent-results/NG-61-evidence/a-atanmis-cagri-listesi.png` (izlenmemiş → commit'e eklendi)
- `docs/agent-results/NG-61-evidence/b-atanmamis-cagri-erisim-reddi.png` (izlenmemiş → commit'e eklendi)

Kod dosyalarına dokunulmadı.

## Riskler

- Görüntülerin kaynağı kayıtlı değil; aynı görüntüler yeniden üretilemez.
- Görüntü b oturumu göstermiyor; "atanmamış uzman" senaryosu görüntüyle kanıtlanmadı.
- Hiçbir kanıt CI veya e2e koşusundan gelmiyor.

## Açık sorular

- Görüntüleri üreten URL, kullanıcı ve veri hazırlık adımı nedir? Repoda bu adımı yapan bir script yok.
- Atanmamış uzman için oturumlu bir ekran çekilmeli mi? Öneri: e2e koşusunun çıktısını kanıt olarak kullanmak ve görüntüye URL ile kullanıcı e-postasını yazmak.

## Sonraki adım

1. `pnpm test:e2e` ile `tests/e2e/expert-assignment.spec.ts` koşturulup ham çıktı bu rapora eklenecek (ayrı iş).
2. Görüntü yeniden çekilirse URL, kullanıcı e-postası ve çağrı kimliği kaydedilecek.

## Hüküm

KISMEN KANITLI. Görüntü a atanmış listenin çalıştığını gösteriyor; görüntü b ve kullanıcı/URL kayıtları eksik. Kod ve e2e spec'i davranışı tanımlıyor, koşu kanıtı yok.
