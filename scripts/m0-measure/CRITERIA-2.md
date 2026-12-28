# M0 çağrı puanlama — Faz A 3. tur kriterleri (CRITERIA-2)

Bu belge puanlamadan ÖNCE commit edilir. Kabul kriteri 1. turdan DEĞİŞMEDİ.

## Havuz
- Kaynak: `fixtures/sedia-open-full-2026-12-27.json` (SEDIA, OPEN + FORTHCOMING, 1065 kayıt, 0 hata, 0 şema sapması, 11 sayfa).
- Aynı çağrının iki kopyası (ERASMUS-EDU-2022-ECHE-CERT-FP) tekilleştirildi → 1064.
- Tüm son tarihleri geçmiş çağrılar çıkarıldı (fetchedAt 2026-12-27T17:56Z): 590.
- Son tarihi OLMAYAN çağrı: 0 (ayrıca sayıldı).
- Aktif havuz: **474** çağrı (`pool-prep` sırası).
- Eski 300'lük örnek (`fixtures/sedia-open-2026-12-27.json`) dokunulmadı.

## Geçme kriteri (1. turdan aynen)
Her profil × dil (TR/EN) için:
1. İlk 10'da en az **7** ilgili çağrı, VE
2. ortalama(ilk 10 puan) − medyan(tüm aktif havuz puanı) **≥ 20**.

## Etiketler (labels-full/)
- Etiket kaynağı: başlık + açıklamanın başı, puan değerine KÖR okundu.
- İlgililik tanımı profil başına `rule` alanında yazılı.
- Sayılar: P1 = 71, P2 = 25, P3 = 39 ilgili çağrı.
- Etiket listesinin kimlik kontrolü: üç dosyadaki tüm kimlikler havuzda var.
- Etiketler 1. turdaki `labels/` dosyalarına DOKUNMAZ; 3. tur etiketleri ayrı klasörde.

## Kural v1 (değişmez)
`src/lib/scoring/call-rule-score.ts`, sürüm `call-rule-1`. Ağırlıklar: ülke 25, başvuran tipi 15, TRL 20, konu 40. Bilinmeyen kriter dışlanır ve bilinen ağırlığa normalize edilir. Engelli kriter ranktan sonra gelir. Güven: bilinen ağırlık ≥ 50. Konu tam puanı: 3 anahtar kelime isabeti. Glossary (`tr-en-terms.ts`) opsiyonel.

## Kural v2 — TANIM (round-2 sonuçları GÖRÜLDÜKTEN SONRA tasarlandı)
v2, v1'in kod yoluna DOKUNMAZ; yeni dosya `src/lib/scoring/call-rule-score-v2.ts` içinde. Yalnızca KONU kriteri değişir:
- Başlıktaki isabet sayısı T, açıklamadaki (başlık dışı) isabet sayısı B.
- titleFraction = min(T, 2) / 2
- bodyFraction = min(B, 3) / 3
- konuFraksiyonu = min(1, titleFraction + 0.5 · bodyFraction)
- konu puanı = round(40 · konuFraksiyonu)
- Diğer üç kriter (ülke, tip, TRL) v1 ile aynı hesaplanır ve aynı normalizasyona girer.
- Sıralama: engelli değil > güvenli > puan (azalan) > başlık isabeti (azalan) > en yakın gelecek son tarih (artan) > identifier.

Gerekçe (dürüst not): round-2'de konu puanı yalnızca başlık+açıklama karışık sayılıyordu ve başlık isabeti ile açıklama isabeti ayrılmamıştı; 2. tur sonuçlarında bu, uzun açıklamalı genel çağrıları yukarı taşıdı. v2 bunu başlık ağırlığıyla ayırır. v2 tasarımı, 3. tur havuzunun SONUÇLARI görülmeden önce bu belgeye yazıldı; sonuçlara göre ayarlanmadı.

## Bilinen ve bilinmeyen kriterler (havuz)
- Ülke: adapter `eligibility.eligibleCountries` alanını dolduruyorsa bilinir.
- Başvuran tipi: adapter her zaman boş döndürür → bilinmez.
- TRL: adapter TRL alanı dönmez → bilinmez (sayım çıktıda ayrıca yazılır).

## Son tarih ve ürün yolu
Ayrıntılı kod kanıtı rapor dosyasında (file:line). Puan koduna dokunulmaz.

## Yapılmayanlar
- Faz B yok. Push yok. PR yok. Ücretli çağrı yok. Canlı DB yok. OpenAI anahtarı yok. Adapter değişmez.
