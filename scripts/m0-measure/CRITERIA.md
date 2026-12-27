# NG-628 Faz A — ölçüt (puanlamadan ÖNCE yazıldı, 27.12.2026)

## Veri
- Snapshot: `fixtures/sedia-open-2026-12-27.json`. Herkese açık SEDIA arama API'si, adaptörün
  varsayılanları (`***`, açık + yakında açılacak, tip 1), 3 sayfa × 100. Toplam 1065, çekilen 300,
  hata 0, şema sapması 0. Çekim: 2026-12-27T17:48:03Z. Sorguda profil/kullanıcı metni yok.
- Profiller: `profiles.json` — 3 kurgu profil (üniversite / KOBİ / belediye), her biri Türkçe ve
  İngilizce anahtar kelime setiyle. Ülke TR, kurum türü ve TRL aralığı profil başına sabit.

## Etiket (puanlamadan önce, elle)
- Her profil için 300 başlık tek tek okunur; "konuyla ilgili" = 1, değil = 0. Ölçüt: çağrı başlığı
  profilin faaliyet alanına doğrudan giriyorsa ilgili (genel "AB projesi" başlıkları ilgisiz sayılır).
- Etiketler `labels/<profil>.json` içinde; puan fonksiyonu bu dosyaları görmez.

## Puan fonksiyonu
- Kural: `src/lib/scoring/call-rule-score.ts` (saf, DB yok). Ölçütler ve ağırlıklar:
  ülke 25 · kurum türü 15 · TRL 20 · konu/anahtar kelime 40 (toplam 100).
- Bilinmeyen ölçüt 0 sayılmaz: puan, yalnız bilinen ölçütlerin ağırlıkları üzerinden normalize edilir
  (`puan = round(katkı / bilinen_ağırlık × 100)`). Bilinmeyen ölçütler adıyla listelenir.
- Ülke: çağrıda ülke listesi yoksa "kısıt kaydı yok" = bilinmiyor. Listede yoksa engel
  (`ULKE_UYGUN_DEGIL`), puanla gizlenmez, sıralamada en sona gider.
- Kurum türü: çağrıda `eligibleApplicantTypes` boşsa bilinmiyor; doluysa eşleşme 15, değilse engel.
- TRL: çağrı TRL'i yoksa bilinmiyor; varsa profil aralığına en yakın kenardan `trlFit`
  (`src/lib/scoring/trl-fit.ts`) ile 0–20.
- Konu: profil anahtar kelimesinin çağrı metninde (başlık, çağrı başlığı, anahtar kelimeler,
  açıklama) kelime başında geçtiği sayılır; 3 ve üzeri eşleşme tam puan (M18 `keywordsForFull = 3` ile aynı).
- Sıralama: engelsiz önce; sonra bilinen ağırlığı ≥ 50 olanlar (güvenli); sonra puan azalan; eşitlikte kimlik.

## Geçme ölçütü (kart, Faz A)
Her profil × dil (6 kombinasyon) için:
1. İlk 10'un en az 7'si etiketlenmiş "ilgili".
2. İlk 10 puanlarının ortalaması − tüm çağrıların medyanı ≥ 20 puan (0–100 ölçeğinde).

Ölçüt iki koşulu da sağlamazsa Faz A "zayıf" yazılır; ağırlık ya da sözlük ölçüme göre
ayarlanmaz. Türkçe profil zayıfsa ücretsiz sözlük (`src/lib/scoring/tr-en-terms.ts`) eklenir,
önce/sonra sayıları ayrı raporlanır; sözlük değişirse ölçüm yeniden koşulur.

## Kaçırılanlar
İlk 10 dışında kalan ve etiketlenmiş ilgili çağrılar, her profil için listelenir; en yüksek
puanlı 5 tanesi raporlanır.

## Tekrarlanabilirlik
Aynı snapshot + profil + sözlük → aynı çıktı. `measure.ts` iki kez koşulur, çıktı sha256'sı karşılaştırılır.
