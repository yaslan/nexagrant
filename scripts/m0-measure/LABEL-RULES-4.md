# NG-628 4. tur — etiket kuralları (puanlamadan ÖNCE commit edilir)

Havuz: `fixtures/sedia-open-full-2026-12-27.json` → 474 aktif çağrı (3. tur ile aynı).
Etiketleyen: coe-gnd, başlık + açıklamanın başı okunarak, puan değerleri ve `tr-en-terms.ts` görülmeden.
Puan kodu (v1/v2), sözlük ve kriterler 4. turda DEĞİŞMEZ.

## Profil başına "ilgili" tanımı

- P4-tarim-kooperatif: ilgili = tarımsal üretim ve çiftlik uygulamaları, gıda güvenliği / kalitesi / işleme, tarımda su kullanımı, hasat sonrası ve gıda kaybı, kırsal tarım değer zinciri. Yalnız genel biyoekonomi ya da biyoteknoloji (tarımla bağı yoksa) = ilgisiz.
- P5-kultur-dernek: ilgili = kültür mirası, müze ve dijital müze, sanat ve sanat eğitimi, yaratıcı endüstriler, festival, kültürel çeşitlilik ve kültürel katılım. Genel dijital teknoloji ya da yapay zekâ çağrısı, konusu kültür değilse = ilgisiz.
- P6-lojistik-kobi: ilgili = yük ve yolcu taşımacılığı, lojistik ve tedarik zinciri, toplu taşıma, sürdürülebilir ulaşım ve mobilite, depo ve liman otomasyonu, karayolu taşıtlarının elektrifikasyonu ve şarjı. Ulaşımla ilgisi olmayan enerji ya da üretim = ilgisiz.

## Sınır
- Etiket, başlık ve açıklama başına bakılarak verilir; kelime eşleşmesi ya da puan kullanılmaz.
- Kararsız çağrılar "ilgisiz" sayılır (yanlış pozitifi azaltmak için).
