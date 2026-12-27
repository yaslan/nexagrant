# NG-628 5. tur — etiket kuralları (puanlamadan ÖNCE commit edilir)

Havuz: `fixtures/sedia-open-full-2026-12-27.json` → 474 aktif çağrı (4. tur ile aynı).
Etiketleyen: coe-gnd. Havuzun TAMAMI (satır 1-474) başlık + açıklama başıyla okundu (`_pool_dump.mjs` çıktısı). Kelime eşleşmesi, puan ve sözlük etiketlemede kullanılmadı.
Kısıt (dürüst not): üç yeni profilin kelimeleri, bu etiketleme öncesinde `tr-en-terms.ts` dosyası okunmuş bir oturumda yazıldı. Sözlük içeriği etiketi değiştirmez (etiket yalnız çağrı metninden), ama kör sayılmaz.

## Profil başına "ilgili" tanımı

- P7-turizm-isletme: ilgili = turizm ürün/destinasyon/konaklama konusu; sürdürülebilir, kültürel veya kıyı/su turizmi. Turizmle yalnız dolaylı ilgisi olan kültür ya da çevre çağrısı = ilgisiz.
- P8-afet-yonetimi: ilgili = afet ve kriz yönetimi, afet hazırlığı ve müdahalesi, acil durum yanıtı (UCPM gibi), afet direnci, erken uyarı. İklim uyum/direnci ya da bilimsel aşırı olay araştırması (afet yönetimi çıktısı açık değilse) = ilgisiz. Siber "hazırlık" (preparedness) = ilgisiz. Sporda "acil durum" = ilgisiz.
- P9-engelli-haklari: ilgili = engelli kişilerin hakları, engellilik, zihinsel/gelişimsel engel, bağımsız yaşam, engelli kişilere yönelik sağlık ya da istihdam. Genel "erişilebilir ulaşım" ya da genel çeşitlilik/ayrımcılık (engel odağı yoksa) = ilgisiz.

## Sınır
- Kararsız çağrılar "ilgisiz" sayılır.
- Etiketler 4. turdaki P4-P6 etiketlerine dokunmaz.
